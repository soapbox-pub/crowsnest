// Carries hunts through the pipeline, one at a time:
//
//   hunting → verifying → fixing → publishing → pr
//      ↓          ↓          ↓
//   nothing    refuted     held (critical: the operators decide) → pr | patched | dismissed
//
// and decides when to ask the manager for the next one (budget, pause,
// backoff, rest). One stage runs at a time: Crowsnest is meant to be
// thorough and cheap, not fast.
import { existsSync } from "node:fs";
import { checkoutOf, inspectCheckout, prepareCheckout, readScratch, removeCheckout, removeScratch, runAgent } from "./agent.ts";
import type { AuthProxy } from "./authproxy.ts";
import { config } from "./config.ts";
import { backOff, backedOffUntil, spentSince, startOfDay } from "./costs.ts";
import type { Dm } from "./dm.ts";
import { log } from "./log.ts";
import { decide } from "./manager.ts";
import type { Signer } from "./nostr.ts";
import { fixerPrompt, hunterPrompt, hunterSystem, resumePrompt, reviewRoundPrompt, skepticPrompt, skepticSystem } from "./prompts.ts";
import { collectCommits, openOrUpdatePr, patchText, removePublishWorktree } from "./publish.ts";
import type { Repo, RepoStore } from "./repos.ts";
import { replyOnPr } from "./review.ts";
import {
  type ControlStore,
  type FixReport,
  type Hunt,
  type HuntReport,
  type HuntStore,
  type Verdict,
  appendDossier,
  privateContext,
  privateSection,
  readDossier,
  setCard,
} from "./state.ts";

const day = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 10);
const SEVERITIES = ["critical", "high", "medium", "low"];

/** What the operators want to see before anyone else does. */
export function isCritical(h: Hunt): boolean {
  const v = h.verdict;
  return !!v && (v.severity === "critical" || v.tier === "key-theft" || v.tier === "wallet-theft");
}

class Stop extends Error {}

export class Runner {
  hunts: HuntStore;
  repos: RepoStore;
  proxy: AuthProxy;
  signer: Signer;
  dm: Dm;
  control: ControlStore;
  current?: { hunt: Hunt; stage: string };
  #busy = false;
  #again = false;
  #restUntil = 0;
  #nudge?: string;

  constructor(deps: { hunts: HuntStore; repos: RepoStore; proxy: AuthProxy; signer: Signer; dm: Dm; control: ControlStore }) {
    this.hunts = deps.hunts;
    this.repos = deps.repos;
    this.proxy = deps.proxy;
    this.signer = deps.signer;
    this.dm = deps.dm;
    this.control = deps.control;
  }

  /** Look for work now (it runs one step at a time; a call while busy runs another step after). */
  kick(): void {
    if (this.#busy) {
      this.#again = true;
      return;
    }
    this.#busy = true;
    void this.#step()
      .catch((err) => log.error(`runner: ${(err as Error).message}`))
      .finally(() => {
        this.#busy = false;
        this.current = undefined;
        if (this.#again) {
          this.#again = false;
          setTimeout(() => this.kick(), 1000);
        }
      });
  }

  /** An operator asked for a particular hunt: the manager weighs it first, budget allowing. */
  nudge(text: string): void {
    this.#nudge = text;
    this.#restUntil = 0;
    this.kick();
  }

  get restingUntil(): number {
    return this.#restUntil > Date.now() ? this.#restUntil : 0;
  }

  /** Why no new hunt would start right now, if one wouldn't. */
  async blocked(): Promise<string | undefined> {
    if (this.control.state.paused) return "paused by an operator";
    const until = backedOffUntil();
    if (until) return `backing off after hitting the subscription's limits, until ${new Date(until).toISOString().slice(11, 16)}Z`;
    const spent = await spentSince(startOfDay());
    if (spent >= config.dailyBudgetUsd) return `today's budget is spent ($${spent.toFixed(2)} of $${config.dailyBudgetUsd})`;
    if (this.hunts.startedSince(startOfDay()) >= config.maxHuntsPerDay) return `${config.maxHuntsPerDay} hunts already started today`;
    return undefined;
  }

  async #step(): Promise<void> {
    if (backedOffUntil()) return;
    // Review first: a maintainer is waiting.
    const review = this.hunts.hunts.find((h) => h.status === "pr" && h.pending.length > 0);
    if (review) {
      await this.#reviewRound(review);
      this.#again = true;
      return;
    }
    // Then anything already under way (or released by an operator).
    const going = this.hunts.hunts.find((h) => ["queued", "hunting", "verifying", "fixing", "publishing"].includes(h.status));
    if (going) {
      await this.#carry(going);
      this.#again = true;
      return;
    }
    const why = await this.blocked();
    if (why) return;
    if (this.#restUntil > Date.now() && !this.#nudge) return;
    const nudge = this.#nudge;
    this.#nudge = undefined;
    const decision = await decide({ proxy: this.proxy, repos: this.repos, hunts: this.hunts, control: this.control, nudge });
    if (decision.hunt) {
      log.info(`[${decision.hunt.id}] hunt in ${decision.hunt.repo}: ${decision.hunt.brief.bugClass}`);
      this.#again = true;
    } else {
      // A manager that chose nothing (or failed) isn't asked again right away.
      const hours = decision.restHours ?? 2;
      this.#restUntil = Date.now() + hours * 3600_000;
      log.info(`manager: resting ${hours} h`);
    }
  }

  async #carry(h: Hunt): Promise<void> {
    try {
      for (;;) {
        const status = h.status;
        this.current = { hunt: h, stage: status };
        if (status === "queued" || status === "hunting") await this.#hunting(h);
        else if (status === "verifying") await this.#verifying(h);
        else if (status === "fixing") await this.#fixing(h);
        else if (status === "publishing") await this.#publishing(h);
        else return;
      }
    } catch (err) {
      if (err instanceof Stop) return;
      const message = (err as Error).message;
      const spent = (err as { costUsd?: number }).costUsd;
      log.error(`[${h.id}] failed in ${h.status}: ${message}`);
      this.hunts.update(h, { status: "failed", error: message.slice(0, 2000), costUsd: h.costUsd + (spent ?? 0), interrupted: false });
    }
  }

  #repo(h: Hunt): Repo {
    const repo = this.repos.get(h.repo);
    if (!repo) throw new Error(`unknown repository ${h.repo}`);
    return repo;
  }

  async #limited(h: Hunt, role: string): Promise<never> {
    this.hunts.update(h, { interrupted: true });
    await backOff(`${role} of #${h.id}`);
    throw new Stop();
  }

  async #hunting(h: Hunt): Promise<void> {
    const repo = this.#repo(h);
    const mirror = this.repos.dir(repo);
    if (!h.base) {
      await this.repos.refresh(repo);
      if (!repo.head) throw new Error(`${repo.d} could not be fetched: ${repo.error}`);
      this.hunts.update(h, { base: repo.head });
    }
    const resuming = !!(h.interrupted && h.sessionId && h.status === "hunting");
    this.hunts.update(h, { status: "hunting" });
    await prepareCheckout(h, mirror, h.base as string);
    if (!resuming) await removeScratch(h, "report.json");
    const known = privateSection(await privateContext(), repo.d);
    const dossier = await readDossier(repo.d);
    log.info(`[${h.id}] hunter ${resuming ? "resuming" : "starting"} in ${repo.d}`);
    const run = await runAgent({
      hunt: h,
      role: "hunter",
      proxy: this.proxy,
      system: hunterSystem(h, repo, checkoutOf(h), dossier, known, config.hunterMaxTurns),
      prompt: resuming ? resumePrompt(h, "report.json") : hunterPrompt(h),
      resume: resuming ? h.sessionId : undefined,
      maxTurns: config.hunterMaxTurns,
      timeoutMin: config.hunterTimeoutMin,
      onSession: (sessionId) => this.hunts.update(h, { sessionId }),
    });
    this.hunts.update(h, { costUsd: h.costUsd + run.costUsd, interrupted: false });
    const report = validReport(await readScratch<HuntReport>(h, "report.json"));
    if (!report && run.limited) await this.#limited(h, "hunter");
    if (!report) throw new Error(`the hunter finished without a report${run.lastText ? `; its last words: ${run.lastText.slice(0, 300)}` : ""}`);
    this.hunts.update(h, { report });
    await this.#remember(h, repo, report);
    const found = report.status === "found" && report.findings.length > 0;
    log.info(`[${h.id}] hunter: ${found ? `found ${report.findings[0].severity} "${report.findings[0].title}"` : "nothing"} ($${run.costUsd.toFixed(2)})`);
    this.hunts.update(h, { status: found ? "verifying" : "nothing" });
  }

  /** What every hunt leaves in the dossier, whatever it found. */
  async #remember(h: Hunt, repo: Repo, report: HuntReport): Promise<void> {
    if (report.card?.trim()) await setCard(repo.d, report.card);
    const cleared = report.cleared.map((c) => `${c.area} (${c.class}): ${c.reason}`).join("; ");
    await appendDossier(repo.d, "Coverage", [
      `- ${day()} @${h.base?.slice(0, 8)} #${h.id} ${h.brief.bugClass}${h.brief.focus.length ? ` in ${h.brief.focus.join(", ")}` : ""}: ${report.summary.replace(/\s+/g, " ").slice(0, 400)}${cleared ? ` Cleared: ${cleared.slice(0, 800)}` : ""}`,
    ]);
    const leads = report.leads.filter((l) => !l.repo || l.repo === repo.d).map((l) => `- ${day()} #${h.id} ${l.area}: ${l.idea}`);
    await appendDossier(repo.d, "Leads", leads);
    for (const l of report.leads.filter((l) => l.repo && l.repo !== repo.d && this.repos.get(l.repo as string))) {
      await appendDossier(l.repo as string, "Leads", [`- ${day()} from #${h.id} in ${repo.d}: ${l.area}: ${l.idea}`]);
    }
  }

  async #verifying(h: Hunt): Promise<void> {
    const repo = this.#repo(h);
    const finding = h.report?.findings[0];
    if (!finding) throw new Error("nothing to verify");
    const resuming = !!(h.interrupted && h.skepticSessionId);
    if (!resuming) await removeScratch(h, "verdict.json");
    await prepareCheckout(h, this.repos.dir(repo), h.base as string);
    log.info(`[${h.id}] skeptic ${resuming ? "resuming" : "starting"}`);
    const known = privateSection(await privateContext(), repo.d);
    const run = await runAgent({
      hunt: h,
      role: "skeptic",
      proxy: this.proxy,
      system: skepticSystem(h, repo, checkoutOf(h), finding, known),
      prompt: resuming ? resumePrompt(h, "verdict.json") : skepticPrompt(h),
      resume: resuming ? h.skepticSessionId : undefined,
      maxTurns: config.skepticMaxTurns,
      timeoutMin: config.hunterTimeoutMin,
      onSession: (skepticSessionId) => this.hunts.update(h, { skepticSessionId }),
    });
    this.hunts.update(h, { costUsd: h.costUsd + run.costUsd, interrupted: false });
    const verdict = await readScratch<Verdict>(h, "verdict.json");
    const valid = verdict && ["confirmed", "refuted"].includes(verdict.verdict) && SEVERITIES.includes(verdict.severity);
    if (!valid && run.limited) await this.#limited(h, "skeptic");
    if (!valid) throw new Error("the skeptic finished without a verdict");
    this.hunts.update(h, { verdict });
    log.info(`[${h.id}] skeptic: ${verdict.verdict} (${verdict.severity})`);
    await appendDossier(repo.d, "Findings", [
      `- ${day()} #${h.id} ${verdict.verdict === "confirmed" ? `CONFIRMED ${verdict.severity}` : "REFUTED"}: ${finding.title} (${finding.location}). ${verdict.reasoning.replace(/\s+/g, " ").slice(0, 400)}`,
    ]);
    this.hunts.update(h, { status: verdict.verdict === "confirmed" ? "fixing" : "refuted" });
  }

  async #fixing(h: Hunt): Promise<void> {
    const repo = this.#repo(h);
    const mirror = this.repos.dir(repo);
    if (!h.verdict) throw new Error("no verdict");
    const resuming = !!(h.interrupted && h.fix === undefined && h.status === "fixing" && existsSync(`${checkoutOf(h)}/.git`));
    await prepareCheckout(h, mirror, h.base as string);
    await removeScratch(h, "fix.json");
    log.info(`[${h.id}] fixer starting`);
    const run = await runAgent({
      hunt: h,
      role: "fixer",
      proxy: this.proxy,
      system: hunterSystem(h, repo, checkoutOf(h), await readDossier(repo.d), privateSection(await privateContext(), repo.d), config.hunterMaxTurns),
      prompt: resuming ? `${fixerPrompt(h, h.verdict)}\n\n(Crowsnest restarted while you were fixing this; check git status and log, and carry on from where you got to.)` : fixerPrompt(h, h.verdict),
      resume: h.sessionId,
      maxTurns: config.hunterMaxTurns,
      timeoutMin: config.hunterTimeoutMin,
      onSession: (sessionId) => this.hunts.update(h, { sessionId }),
    });
    this.hunts.update(h, { costUsd: h.costUsd + run.costUsd, interrupted: false });
    const fix = await readScratch<FixReport>(h, "fix.json");
    if (!fix && run.limited) await this.#limited(h, "fixer");
    if (!fix || !["done", "cannot"].includes(fix.status)) throw new Error("the fixer finished without a report");
    this.hunts.update(h, { fix });
    if (fix.status === "cannot") {
      this.hunts.update(h, { status: "held" });
      await this.#tell(
        `🟠 Confirmed ${h.verdict.severity} vulnerability in ${repo.d} that I couldn't fix myself (#${h.id}): ${h.report?.findings[0]?.title}\n\n${h.report?.findings[0]?.impact}\n\nWhere: ${h.report?.findings[0]?.location}\nWhy no fix: ${fix.reason}\n\nIt's held, not published. Tell me to drop it, or fix it yourselves.`,
      );
      return;
    }
    const { commits, dirty } = await inspectCheckout(h, h.base as string);
    if (commits === 0) throw new Error("the fixer reported success but committed nothing");
    if (dirty) log.warn(`[${h.id}] uncommitted files left behind:\n${dirty}`);
    await collectCommits(h, mirror, h.base as string);
    if (isCritical(h)) {
      this.hunts.update(h, { status: "held" });
      const f = h.report?.findings[0];
      await this.#tell(
        [
          `🔴 ${h.verdict.severity === "critical" ? "Critical" : "Serious"} vulnerability in ${repo.d}, held for you (#${h.id}): ${f?.title}`,
          "",
          fix.impact ?? f?.impact ?? "",
          "",
          `Where: ${f?.location}`,
          `Second opinion: ${h.verdict.reasoning}`,
          "",
          `The fix is ready (${commits} commit${commits === 1 ? "" : "s"}, "${fix.title}"). Nothing is public yet. Tell me to open the PR, send you the patch to push yourselves, or drop it.`,
        ].join("\n"),
      );
      log.info(`[${h.id}] held for the operators`);
      return;
    }
    this.hunts.update(h, { status: "publishing" });
  }

  async #publishing(h: Hunt): Promise<void> {
    const repo = this.#repo(h);
    if (!h.fix || !h.base) throw new Error("nothing to publish");
    const pr = await openOrUpdatePr(h, repo, this.repos.dir(repo), h.fix, h.base);
    this.hunts.update(h, { status: "pr", prEventId: pr?.eventId, prUrl: pr?.url, prStatus: pr ? "open" : undefined });
    await appendDossier(repo.d, "Findings", [`- ${day()} #${h.id} PR: ${h.fix.title}${pr ? ` ${pr.url}` : " (not sent: PRs are off)"}`]);
    log.info(`[${h.id}] PR ${pr?.url ?? "(dry run)"}`);
    const sev = h.verdict?.severity ?? "";
    await this.#tell(`Opened a ${sev} security fix on ${repo.d}: [${h.fix.title}](${pr?.url ?? repo.web}) (#${h.id})`);
  }

  async #tell(text: string): Promise<void> {
    try {
      await this.dm.send(text);
    } catch (err) {
      log.warn(`could not message the operators: ${(err as Error).message}`);
    }
  }

  // ── What the operators can do with a held finding ─────────────────────────

  release(h: Hunt): string {
    if (h.status !== "held" || h.fix?.status !== "done") return `#${h.id} is ${h.status}${h.fix?.status === "cannot" ? " with no fix" : ""}; there's no held fix to publish`;
    this.hunts.update(h, { status: "publishing", disposition: "released for a public PR" });
    this.kick();
    return `#${h.id} is going out as a PR; I'll post the link when it's up`;
  }

  async sendPatch(h: Hunt, room: string[]): Promise<string> {
    if (h.fix?.status !== "done" || !["held", "pr", "patched"].includes(h.status)) return `#${h.id} has no finished fix`;
    const repo = this.#repo(h);
    const patch = await patchText(h, this.repos.dir(repo));
    const chunks: string[] = [];
    for (let i = 0; i < patch.length; i += 30_000) chunks.push(patch.slice(i, i + 30_000));
    if (chunks.length > 6) return `the patch is too big to send here (${Math.round(patch.length / 1024)} KiB); open a PR instead`;
    for (const [i, c] of chunks.entries()) {
      await this.dm.send(`Patch for #${h.id} (${repo.d}, base ${h.base?.slice(0, 12)})${chunks.length > 1 ? `, part ${i + 1}/${chunks.length}` : ""}. Apply with \`git am\`:\n\n\`\`\`\n${c}\n\`\`\``, room);
    }
    if (h.status === "held") this.hunts.update(h, { status: "patched", disposition: "patch sent to the operators" });
    return `sent the patch for #${h.id} (${chunks.length} message${chunks.length === 1 ? "" : "s"})`;
  }

  async dismiss(h: Hunt, reason: string): Promise<string> {
    if (["hunting", "verifying", "fixing", "publishing"].includes(h.status)) return `#${h.id} is ${h.status} right now; try again when it's done`;
    this.hunts.update(h, { status: "dismissed", disposition: reason });
    await appendDossier(h.repo, "Findings", [`- ${day()} #${h.id} DISMISSED by an operator: ${reason}`]);
    return `dropped #${h.id}`;
  }

  // ── Review rounds ─────────────────────────────────────────────────────────

  async #reviewRound(h: Hunt): Promise<void> {
    const repo = this.#repo(h);
    const mirror = this.repos.dir(repo);
    this.current = { hunt: h, stage: "review" };
    const given = h.reviews.slice();
    const prompt = reviewRoundPrompt(h);
    this.hunts.update(h, { pending: [] });
    try {
      await prepareCheckout(h, mirror, h.base as string, `refs/crowsnest/${h.id}`);
      await removeScratch(h, "fix.json");
      const run = await runAgent({
        hunt: h,
        role: "fixer",
        proxy: this.proxy,
        system: hunterSystem(h, repo, checkoutOf(h), await readDossier(repo.d), "", config.hunterMaxTurns),
        prompt,
        resume: h.sessionId,
        maxTurns: config.hunterMaxTurns,
        timeoutMin: config.hunterTimeoutMin,
        onSession: (sessionId) => this.hunts.update(h, { sessionId }),
      });
      this.hunts.update(h, { costUsd: h.costUsd + run.costUsd });
      const fix = await readScratch<FixReport>(h, "fix.json");
      if (!fix) {
        if (run.limited) {
          this.hunts.update(h, { pending: [prompt] });
          await backOff(`review round of #${h.id}`);
        } else log.warn(`[${h.id}] review round left no report`);
        return;
      }
      let reply = fix.review_reply?.trim() || fix.question?.trim();
      if (fix.status === "done") {
        const { commits } = await inspectCheckout(h, h.base as string);
        if (commits > 0) {
          await collectCommits(h, mirror, h.base as string);
          await openOrUpdatePr(h, repo, mirror, fix, h.base as string);
          this.hunts.update(h, { fix: { ...fix, title: h.fix?.title ?? fix.title } });
          log.info(`[${h.id}] sent a revision`);
        }
      }
      const last = given.at(-1);
      if (last && reply) {
        reply = reply.slice(0, 6000);
        await replyOnPr(this.signer, this.repos, h, last, reply).catch((err) => log.warn(`[${h.id}] could not reply on the PR: ${err.message}`));
      }
    } catch (err) {
      log.error(`[${h.id}] review round failed: ${(err as Error).message}`);
    } finally {
      this.hunts.update(h, { reviews: h.reviews.filter((r) => !given.some((g) => g.id === r.id)) });
    }
  }

  /** Delete checkouts nobody will need again (Claude sessions stay, for review rounds). */
  async sweep(): Promise<void> {
    const now = Date.now();
    for (const h of this.hunts.hunts) {
      if (h.swept) continue;
      const age = now - h.updatedAt;
      const done = ["nothing", "refuted", "dismissed", "failed", "patched"].includes(h.status) && age > 3 * 86_400_000;
      const prDone = h.status === "pr" && (h.prStatus === "merged" || h.prStatus === "closed" || age > 30 * 86_400_000) && h.pending.length === 0;
      if (!done && !prDone) continue;
      await removeCheckout(h);
      const repo = this.repos.get(h.repo);
      if (repo) await removePublishWorktree(h, this.repos.dir(repo));
      this.hunts.update(h, { swept: true });
    }
  }
}

function validReport(r: HuntReport | undefined): HuntReport | undefined {
  if (!r || !["found", "nothing"].includes(r.status)) return undefined;
  const findings = (Array.isArray(r.findings) ? r.findings : []).filter((f) => f && typeof f.title === "string" && SEVERITIES.includes(f.severity)).slice(0, 3);
  return {
    status: findings.length ? r.status : "nothing",
    summary: String(r.summary ?? "").slice(0, 2000),
    findings,
    cleared: (Array.isArray(r.cleared) ? r.cleared : []).slice(0, 20).map((c) => ({ area: String(c.area).slice(0, 200), class: String(c.class).slice(0, 120), reason: String(c.reason).slice(0, 400) })),
    leads: (Array.isArray(r.leads) ? r.leads : []).slice(0, 10).map((l) => ({ repo: l.repo ? String(l.repo) : undefined, area: String(l.area).slice(0, 200), idea: String(l.idea).slice(0, 500) })),
    card: typeof r.card === "string" ? r.card.slice(0, 6000) : undefined,
  };
}
