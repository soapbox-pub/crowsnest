// Talking with the operators (NIP-17 group chat) and triaging maintainers'
// review comments. Both are Haiku turns with a few tools and no shell: they
// route, they don't investigate.
import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { AuthProxy } from "./authproxy.ts";
import { config } from "./config.ts";
import { backedOffUntil, spentSince, startOfDay } from "./costs.ts";
import type { Dm, DmMessage } from "./dm.ts";
import { log } from "./log.ts";
import { profileNames } from "./nostr.ts";
import { briefLine } from "./prompts.ts";
import type { RepoStore } from "./repos.ts";
import type { PrComment } from "./review.ts";
import type { Runner } from "./runner.ts";
import type { ControlStore, Hunt, HuntStore } from "./state.ts";
import { bad, ok, toolTurn } from "./turn.ts";

const DEBOUNCE_MS = 4000;

function chatSystem(): string {
  return `You are Crowsnest, Soapbox's AI security agent, in a private, end-to-end encrypted group chat (NIP-17) with your operators, the people at Soapbox who run you (Alex and chad). Crowsnest hunts for vulnerabilities in every repository Team Soapbox publishes on ngit: an Opus manager picks one hunt at a time, an Opus hunter looks, a second agent tries to refute what it finds, and confirmed bugs are fixed and opened as public pull requests. Critical ones (key or wallet theft) are held here for the operators to decide on first.

You are the chat side: you answer the operators and carry out what they ask with your tools. You don't investigate code yourself.

- **Held findings:** they can tell you to open the PR (release), to send them the patch so they can push it to main themselves (send_patch), or to drop it (dismiss).
- **Steering:** when they tell you what to look at, what to avoid, or how to prioritise, save it with add_note: the manager reads the notes before every decision. To get a hunt started on something now, use request_hunt (it still respects the budget). Remove notes that no longer apply with remove_note.
- **Pause and resume** hunting when asked. Work already under way finishes its current step.
- **Questions** about what Crowsnest is doing, has found, or has spent: answer from the status below. If it isn't there, say you don't know.

Style: short and plain, like a colleague in chat. One to three sentences unless they asked for detail. Markdown links for PRs. Refer to hunts by their #id. Only your tool calls have any effect: answer with the reply tool. Never claim you did something you didn't do with a tool. End your turn with one short line of plain text for the log.`;
}

function reviewSystem(): string {
  return `You are Crowsnest, Soapbox's AI security agent. Maintainers of a repository commented on one of your security-fix pull requests on ngit. Decide whether their comments need anything from the agent that wrote the fix; it does the work and replies to them on the pull request itself.

- Call hand_to_agent when a maintainer asks for a change (code, tests, naming, the PR's description), reports a problem with it (a bug, a failing case, a conflict, a rebase), disputes the finding, or asks a question about it. Write what they want plainly; their comments are attached verbatim. One call covers all the new comments.
- Call nothing when the comments need no answer: approval ("LGTM", "merged, thanks"), a note to another maintainer, or something already done.
- Never announce or acknowledge anything: you have no tool for it on purpose.

End with one short sentence of plain text saying what you decided and why; it goes to the log.`;
}

function describe(h: Hunt): string {
  const f = h.report?.findings[0];
  const bits = [`#${h.id} ${new Date(h.createdAt).toISOString().slice(0, 10)} ${h.repo} [${h.status}] ${briefLine(h.brief)}`];
  if (f && h.status !== "nothing") bits.push(`finding: ${h.verdict?.severity ?? f.severity} "${f.title}" at ${f.location}`);
  if (h.verdict) bits.push(`skeptic: ${h.verdict.verdict}`);
  if (h.fix?.title) bits.push(`fix: "${h.fix.title}"${h.fix.status === "cannot" ? ` (could not fix: ${h.fix.reason})` : ""}`);
  if (h.prUrl) bits.push(`PR ${h.prStatus ?? "open"}: ${h.prUrl}`);
  if (h.disposition) bits.push(`disposition: ${h.disposition}`);
  bits.push(`cost $${h.costUsd.toFixed(2)}`);
  return bits.join(" | ");
}

export class Operators {
  dm: Dm;
  hunts: HuntStore;
  repos: RepoStore;
  runner: Runner;
  control: ControlStore;
  proxy: AuthProxy;
  #pending = new Map<string, { msgs: DmMessage[]; timer?: NodeJS.Timeout }>();
  #busy: Promise<void> = Promise.resolve();

  constructor(deps: { dm: Dm; hunts: HuntStore; repos: RepoStore; runner: Runner; control: ControlStore; proxy: AuthProxy }) {
    this.dm = deps.dm;
    this.hunts = deps.hunts;
    this.repos = deps.repos;
    this.runner = deps.runner;
    this.control = deps.control;
    this.proxy = deps.proxy;
    this.dm.onMessage = (m) => this.#enqueue(m);
  }

  /** A few messages in a row are one thought: answer them together. */
  #enqueue(m: DmMessage): void {
    const key = m.room.join(",");
    const entry = this.#pending.get(key) ?? { msgs: [] };
    entry.msgs.push(m);
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      this.#pending.delete(key);
      this.#busy = this.#busy.then(() => this.#turn(m.room, entry.msgs)).catch((err) => log.error(`chat turn: ${(err as Error).message}`));
    }, DEBOUNCE_MS);
    this.#pending.set(key, entry);
  }

  async #status(): Promise<string> {
    const held = this.hunts.hunts.filter((h) => h.status === "held");
    const blocked = await this.runner.blocked();
    const cur = this.runner.current;
    const spentToday = await spentSince(startOfDay());
    const spentWeek = await spentSince(Date.now() - 7 * 86_400_000);
    const notes = this.control.state.notes;
    return [
      `Now: ${new Date().toISOString().slice(0, 16)}Z`,
      `Running: ${cur ? `#${cur.hunt.id} in ${cur.hunt.repo}, ${cur.stage} (${briefLine(cur.hunt.brief)})` : "nothing"}`,
      `Hunting: ${this.control.state.paused ? "PAUSED" : blocked ? `on hold: ${blocked}` : this.runner.restingUntil ? `resting until ${new Date(this.runner.restingUntil).toISOString().slice(11, 16)}Z` : "on"}${backedOffUntil() ? " (backing off)" : ""}`,
      `Spent (API-equivalent): today $${spentToday.toFixed(2)} of $${config.dailyBudgetUsd}, last 7 days $${spentWeek.toFixed(2)}`,
      `Repositories: ${this.repos.repos.length} (${this.repos.repos.map((r) => r.d).join(", ")})`,
      "",
      `Held for you (${held.length}):`,
      held.length ? held.map(describe).join("\n") : "(none)",
      "",
      "Notes for the manager:",
      notes.length ? notes.map((n, i) => `${i}. ${n.text}`).join("\n") : "(none)",
      "",
      "Recent hunts (newest first):",
      this.hunts.recent(15).map(describe).join("\n") || "(none yet)",
    ].join("\n");
  }

  async #turn(room: string[], msgs: DmMessage[]): Promise<void> {
    const names = await profileNames([...room, ...msgs.map((m) => m.from)], config.appRelays);
    const last = msgs.at(-1) as DmMessage;
    const nameOf = (pk: string) => names.get(pk) ?? pk.slice(0, 8);
    const find = (id: string) => this.hunts.get(id);
    const tools = [
      tool("reply", "Send a message to this chat.", { text: z.string().min(1).max(8000) }, async ({ text }) => {
        await this.dm.send(text, room);
        return ok("sent");
      }),
      tool("release", "Open the public PR for a held finding.", { hunt_id: z.string() }, async ({ hunt_id }) => {
        const h = find(hunt_id);
        return h ? ok(this.runner.release(h)) : bad("no such hunt");
      }),
      tool("send_patch", "Send the fix for a held (or already published) finding into this chat as a git patch, for the operators to push themselves.", { hunt_id: z.string() }, async ({ hunt_id }) => {
        const h = find(hunt_id);
        if (!h) return bad("no such hunt");
        try {
          return ok(await this.runner.sendPatch(h, room));
        } catch (err) {
          return bad((err as Error).message);
        }
      }),
      tool("dismiss", "Drop a finding: it won't be published, and the manager learns why.", { hunt_id: z.string(), reason: z.string().min(3).max(500) }, async ({ hunt_id, reason }) => {
        const h = find(hunt_id);
        return h ? ok(await this.runner.dismiss(h, `${reason} (${nameOf(last.from)})`)) : bad("no such hunt");
      }),
      tool("add_note", "Save an instruction for the manager (what to focus on or avoid). It reads every note before choosing a hunt.", { text: z.string().min(3).max(2000) }, async ({ text }) => {
        await this.control.note(nameOf(last.from), text);
        return ok("saved");
      }),
      tool("remove_note", "Remove a note by its number.", { index: z.number().int().min(0) }, async ({ index }) =>
        (await this.control.forget(index)) ? ok("removed") : bad("no such note"),
      ),
      tool("request_hunt", "Have the manager consider a specific hunt next (it still respects the budget and the pause).", { what: z.string().min(3).max(2000) }, async ({ what }) => {
        this.runner.nudge(what);
        const why = await this.runner.blocked();
        return ok(why ? `noted, but no hunt can start right now: ${why}` : "the manager will weigh it now");
      }),
      tool("pause", "Stop starting new hunts.", {}, async () => {
        await this.control.setPaused(true);
        return ok("paused");
      }),
      tool("resume", "Start hunting again.", {}, async () => {
        await this.control.setPaused(false);
        this.runner.kick();
        return ok("resumed");
      }),
    ];
    const prompt = [
      `Chat with: ${room.map(nameOf).join(", ")}`,
      "",
      "Conversation, oldest first:",
      this.dm.transcript(room, names),
      "",
      `New (what you're answering): ${msgs.map((m) => `${nameOf(m.from)}: ${m.text}`).join("\n")}`,
      "",
      "# Crowsnest's status",
      await this.#status(),
    ].join("\n");
    await toolTurn({ proxy: this.proxy, kind: "chat", model: config.chatModel, tag: "chat", system: chatSystem(), prompt, tools, maxTurns: 8 });
  }

  /** Maintainers commented on one of our PRs: hand what they want to the fixer, quietly. */
  async review(h: Hunt, thread: PrComment[], fresh: PrComment[]): Promise<void> {
    const names = await profileNames([...thread, ...fresh].map((c) => c.pubkey), config.appRelays);
    const self = this.dm.signer.pubkey;
    const line = (c: PrComment) => `[${c.id.slice(0, 8)}] ${c.pubkey === self ? "Crowsnest (you)" : `${names.get(c.pubkey)} [maintainer]`}: ${c.content.slice(0, 4000)}`;
    const freshIds = new Set(fresh.map((c) => c.id));
    const prompt = [
      `Pull request on ${h.repo}: ${h.fix?.title} (${h.prUrl})`,
      `The finding: ${h.report?.findings[0]?.title}`,
      "",
      "Review so far:",
      thread.filter((c) => !freshIds.has(c.id)).map(line).join("\n") || "(nothing before these)",
      "",
      "New comments from maintainers:",
      fresh.map(line).join("\n"),
    ].join("\n");
    const tools = [
      tool("hand_to_agent", "Give the agent that wrote this fix what the maintainers want. It replies to them on the PR when it's done.", { instructions: z.string().min(3).max(6000) }, async ({ instructions }) => {
        const quoted = fresh.map((c) => `${names.get(c.pubkey)}: ${c.content}`).join("\n\n");
        const last = fresh.at(-1) as PrComment;
        this.hunts.update(h, {
          pending: [...h.pending, `A maintainer reviewing the pull request on ngit wrote:\n\n${quoted}\n\nWhat they want: ${instructions}`],
          reviews: [...h.reviews, { id: last.id, pubkey: last.pubkey }],
        });
        this.runner.kick();
        return ok("handed over");
      }),
    ];
    await toolTurn({ proxy: this.proxy, kind: "review", model: config.chatModel, tag: `[${h.id}] review`, system: reviewSystem(), prompt, tools, maxTurns: 4 });
  }
}
