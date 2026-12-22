// The manager: one Opus turn that reads what Crowsnest knows and picks the
// next hunt. It sees a digest (every repository's facts, the recent hunts and
// their outcomes, open leads, PR feedback, the operators' notes) and can look
// closer with read-only tools over the mirrors' git objects. It has no shell.
import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { AuthProxy } from "./authproxy.ts";
import { config } from "./config.ts";
import { readCosts, startOfDay } from "./costs.ts";
import { briefLine, managerSystem } from "./prompts.ts";
import type { Repo, RepoStore } from "./repos.ts";
import { type ControlStore, type Hunt, type HuntStore, privateContext, readDossier, writeDossier } from "./state.ts";
import { bad, ok, toolTurn } from "./turn.ts";

const DAY = 24 * 3600_000;
const date = (ms?: number) => (ms ? new Date(ms).toISOString().slice(0, 10) : "never");

export interface Decision {
  hunt?: Hunt;
  restHours?: number;
}

function outcome(h: Hunt): string {
  const f = h.report?.findings[0];
  switch (h.status) {
    case "nothing":
      return `nothing found${h.report?.cleared.length ? `; cleared: ${h.report.cleared.map((c) => `${c.area} (${c.class})`).join("; ")}` : ""}`;
    case "refuted":
      return `claimed "${f?.title}", refuted: ${h.verdict?.reasoning.slice(0, 200)}`;
    case "pr":
      return `${h.verdict?.severity ?? f?.severity} "${f?.title}" → PR ${h.prStatus ?? "open"}${h.feedback.length ? `; maintainers said: ${h.feedback.map((x) => `"${x.slice(0, 160)}"`).join(" ")}` : ""}`;
    case "held":
      return `${h.verdict?.severity} "${f?.title}" → held for the operators`;
    case "patched":
      return `${h.verdict?.severity} "${f?.title}" → fixed privately (${h.disposition ?? "patch sent"})`;
    case "dismissed":
      return `"${f?.title}" dismissed by an operator: ${h.disposition ?? ""}`;
    case "failed":
      return `failed: ${h.error?.slice(0, 160)}`;
    default:
      return h.status;
  }
}

export async function digest(repos: RepoStore, hunts: HuntStore, control: ControlStore): Promise<string> {
  const costs = await readCosts();
  const today = startOfDay();
  const spent = (since: number) => costs.filter((c) => c.ts >= since).reduce((a, c) => a + c.usd, 0);
  const lines: string[] = [];
  lines.push(
    `Now: ${new Date().toISOString().slice(0, 16)}Z. Spent today: $${spent(today).toFixed(2)} of $${config.dailyBudgetUsd}; hunts started today: ${hunts.startedSince(today)} of ${config.maxHuntsPerDay}; last 7 days: $${spent(Date.now() - 7 * DAY).toFixed(2)}.`,
  );
  const notes = control.state.notes;
  lines.push("", "# Operators' notes (instructions; newest last)", notes.length ? notes.map((n, i) => `${i}. ${date(n.at)}: ${n.text}`).join("\n") : "(none)");
  const priv = await privateContext();
  if (priv) lines.push("", "# Private context from the operators (never repeat it in a brief verbatim; hunters get the part about their repository)", priv);

  lines.push("", `# Repositories (${repos.repos.length})`, "repo | what | languages | files | last commit | commits in 30d | hunts (last) | changed since last hunt | dependency advisories | card");
  for (const r of [...repos.repos].sort((a, b) => (b.headAt ?? 0) - (a.headAt ?? 0))) {
    const mine = hunts.forRepo(r.d).sort((a, b) => b.createdAt - a.createdAt);
    const last = mine.find((h) => h.base);
    let changed = "-";
    if (last?.base && r.head) {
      const c = await repos.changedSince(r, last.base).catch(() => undefined);
      changed = c ? `${c.commits} commits, ${c.files.length} files` : "?";
    }
    const dossier = await readDossier(r.d);
    const adv = r.advisories ? (r.advisories.total < 0 ? "scan failed" : r.advisories.total === 0 ? "0" : `${r.advisories.total} (top: ${r.advisories.top.slice(0, 3).map((a) => `${a.pkg} ${a.id} sev ${a.severity}`).join("; ")})`) : "?";
    lines.push(
      [
        r.d,
        r.description.slice(0, 90) || r.name,
        r.facts?.langs ?? "?",
        r.facts?.files ?? "?",
        date(r.headAt),
        r.facts?.commits30d ?? "?",
        mine.length ? `${mine.length} (${date(mine[0].createdAt)})` : "0",
        changed,
        adv,
        dossier.includes("## Threat card") ? "yes" : "no",
      ].join(" | ") + (r.error ? ` | FETCH ERROR: ${r.error.slice(0, 80)}` : ""),
    );
  }

  const recent = hunts.recent(25);
  lines.push("", "# Recent hunts (newest first)", recent.length ? recent.map((h) => `#${h.id} ${date(h.createdAt)} ${h.repo}: ${briefLine(h.brief)} → ${outcome(h)} ($${h.costUsd.toFixed(0)})`).join("\n") : "(none yet: this is the first)");

  const leads = hunts
    .recent(40)
    .flatMap((h) => (h.report?.leads ?? []).map((l) => `- [from #${h.id}, ${date(h.createdAt)}] ${l.repo ?? h.repo}: ${l.area}: ${l.idea}`))
    .slice(0, 30);
  // Findings a hunter had to leave behind (it pursues only its strongest).
  const unpursued = hunts
    .recent(40)
    .flatMap((h) => (h.report?.findings.slice(1) ?? []).map((f) => `- [unverified, from #${h.id}] ${h.repo}: ${f.severity} ${f.title} at ${f.location}`));
  lines.push("", "# Leads hunters left (check the dossier before following one: it may have been)", [...unpursued, ...leads].join("\n") || "(none)");
  return lines.join("\n");
}

export async function decide(deps: { proxy: AuthProxy; repos: RepoStore; hunts: HuntStore; control: ControlStore; nudge?: string }): Promise<Decision> {
  const { repos, hunts } = deps;
  const decision: Decision = {};
  const repoOf = (d: string): Repo | undefined => repos.get(d);
  const need = (d: string) => {
    const r = repoOf(d);
    if (!r || !r.head) throw new Error(`no repository ${d} (or it hasn't been fetched)`);
    return r;
  };
  const guard = async (f: () => Promise<string>) => {
    try {
      return ok((await f()).slice(0, 60_000));
    } catch (err) {
      return bad((err as Error).message);
    }
  };

  const tools = [
    tool("read_dossier", "What Crowsnest knows about a repository: its threat card, coverage (what was hunted, at which commit, what was cleared), leads and findings.", { repo: z.string() }, async ({ repo }) =>
      guard(async () => (await readDossier(repo)) || "(empty: never hunted)"),
    ),
    tool("repo_tree", "Files and folders of a repository at its latest commit, to a depth.", { repo: z.string(), path: z.string().optional(), depth: z.number().int().min(1).max(6).optional() }, async ({ repo, path, depth }) =>
      guard(() => repos.tree(need(repo), path, depth ?? 2)),
    ),
    tool("repo_read", "Read a file of a repository at its latest commit (line numbers included).", { repo: z.string(), path: z.string(), from: z.number().int().min(1).optional(), to: z.number().int().optional() }, async ({ repo, path, from, to }) =>
      guard(() => repos.read(need(repo), path, from ?? 1, to ?? (from ?? 1) + 300)),
    ),
    tool("repo_grep", "Search a repository at its latest commit (git grep -E, at most 5 hits per file).", { repo: z.string(), pattern: z.string(), path: z.string().optional() }, async ({ repo, pattern, path }) =>
      guard(() => repos.grep(need(repo), pattern, path)),
    ),
    tool("repo_log", "Recent commits of a repository with the files they touched; optionally only since a commit, or only under a path.", { repo: z.string(), since: z.string().optional(), path: z.string().optional(), limit: z.number().int().min(1).max(100).optional() }, async ({ repo, since, path, limit }) =>
      guard(() => repos.log(need(repo), { since, path, limit })),
    ),
    tool("hunt_report", "A past hunt in full: its brief, report, verdict, fix and PR.", { id: z.string() }, async ({ id }) =>
      guard(async () => {
        const h = hunts.get(id);
        if (!h) throw new Error("no such hunt");
        return JSON.stringify({ ...h, pending: undefined, reviews: undefined }, null, 2);
      }),
    ),
    tool("update_dossier", "Rewrite a repository's dossier (Markdown). Keep its threat card; compact the coverage; drop stale leads.", { repo: z.string(), markdown: z.string().min(20).max(40_000) }, async ({ repo, markdown }) =>
      guard(async () => {
        need(repo);
        await writeDossier(repo, markdown);
        return "saved";
      }),
    ),
    tool(
      "start_hunt",
      "Start the next hunt: one repository, a narrow focus, one bug class, a concrete hypothesis. Call it at most once.",
      {
        repo: z.string(),
        focus: z.array(z.string()).max(12).describe("Paths (files or folders) to start from"),
        bug_class: z.string().min(3).max(200).describe("What kind of vulnerability, e.g. 'unverified zap receipts shown as genuine'"),
        hypothesis: z.string().min(10).max(2000).describe("Why this might be vulnerable, concretely"),
        rationale: z.string().min(10).max(1000).describe("Why this hunt now, over the others"),
        write_card: z.boolean().describe("Ask the hunter to write the repository's threat card too (when the dossier has none, or it's stale)"),
      },
      async ({ repo, focus, bug_class, hypothesis, rationale, write_card }) =>
        guard(async () => {
          if (decision.hunt) throw new Error("already started one");
          need(repo);
          decision.hunt = hunts.create(repo, { focus, bugClass: bug_class, hypothesis, rationale, writeCard: write_card });
          return `started hunt #${decision.hunt.id}`;
        }),
    ),
    tool("rest", "Start no hunt now: nothing is worth one until something changes.", { hours: z.number().min(1).max(48), reason: z.string() }, async ({ hours }) => {
      decision.restHours = hours;
      return ok("resting");
    }),
  ];

  const prompt = [
    "Choose Crowsnest's next hunt.",
    deps.nudge ? `\nAn operator asked for this just now; give it priority unless it makes no sense: ${deps.nudge}\n` : "",
    await digest(repos, hunts, deps.control),
  ].join("\n");
  await toolTurn({
    proxy: deps.proxy,
    kind: "manager",
    model: config.managerModel,
    tag: "manager",
    system: managerSystem(),
    prompt,
    tools,
    maxTurns: config.managerMaxTurns,
    effort: "high",
  });
  return decision;
}
