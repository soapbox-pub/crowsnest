// NIP-17 private messages with the operators: a group chat (kind 14 rumors,
// sealed and gift-wrapped per NIP-59) with every operator in it. Only the
// operators are heard; a message from anyone else is dropped unread.
import { existsSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { nip44, verifyEvent, type Event } from "nostr-tools";
import { createRumor, createSeal, createWrap } from "nostr-tools/nip59";
import type { SubCloser } from "nostr-tools/abstract-pool";
import { config } from "./config.ts";
import { log } from "./log.ts";
import { type Signer, hexOf, pool, publish } from "./nostr.ts";

export interface DmMessage {
  /** The rumor's id. */
  id: string;
  from: string;
  /** Everyone in the conversation but us, sorted: the conversation's identity. */
  room: string[];
  text: string;
  at: number;
  /** The rumor this one replies to (its `e` tag). */
  replyTo?: string;
}

interface Persisted {
  handled: string[];
  history: DmMessage[];
  /** The newest operator message handed on, so a restart answers what it missed and nothing twice. */
  lastSeen?: number;
}

/** Gift wraps are backdated up to two days (NIP-59); look back further than that. */
const LOOKBACK_S = 3 * 24 * 3600;
const HISTORY = 80;

export class Dm {
  signer: Signer;
  operators: string[];
  history: DmMessage[] = [];
  #handled = new Set<string>();
  #inbox = new Map<string, { at: number; relays: string[] }>();
  #sub?: SubCloser;
  #file = `${config.stateDir}/dm.json`;
  #writing: Promise<void> = Promise.resolve();
  #bootAt = Math.floor(Date.now() / 1000);
  #lastSeen = 0;
  onMessage: (m: DmMessage) => void = () => {};

  constructor(signer: Signer) {
    this.signer = signer;
    this.operators = config.operators.map(hexOf);
    if (existsSync(this.#file)) {
      try {
        const p = JSON.parse(readFileSync(this.#file, "utf8")) as Persisted;
        this.#handled = new Set(p.handled);
        this.history = p.history ?? [];
        this.#lastSeen = p.lastSeen ?? 0;
      } catch (err) {
        log.warn(`dm state unreadable (${(err as Error).message}); starting without it`);
      }
    }
  }

  /** The default room: every operator. */
  get group(): string[] {
    return [...this.operators].sort();
  }

  start(): void {
    const since = this.#bootAt - LOOKBACK_S;
    this.#sub = pool.subscribeMany(config.dmRelays, { kinds: [1059], "#p": [this.signer.pubkey], since }, { onevent: (e) => this.#onWrap(e) });
    log.info(`dm: listening on ${config.dmRelays.length} relays for ${this.operators.length} operators`);
  }

  stop(): void {
    this.#sub?.close();
  }

  #onWrap(wrap: Event): void {
    if (this.#handled.has(wrap.id)) return;
    this.#handled.add(wrap.id);
    let rumor: { id: string; pubkey: string; kind: number; content: string; tags: string[][]; created_at: number };
    try {
      if (!verifyEvent(wrap)) return;
      const seal = JSON.parse(nip44.decrypt(wrap.content, nip44.getConversationKey(this.signer.sk, wrap.pubkey))) as Event;
      if (seal.kind !== 13 || !verifyEvent(seal)) return;
      rumor = JSON.parse(nip44.decrypt(seal.content, nip44.getConversationKey(this.signer.sk, seal.pubkey)));
      // The seal is signed by the sender; a rumor claiming someone else is forged.
      if (rumor.pubkey !== seal.pubkey) return;
    } catch {
      return; // not for us, or not well formed
    }
    void this.#save();
    if (rumor.kind !== 14 || rumor.pubkey === this.signer.pubkey) return;
    if (!this.operators.includes(rumor.pubkey)) {
      log.info(`dm: ignoring a message from ${rumor.pubkey.slice(0, 8)} (not an operator)`);
      return;
    }
    if (this.history.some((m) => m.id === rumor.id)) return; // the same rumor, wrapped for someone else too
    const room = [...new Set([rumor.pubkey, ...rumor.tags.filter((t) => t[0] === "p").map((t) => t[1])])].filter((p) => p !== this.signer.pubkey && /^[0-9a-f]{64}$/.test(p)).sort();
    // Never talk to strangers through an operator's room: only rooms of operators.
    if (room.some((p) => !this.operators.includes(p))) {
      log.info("dm: ignoring a message in a room with non-operators");
      return;
    }
    const m: DmMessage = {
      id: rumor.id,
      from: rumor.pubkey,
      room,
      text: rumor.content.slice(0, 8000),
      at: rumor.created_at * 1000,
      replyTo: rumor.tags.find((t) => t[0] === "e")?.[1],
    };
    this.#remember(m);
    // Answer what's new, including what arrived while we were down, but
    // nothing twice and nothing older than a day.
    if (m.at < this.#lastSeen || m.at < Date.now() - 24 * 3600_000) return;
    this.#lastSeen = m.at;
    void this.#save();
    this.onMessage(m);
  }

  #remember(m: DmMessage): void {
    this.history = [...this.history, m].sort((a, b) => a.at - b.at).slice(-HISTORY);
    void this.#save();
  }

  /** The conversation in one room, oldest first. */
  transcript(room: string[], names: Map<string, string>, limit = 30): string {
    const key = room.join(",");
    return (
      this.history
        .filter((m) => m.room.join(",") === key)
        .slice(-limit)
        .map((m) => `[${new Date(m.at).toISOString().slice(5, 16).replace("T", " ")}] ${m.from === this.signer.pubkey ? "Crowsnest (you)" : names.get(m.from) ?? m.from.slice(0, 8)}: ${m.text.slice(0, 1500)}`)
        .join("\n") || "(no messages yet)"
    );
  }

  async #inboxOf(pubkey: string): Promise<string[]> {
    const cached = this.#inbox.get(pubkey);
    if (cached && cached.at > Date.now() - 6 * 3600_000) return cached.relays;
    let relays: string[] = [];
    try {
      const events = await pool.querySync([...new Set([...config.appRelays, ...config.dmRelays, "wss://purplepag.es"])], { kinds: [10050], authors: [pubkey] }, { maxWait: 5000 });
      const latest = events.sort((a, b) => b.created_at - a.created_at)[0];
      relays = (latest?.tags ?? []).filter((t) => t[0] === "relay" && /^wss?:\/\//.test(t[1])).map((t) => t[1]).slice(0, 6);
    } catch {}
    if (!relays.length) relays = config.dmRelays;
    this.#inbox.set(pubkey, { at: Date.now(), relays });
    return relays;
  }

  /** Send a message to a room (default: every operator). Returns the rumor id. */
  async send(text: string, room: string[] = this.group, replyTo?: string): Promise<string> {
    const tags = room.map((p) => ["p", p]);
    if (replyTo) tags.push(["e", replyTo]);
    const rumor = createRumor({ kind: 14, content: text, tags, created_at: Math.floor(Date.now() / 1000) }, this.signer.sk);
    const results = await Promise.allSettled(
      [...room, this.signer.pubkey].map(async (to) => {
        const wrap = createWrap(createSeal(rumor, this.signer.sk, to), to);
        const relays = to === this.signer.pubkey ? config.dmRelays : await this.#inboxOf(to);
        await publish(wrap, relays);
      }),
    );
    const failed = results.filter((r) => r.status === "rejected");
    if (failed.length === results.length) throw new Error(`dm: nobody got it: ${(failed[0] as PromiseRejectedResult).reason}`);
    if (failed.length) log.warn(`dm: ${failed.length} of ${results.length} copies failed`);
    this.#remember({ id: rumor.id, from: this.signer.pubkey, room, text, at: Date.now(), replyTo });
    return rumor.id;
  }

  #save(): Promise<void> {
    this.#writing = this.#writing.then(async () => {
      const p: Persisted = { handled: [...this.#handled].slice(-5000), history: this.history, lastSeen: this.#lastSeen };
      try {
        await writeFile(`${this.#file}.tmp`, JSON.stringify(p));
        await rename(`${this.#file}.tmp`, this.#file);
      } catch (err) {
        log.warn(`saving dm state: ${(err as Error).message}`);
      }
    });
    return this.#writing;
  }
}
