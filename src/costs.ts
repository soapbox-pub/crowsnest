// What Crowsnest spends, one JSON line per model run, and the brakes built on
// it. The figures are the Agent SDK's API-equivalent prices: on a
// subscription nothing is billed per run, so read them as "how much of the
// plan's limits this used".
import { existsSync, readFileSync } from "node:fs";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { config } from "./config.ts";
import { log } from "./log.ts";

export type CostKind = "manager" | "hunter" | "skeptic" | "fixer" | "chat" | "review";

export interface CostEntry {
  ts: number;
  kind: CostKind;
  usd: number;
  model: string;
  hunt?: string;
}

const file = () => `${config.stateDir}/costs.jsonl`;
const backoffFile = () => `${config.stateDir}/backoff.json`;

/** One short line per entry: appends from one process don't interleave. */
export async function recordCost(entry: Omit<CostEntry, "ts">): Promise<void> {
  if (!(entry.usd > 0)) return;
  try {
    await appendFile(file(), `${JSON.stringify({ ts: Date.now(), ...entry })}\n`);
  } catch (err) {
    log.warn(`recording cost: ${(err as Error).message}`);
  }
}

export async function readCosts(): Promise<CostEntry[]> {
  let raw = "";
  try {
    raw = await readFile(file(), "utf8");
  } catch {
    return [];
  }
  const out: CostEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {} // a torn last line from a crash costs one entry, not the report
  }
  return out;
}

/** Midnight, local time: budgets are per calendar day. */
export function startOfDay(ms = Date.now()): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export async function spentSince(ms: number): Promise<number> {
  return (await readCosts()).filter((e) => e.ts >= ms).reduce((a, e) => a + e.usd, 0);
}

// ── Backing off when the subscription says stop ─────────────────────────────

let backoffUntil = 0;
try {
  if (existsSync(backoffFile())) backoffUntil = JSON.parse(readFileSync(backoffFile(), "utf8")).until ?? 0;
} catch {}

export function backedOffUntil(): number {
  return backoffUntil > Date.now() ? backoffUntil : 0;
}

/** Did a run end because of the plan's limits rather than its own failure? */
export function isLimitError(text: string): boolean {
  return /rate.?limit|usage limit|429|overloaded|529|quota|too many requests|limit reached/i.test(text);
}

export async function backOff(reason: string): Promise<void> {
  backoffUntil = Date.now() + config.backoffMin * 60_000;
  log.warn(`backing off for ${config.backoffMin} min: ${reason.slice(0, 200)}`);
  await writeFile(backoffFile(), JSON.stringify({ until: backoffUntil, reason: reason.slice(0, 500) })).catch(() => {});
}
