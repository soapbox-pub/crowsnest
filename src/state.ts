// What Crowsnest remembers: its hunts, a dossier per repository, and what
// the operators told it. JSON and Markdown files: a few hunts a day, not
// thousands, and a person can read (and fix) every one of them.
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { config } from "./config.ts";

// ── Hunts ───────────────────────────────────────────────────────────────────

export type HuntStatus =
  | "queued" // the manager chose it; not started
  | "hunting" // the hunter is looking
  | "verifying" // the skeptic is trying to refute what it found
  | "fixing" // the hunter, resumed, is fixing it
  | "held" // critical: waiting for the operators to say how to disclose it
  | "publishing" // opening the PR
  | "pr" // the PR is up
  | "patched" // the fix went to the operators as a patch, privately
  | "nothing" // found nothing (still worth something: see `report.cleared`)
  | "refuted" // the skeptic knocked it down
  | "dismissed" // an operator said drop it
  | "failed";

export type Severity = "critical" | "high" | "medium" | "low";

export interface Finding {
  title: string;
  severity: Severity;
  /** The bounty tier it would fall in: what attackers are paid to find. */
  tier: "key-theft" | "wallet-theft" | "impersonation" | "free-service" | "other";
  class: string;
  location: string;
  description: string;
  impact: string;
  poc?: { files?: string[]; command?: string; expected?: string };
}

export interface HuntReport {
  status: "found" | "nothing";
  summary: string;
  findings: Finding[];
  cleared: { area: string; class: string; reason: string }[];
  leads: { repo?: string; area: string; idea: string }[];
  /** The repository's threat card, when the brief asked for one. */
  card?: string;
}

export interface Verdict {
  verdict: "confirmed" | "refuted";
  severity: Severity;
  tier: Finding["tier"];
  reasoning: string;
}

export interface FixReport {
  status: "done" | "cannot" | "answered" | "needs_info";
  title?: string;
  impact?: string;
  summary?: string;
  reason?: string;
  review_reply?: string;
  question?: string;
}

export interface Brief {
  focus: string[];
  bugClass: string;
  hypothesis: string;
  rationale: string;
  writeCard: boolean;
}

export interface Hunt {
  id: string;
  repo: string;
  status: HuntStatus;
  brief: Brief;
  createdAt: number;
  updatedAt: number;
  /** The default branch's tip when the hunt began. */
  base?: string;
  branch: string;
  sessionId?: string;
  skepticSessionId?: string;
  /** The service restarted under a running stage; resume it. */
  interrupted?: boolean;
  report?: HuntReport;
  verdict?: Verdict;
  fix?: FixReport;
  prEventId?: string;
  prUrl?: string;
  prStatus?: "open" | "merged" | "closed" | "draft";
  /** What maintainers said on the PR, briefly, for the manager's calibration. */
  feedback: string[];
  /** Maintainers' instructions waiting for the fixer. */
  pending: string[];
  reviews: { id: string; pubkey: string; given?: boolean }[];
  /** Why it was dismissed or how it was disclosed, from the operators. */
  disposition?: string;
  costUsd: number;
  error?: string;
  swept?: boolean;
}

const huntsFile = () => `${config.stateDir}/hunts.json`;

export class HuntStore {
  hunts: Hunt[] = [];
  #writing: Promise<void> = Promise.resolve();

  load(): void {
    if (existsSync(huntsFile())) this.hunts = JSON.parse(readFileSync(huntsFile(), "utf8"));
    for (const h of this.hunts) {
      if (["hunting", "verifying", "fixing", "publishing"].includes(h.status)) h.interrupted = true;
    }
  }

  save(): Promise<void> {
    const snapshot = JSON.stringify(this.hunts, null, 2);
    this.#writing = this.#writing.then(async () => {
      await writeFile(`${huntsFile()}.tmp`, snapshot);
      await rename(`${huntsFile()}.tmp`, huntsFile());
    });
    return this.#writing;
  }

  create(repo: string, brief: Brief): Hunt {
    let id: string;
    do id = randomBytes(3).toString("hex");
    while (this.get(id));
    const now = Date.now();
    const hunt: Hunt = {
      id,
      repo,
      status: "queued",
      brief,
      createdAt: now,
      updatedAt: now,
      branch: `crowsnest/${id}-${slug(brief.bugClass)}`,
      feedback: [],
      pending: [],
      reviews: [],
      costUsd: 0,
    };
    this.hunts.push(hunt);
    void this.save();
    return hunt;
  }

  get(id: string): Hunt | undefined {
    const clean = id.replace(/^#/, "").toLowerCase();
    return this.hunts.find((h) => h.id === clean);
  }

  update(hunt: Hunt, patch: Partial<Hunt>): Hunt {
    Object.assign(hunt, patch, { updatedAt: Date.now() });
    void this.save();
    return hunt;
  }

  active(): Hunt[] {
    return this.hunts.filter((h) => ["queued", "hunting", "verifying", "fixing", "publishing"].includes(h.status) || (h.status === "pr" && h.pending.length > 0));
  }

  startedSince(ms: number): number {
    return this.hunts.filter((h) => h.createdAt >= ms).length;
  }

  forRepo(repo: string): Hunt[] {
    return this.hunts.filter((h) => h.repo === repo);
  }

  recent(limit: number): Hunt[] {
    return [...this.hunts].sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }
}

export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "hunt";
}

// ── Dossiers: one Markdown file per repository ──────────────────────────────

const dossierDir = () => `${config.stateDir}/dossiers`;
const dossierPath = (repo: string) => `${dossierDir()}/${repo.replace(/[^A-Za-z0-9._-]/g, "_")}.md`;

export async function readDossier(repo: string): Promise<string> {
  try {
    return await readFile(dossierPath(repo), "utf8");
  } catch {
    return "";
  }
}

export async function writeDossier(repo: string, text: string): Promise<void> {
  await mkdir(dossierDir(), { recursive: true });
  await writeFile(`${dossierPath(repo)}.tmp`, text.endsWith("\n") ? text : `${text}\n`);
  await rename(`${dossierPath(repo)}.tmp`, dossierPath(repo));
}

/** Put a threat card at the top of a dossier, replacing the old one. */
export async function setCard(repo: string, card: string): Promise<void> {
  const old = await readDossier(repo);
  const rest = old.replace(/^## Threat card[\s\S]*?(?=^## |(?![\s\S]))/m, "").replace(/^# .*\n+/, "");
  await writeDossier(repo, `# ${repo}\n\n## Threat card\n\n${card.trim()}\n\n${rest.trim()}\n`);
}

/** Append a line to a section of the dossier, creating it if needed. */
export async function appendDossier(repo: string, section: string, lines: string[]): Promise<void> {
  if (!lines.length) return;
  let text = await readDossier(repo);
  if (!text) text = `# ${repo}\n`;
  const header = `## ${section}`;
  if (!text.includes(`\n${header}\n`)) text = `${text.trimEnd()}\n\n${header}\n`;
  const at = text.indexOf(`\n${header}\n`) + header.length + 2;
  const next = text.indexOf("\n## ", at);
  const end = next === -1 ? text.length : next;
  const body = text.slice(at, end).trimEnd();
  text = `${text.slice(0, at)}${body ? `${body}\n` : ""}${lines.join("\n")}\n${next === -1 ? "" : `\n${text.slice(next + 1)}`}`;
  await writeDossier(repo, text);
}

// ── What the operators said: steering notes and the pause switch ───────────

export interface Note {
  at: number;
  by: string;
  text: string;
}

interface Control {
  paused: boolean;
  notes: Note[];
  /** Said hello in the operators' chat. */
  introduced?: boolean;
}

const controlFile = () => `${config.stateDir}/control.json`;

export class ControlStore {
  state: Control = { paused: false, notes: [] };

  load(): void {
    if (existsSync(controlFile())) this.state = { ...this.state, ...JSON.parse(readFileSync(controlFile(), "utf8")) };
  }

  async save(): Promise<void> {
    await writeFile(`${controlFile()}.tmp`, JSON.stringify(this.state, null, 2));
    await rename(`${controlFile()}.tmp`, controlFile());
  }

  async note(by: string, text: string): Promise<void> {
    this.state.notes = [...this.state.notes, { at: Date.now(), by, text: text.slice(0, 2000) }].slice(-30);
    await this.save();
  }

  async forget(index: number): Promise<boolean> {
    if (!this.state.notes[index]) return false;
    this.state.notes.splice(index, 1);
    await this.save();
    return true;
  }

  async setPaused(paused: boolean): Promise<void> {
    this.state.paused = paused;
    await this.save();
  }
}


/** The operators' private context file, if there is one. */
export async function privateContext(): Promise<string> {
  try {
    return (await readFile(config.privateContextFile, "utf8")).trim();
  } catch {
    return "";
  }
}

/** The part of the private context about one repository (its "## <repo>" section). */
export function privateSection(text: string, repo: string): string {
  const re = new RegExp(`^## ${repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m");
  return text.match(re)?.[1]?.trim() ?? "";
}
