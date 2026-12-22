// Turning a finished fix into a pull request on ngit (or, privately, a patch).
// Everything here runs as the service user and is signed with Crowsnest's
// key; the agents only ever produced files.
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { nip19 } from "nostr-tools";
import { bundleCommits, checkoutOf } from "./agent.ts";
import { config } from "./config.ts";
import { exportFromWorker, exportedFile } from "./handoff.ts";
import { log } from "./log.ts";
import { run } from "./proc.ts";
import type { Repo } from "./repos.ts";
import type { FixReport, Hunt } from "./state.ts";

const ngit = (args: string[], cwd?: string) => run("ngit", ["--nsec-file", config.keyFile, ...args], { cwd, timeoutMs: 15 * 60_000 });

const MAX_BUNDLE = 200 * 1024 * 1024;
const ref = (hunt: Hunt) => `refs/crowsnest/${hunt.id}`;

/**
 * Take the hunt's commits into the mirror, as refs/crowsnest/<id>. Never
 * fetched from the checkout itself (git would run in a repository the agent
 * configured): from a bundle the worker wrote, which is only data.
 */
export async function collectCommits(hunt: Hunt, mirror: string, base: string): Promise<void> {
  const bundle = await bundleCommits(hunt, base);
  const copy = await exportFromWorker(hunt.id, checkoutOf(hunt), [bundle], MAX_BUNDLE);
  try {
    const file = await exportedFile(copy, bundle);
    if (!file) throw new Error("the worker's bundle is missing");
    await run("git", ["-C", mirror, "fetch", "--no-tags", file, `+HEAD:${ref(hunt)}`]);
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
}

const SEVERITY_LABEL: Record<string, string> = { critical: "🔴 Critical", high: "🟠 High", medium: "🟡 Medium", low: "🔵 Low" };

export function prDescription(hunt: Hunt, fix: FixReport): string {
  const finding = hunt.report?.findings[0];
  const severity = hunt.verdict?.severity ?? finding?.severity ?? "medium";
  const parts = [`**🔒 Security fix** · ${SEVERITY_LABEL[severity] ?? severity} severity${finding?.class ? ` · ${finding.class}` : ""}`];
  if (fix.impact?.trim()) parts.push(`## Impact\n\n${fix.impact.trim()}`);
  const summary = (fix.summary ?? "").replace(/^.*Generated with \[?Claude Code.*$/gim, "").trim();
  if (summary) parts.push(`## Details\n\n${summary}`);
  parts.push(
    `---\n_Found, verified and fixed by [Crowsnest](${config.selfRepoWeb}), Soapbox's AI security agent (${config.hunterModelName}). A second agent tried to refute the finding before this was opened, and the fix comes with a regression test, but it is a machine: please review carefully._`,
  );
  return parts.join("\n\n");
}

/** Open the PR, or add a revision to it, from a worktree of the mirror (ngit needs the nostr:// origin). */
export async function openOrUpdatePr(hunt: Hunt, repo: Repo, mirror: string, fix: FixReport, base: string): Promise<{ eventId: string; url: string } | undefined> {
  const wt = `${config.publishDir}/${hunt.id}`;
  if (!existsSync(wt)) await run("git", ["-C", mirror, "worktree", "add", "--detach", wt, ref(hunt)]);
  await run("git", ["-C", wt, "checkout", "-q", "-B", hunt.branch, ref(hunt)]);
  const subject = (hunt.prEventId ? hunt.fix?.title : fix.title)?.trim().slice(0, 120) || `Fix ${hunt.report?.findings[0]?.title ?? "a security issue"}`.slice(0, 120);
  const description = prDescription(hunt, fix);
  if (!config.openPrs) {
    log.info(`[${hunt.id}] CROWSNEST_OPEN_PRS is off; would have sent to ${repo.d}:\n${subject}\n\n${description}`);
    return undefined;
  }
  const args = ["send", "--defaults", "--force-pr", "--base", base, "--subject", subject, "--description", description, "--json"];
  if (hunt.prEventId) args.push("--in-reply-to", hunt.prEventId);
  const res = await ngit(args, wt);
  const eventId = findEventId(res.stdout) ?? hunt.prEventId;
  if (!eventId) throw new Error(`ngit send gave no event id: ${res.stdout.slice(0, 800)}`);
  const rootId = hunt.prEventId ?? eventId;
  const nevent = nip19.neventEncode({ id: rootId, relays: repo.relays.slice(0, 1) });
  return { eventId: rootId, url: `${repo.web.replace(/\/$/, "")}/prs/${nevent}` };
}

/** The fix as `git format-patch` output, for the operators to apply themselves. */
export async function patchText(hunt: Hunt, mirror: string): Promise<string> {
  if (!hunt.base) throw new Error("no base commit");
  const res = await run("git", ["-C", mirror, "format-patch", "--stdout", `${hunt.base}..${ref(hunt)}`], { maxBytes: 2 * 1024 * 1024 });
  return res.stdout;
}

/** ngit's JSON has moved between versions; take the first event id it names. */
function findEventId(stdout: string): string | undefined {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return stdout.match(/\b[0-9a-f]{64}\b/)?.[0];
  }
  const seen: string[] = [];
  const visit = (v: unknown, key = "") => {
    if (typeof v === "string") {
      if (/^[0-9a-f]{64}$/.test(v) && /id|event/i.test(key)) seen.push(v);
      else if (/^nevent1/.test(v)) {
        try {
          seen.push((nip19.decode(v).data as { id: string }).id);
        } catch {}
      }
    } else if (Array.isArray(v)) v.forEach((x) => visit(x, key));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) visit(x, k);
  };
  visit(json);
  return seen[0];
}

export async function removePublishWorktree(hunt: Hunt, mirror: string): Promise<void> {
  const wt = `${config.publishDir}/${hunt.id}`;
  if (existsSync(wt)) await run("git", ["-C", mirror, "worktree", "remove", "--force", wt]).catch(() => {});
}
