// Code review on ngit: what each repository's maintainers say on Crowsnest's
// pull requests, and what became of them (merged, closed). Only maintainers
// are heard. Their comments go, through a cheap triage turn, to the hunt's
// fixer; their verdicts go to the manager as calibration.
import { existsSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import type { Event } from "nostr-tools";
import type { SubCloser } from "nostr-tools/abstract-pool";
import { config } from "./config.ts";
import { log } from "./log.ts";
import { type Signer, pool, publish } from "./nostr.ts";
import type { RepoStore } from "./repos.ts";
import type { Hunt, HuntStore } from "./state.ts";

const KIND_COMMENT = 1111;
const KIND_PR = 1618;
const STATUS_KINDS = [1630, 1631, 1632, 1633];
const STATUS_NAME: Record<number, Hunt["prStatus"]> = { 1630: "open", 1631: "merged", 1632: "closed", 1633: "draft" };
const QUIET_MS = 90_000;
const MAX_WAIT_MS = 10 * 60_000;
const CATCH_UP_MS = 7 * 24 * 3600_000;
const WATCH_DAYS = 90;

export interface PrComment {
  id: string;
  pubkey: string;
  content: string;
  createdAt: number;
  parent?: string;
}

export type ReviewHandler = (hunt: Hunt, thread: PrComment[], fresh: PrComment[]) => Promise<void>;

const relaysFor = (repos: RepoStore, hunt: Hunt) => [...new Set([...(repos.get(hunt.repo)?.relays ?? []), ...config.gitRelays])];

/** Post a comment on a pull request (NIP-22, as gitworkshop does), in reply to the comment that asked. */
export async function replyOnPr(signer: Signer, repos: RepoStore, hunt: Hunt, parent: { id: string; pubkey: string }, text: string): Promise<string> {
  const root = hunt.prEventId;
  if (!root) throw new Error(`#${hunt.id} has no pull request`);
  const relays = relaysFor(repos, hunt);
  const event = signer.sign({
    kind: KIND_COMMENT,
    content: text,
    tags: [
      ["E", root, relays[0], signer.pubkey],
      ["K", String(KIND_PR)],
      ["P", signer.pubkey, relays[0]],
      ["e", parent.id, relays[0], parent.pubkey],
      ["k", String(parent.id === root ? KIND_PR : KIND_COMMENT)],
      ["p", parent.pubkey, relays[0]],
    ],
  });
  await publish(event, relays);
  return event.id;
}

interface Persisted {
  handled: string[];
  lastSeen: number;
}

export class ReviewWatcher {
  hunts: HuntStore;
  repos: RepoStore;
  self: string;
  onReview: ReviewHandler;
  #handled = new Set<string>();
  #lastSeen = 0;
  #file = `${config.stateDir}/review.json`;
  #sub?: SubCloser;
  #watching = "";
  #pending = new Map<string, { comments: PrComment[]; firstAt: number; timer?: NodeJS.Timeout }>();
  #busy = new Map<string, Promise<void>>();
  #writing: Promise<void> = Promise.resolve();

  constructor(deps: { hunts: HuntStore; repos: RepoStore; self: string; onReview: ReviewHandler }) {
    this.hunts = deps.hunts;
    this.repos = deps.repos;
    this.self = deps.self;
    this.onReview = deps.onReview;
    if (existsSync(this.#file)) {
      try {
        const p = JSON.parse(readFileSync(this.#file, "utf8")) as Persisted;
        this.#handled = new Set(p.handled);
        this.#lastSeen = p.lastSeen;
      } catch {}
    }
  }

  start(): void {
    this.#resubscribe();
    setInterval(() => this.#resubscribe(), 60_000);
    void this.pollStatuses();
    setInterval(() => void this.pollStatuses(), 3600_000);
  }

  #watched(): Hunt[] {
    const since = Date.now() - WATCH_DAYS * 24 * 3600_000;
    return this.hunts.hunts.filter((h) => h.prEventId && h.createdAt > since);
  }

  #resubscribe(): void {
    const watched = this.#watched();
    const ids = watched.map((h) => h.prEventId as string).sort();
    const key = ids.join(",");
    if (key === this.#watching) return;
    this.#watching = key;
    this.#sub?.close();
    if (!ids.length) return;
    const relays = [...new Set(watched.flatMap((h) => relaysFor(this.repos, h)))];
    const since = Math.floor((this.#lastSeen || Date.now() - CATCH_UP_MS) / 1000) - 600;
    this.#sub = pool.subscribeMany(relays, { kinds: [KIND_COMMENT], "#E": ids, since }, { onevent: (e) => this.#onEvent(e) });
    log.info(`review: watching ${ids.length} pull requests`);
  }

  #isMaintainer(hunt: Hunt, pubkey: string): boolean {
    const repo = this.repos.get(hunt.repo);
    return !!repo && this.repos.isMaintainer(repo, pubkey);
  }

  #onEvent(e: Event): void {
    if (this.#handled.has(e.id) || e.pubkey === this.self) return;
    const root = e.tags.find((t) => t[0] === "E")?.[1];
    const hunt = this.hunts.hunts.find((h) => h.prEventId && h.prEventId === root);
    if (!hunt || !this.#isMaintainer(hunt, e.pubkey)) return;
    this.#handled.add(e.id);
    this.#lastSeen = Math.max(this.#lastSeen, Math.min(e.created_at * 1000, Date.now()));
    void this.#save();
    const parent = e.tags.find((t) => t[0] === "e")?.[1];
    const comment: PrComment = { id: e.id, pubkey: e.pubkey, content: e.content, createdAt: e.created_at, parent: parent === root ? undefined : parent };
    log.info(`[${hunt.id}] review comment from ${e.pubkey.slice(0, 8)}`);
    // Calibration for the manager, whatever the triage decides.
    this.hunts.update(hunt, { feedback: [...hunt.feedback, e.content.replace(/\s+/g, " ").slice(0, 300)].slice(-6) });
    const entry = this.#pending.get(hunt.id) ?? { comments: [], firstAt: Date.now() };
    entry.comments.push(comment);
    clearTimeout(entry.timer);
    const delay = Math.max(0, Math.min(QUIET_MS, entry.firstAt + MAX_WAIT_MS - Date.now()));
    entry.timer = setTimeout(() => this.#flush(hunt), delay);
    this.#pending.set(hunt.id, entry);
  }

  #flush(hunt: Hunt): void {
    const entry = this.#pending.get(hunt.id);
    if (!entry) return;
    this.#pending.delete(hunt.id);
    const prev = this.#busy.get(hunt.id) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        await this.pollStatuses([hunt]);
        if (hunt.prStatus === "merged" || hunt.prStatus === "closed") {
          log.info(`[${hunt.id}] review comment on a ${hunt.prStatus} pull request; leaving it`);
          return;
        }
        const thread = await this.#thread(hunt);
        await this.onReview(hunt, thread, entry.comments.sort((a, b) => a.createdAt - b.createdAt));
      })
      .catch((err) => log.error(`[${hunt.id}] review turn: ${(err as Error).message}`));
    this.#busy.set(hunt.id, next);
  }

  /** The latest status a maintainer (or we) set on each PR. */
  async pollStatuses(which = this.#watched()): Promise<void> {
    for (const hunt of which) {
      try {
        const events = await pool.querySync(relaysFor(this.repos, hunt), { kinds: STATUS_KINDS, "#e": [hunt.prEventId as string] }, { maxWait: 5000 });
        const trusted = events.filter((e) => this.#isMaintainer(hunt, e.pubkey) || e.pubkey === this.self).sort((a, b) => b.created_at - a.created_at);
        const status = STATUS_NAME[trusted[0]?.kind ?? 1630] ?? "open";
        if (status !== hunt.prStatus) {
          log.info(`[${hunt.id}] PR is ${status}`);
          this.hunts.update(hunt, { prStatus: status });
        }
      } catch {}
    }
  }

  async #thread(hunt: Hunt): Promise<PrComment[]> {
    try {
      const events = await pool.querySync(relaysFor(this.repos, hunt), { kinds: [KIND_COMMENT], "#E": [hunt.prEventId as string] }, { maxWait: 5000 });
      const seen = new Set<string>();
      return events
        .filter((e) => (this.#isMaintainer(hunt, e.pubkey) || e.pubkey === this.self) && !seen.has(e.id) && seen.add(e.id))
        .sort((a, b) => a.created_at - b.created_at)
        .slice(-30)
        .map((e) => ({ id: e.id, pubkey: e.pubkey, content: e.content, createdAt: e.created_at, parent: e.tags.find((t) => t[0] === "e")?.[1] }));
    } catch {
      return [];
    }
  }

  #save(): Promise<void> {
    this.#writing = this.#writing.then(async () => {
      const p: Persisted = { handled: [...this.#handled].slice(-2000), lastSeen: this.#lastSeen };
      try {
        await writeFile(`${this.#file}.tmp`, JSON.stringify(p));
        await rename(`${this.#file}.tmp`, this.#file);
      } catch {}
    });
    return this.#writing;
  }
}
