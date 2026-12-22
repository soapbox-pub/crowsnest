// The sandboxed side: Opus agents (hunter, skeptic, fixer) in a hunt's own
// checkout, running as crowsnest-worker and reaching the model only through
// the auth proxy.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { query, type SDKMessage, type SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import type { AuthProxy } from "./authproxy.ts";
import { config } from "./config.ts";
import { isLimitError, recordCost, type CostKind } from "./costs.ts";
import { readAsWorker } from "./handoff.ts";
import { log } from "./log.ts";
import { removeWorkerFiles, run, runAsWorker, workerCommand } from "./proc.ts";
import type { Hunt } from "./state.ts";

export const checkoutOf = (hunt: Hunt) => `${config.workDir}/${hunt.id}`;
/** Where agents leave reports and scratch; never committed. */
export const SCRATCH = ".crowsnest";
/** Where the service's handoffs (the bundle) are written, as the worker. */
export const HANDOFF = `${SCRATCH}/handoff`;

/** A fresh checkout of the repository at `base`, owned by the worker, with dependencies where that's cheap. */
export async function prepareCheckout(hunt: Hunt, mirror: string, base: string, startRef?: string): Promise<void> {
  const dir = checkoutOf(hunt);
  const marker = `${dir}/.git/crowsnest-prepared`;
  if (existsSync(marker)) return;
  // Never once an agent has worked here: its work is in this directory.
  if (hunt.sessionId && existsSync(`${dir}/.git`)) {
    await runAsWorker(hunt.id, "touch", [marker]);
    return;
  }
  if (existsSync(dir)) await removeWorkerFiles(hunt.id, dir);
  await run("chmod", ["-R", "a+rX", `${mirror}/.git`]);
  await runAsWorker(hunt.id, "git", ["clone", "--shared", "--no-checkout", mirror, dir], { timeoutMs: 10 * 60_000 });
  if (startRef) {
    // A swept hunt coming back for review: start from what it published.
    await runAsWorker(hunt.id, "git", ["-C", dir, "fetch", "-q", "origin", startRef]);
    await runAsWorker(hunt.id, "git", ["-C", dir, "checkout", "-q", "-b", hunt.branch, "FETCH_HEAD"]);
  } else await runAsWorker(hunt.id, "git", ["-C", dir, "checkout", "-q", "-b", hunt.branch, base]);
  await runAsWorker(hunt.id, "sh", ["-c", `printf '${SCRATCH}/\\n' >> '${dir}/.git/info/exclude'`]);
  // Dependencies, best effort: the agent can install what's missing itself.
  // Only here, on the default branch as it stands, is the shared cache writable.
  const has = (f: string) => existsSync(`${dir}/${f}`);
  const installs: [string, string[]][] = [];
  if (has("package-lock.json")) installs.push(["npm", ["ci", "--no-audit", "--no-fund", "--prefer-offline"]]);
  else if (has("bun.lock") || has("bun.lockb")) installs.push(["bun", ["install", "--frozen-lockfile"]]);
  if (has("Cargo.lock")) installs.push(["cargo", ["fetch", "--locked"]]);
  for (const [cmd, args] of installs) {
    log.info(`[${hunt.id}] ${cmd} ${args[0]}`);
    // The shared cache only for the default branch as it stands, never for an agent's branch.
    await runAsWorker(hunt.id, cmd, args, { cwd: dir, timeoutMs: 30 * 60_000, prepare: !startRef }).catch((err) =>
      log.warn(`[${hunt.id}] ${cmd} ${args[0]} failed (the agent can retry): ${(err as Error).message.slice(0, 300)}`),
    );
  }
  await runAsWorker(hunt.id, "touch", [marker]);
}

/** Spawn the Claude Code CLI as the worker, with only what it needs. */
function spawnAsWorker(hunt: Hunt, token: string) {
  return (opts: SpawnOptions) => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.env)) {
      // The SDK's own variables (entrypoint, version, our proxy settings).
      if (v !== undefined && /^(CLAUDE_|ANTHROPIC_|DISABLE_|MCP_)/.test(k)) env[k] = v;
    }
    env.ANTHROPIC_AUTH_TOKEN = token;
    env.CARGO_BUILD_JOBS = String(config.testWorkers);
    const { command, args } = workerCommand(hunt.id, opts.command, opts.args, env);
    const child = spawn(command, args, { cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    let tail = "";
    child.stderr?.on("data", (d) => (tail = (tail + d).slice(-4000)));
    child.on("exit", (code) => {
      if (code) log.warn(`[${hunt.id}] claude CLI exited ${code}: ${tail.trim() || "(no stderr)"}`);
    });
    return child;
  };
}

export interface AgentRun {
  sessionId?: string;
  costUsd: number;
  lastText: string;
  /** The run ended on the subscription's limits, not on its own. */
  limited: boolean;
}

export async function runAgent(opts: {
  hunt: Hunt;
  role: Extract<CostKind, "hunter" | "skeptic" | "fixer">;
  proxy: AuthProxy;
  system: string;
  prompt: string;
  resume?: string;
  maxTurns: number;
  timeoutMin: number;
  onSession: (id: string) => void;
}): Promise<AgentRun> {
  const { hunt, role } = opts;
  const token = opts.proxy.issue(`${hunt.id}-${role}`);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), opts.timeoutMin * 60_000);
  let sessionId = opts.resume;
  let costUsd = 0;
  let lastText = "";
  let limited = false;
  try {
    const q = query({
      prompt: opts.prompt,
      options: {
        model: config.hunterModel,
        cwd: checkoutOf(hunt),
        resume: opts.resume,
        systemPrompt: { type: "preset", preset: "claude_code", append: opts.system },
        tools: { type: "preset", preset: "claude_code" },
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        settingSources: ["project"],
        settings: { attribution: { commit: "", pr: "", sessionUrl: false } },
        // Over stdin, not on a command line other processes could read.
        settingsDelivery: "initialize",
        maxTurns: opts.maxTurns,
        abortController: abort,
        env: {
          ANTHROPIC_BASE_URL: opts.proxy.baseUrl,
          CLAUDE_AGENT_SDK_CLIENT_APP: "crowsnest/0.1",
          DISABLE_AUTOUPDATER: "1",
        },
        spawnClaudeCodeProcess: spawnAsWorker(hunt, token),
        stderr: (data: string) => log.debug(`[${hunt.id}] cli: ${data.trim()}`),
      },
    });
    for await (const m of q as AsyncIterable<SDKMessage>) {
      if (m.type === "system" && m.subtype === "init") {
        sessionId = m.session_id;
        opts.onSession(sessionId);
      }
      if (m.type === "assistant") {
        for (const block of m.message.content) {
          if (block.type === "text" && block.text.trim()) lastText = block.text.trim();
          if (block.type === "tool_use") log.debug(`[${hunt.id}] ${role} ${block.name} ${JSON.stringify(block.input).slice(0, 160)}`);
        }
        if (m.error && isLimitError(String(m.error))) limited = true;
      }
      if (m.type === "result") {
        costUsd = m.total_cost_usd ?? 0;
        if (m.subtype !== "success") log.warn(`[${hunt.id}] ${role} ended: ${m.subtype}`);
        if (m.is_error && isLimitError(JSON.stringify(m))) limited = true;
      }
    }
  } catch (err) {
    if (isLimitError((err as Error).message)) limited = true;
    else if (!abort.signal.aborted) throw Object.assign(err as Error, { costUsd });
  } finally {
    clearTimeout(timer);
    opts.proxy.revoke(token);
    await recordCost({ kind: role, usd: costUsd, model: config.hunterModel, hunt: hunt.id });
  }
  if (limited) log.warn(`[${hunt.id}] ${role} hit the subscription's limits`);
  return { sessionId, costUsd, lastText, limited };
}

/** A JSON file the agent left in its scratch folder, read as the worker. */
export async function readScratch<T>(hunt: Hunt, name: string): Promise<T | undefined> {
  try {
    const text = await readAsWorker(hunt.id, `${checkoutOf(hunt)}/${SCRATCH}/${name}`);
    return text === undefined ? undefined : (JSON.parse(text) as T);
  } catch {
    return undefined;
  }
}

export async function removeScratch(hunt: Hunt, name: string): Promise<void> {
  await runAsWorker(hunt.id, "rm", ["-f", `${checkoutOf(hunt)}/${SCRATCH}/${name}`]).catch(() => {});
}

/** Commits on the branch, and anything left uncommitted. Git runs as the worker. */
export async function inspectCheckout(hunt: Hunt, base: string): Promise<{ commits: number; dirty: string }> {
  const dir = checkoutOf(hunt);
  const count = await runAsWorker(hunt.id, "git", ["-C", dir, "rev-list", "--count", `${base}..HEAD`]);
  const status = await runAsWorker(hunt.id, "git", ["-C", dir, "status", "--porcelain"]);
  return { commits: Number(count.stdout.trim()), dirty: status.stdout.trim() };
}

/** The branch as a git bundle, written by the worker: data, never a repository we'd run git in. */
export async function bundleCommits(hunt: Hunt, base: string): Promise<string> {
  const dir = checkoutOf(hunt);
  const rel = `${HANDOFF}/branch.bundle`;
  await runAsWorker(hunt.id, "mkdir", ["-p", `${dir}/${HANDOFF}`]);
  await runAsWorker(hunt.id, "git", ["-C", dir, "bundle", "create", rel, `${base}..HEAD`], { timeoutMs: 10 * 60_000 });
  return rel;
}

export async function removeCheckout(hunt: Hunt): Promise<void> {
  await removeWorkerFiles(hunt.id, checkoutOf(hunt)).catch(() => {});
}
