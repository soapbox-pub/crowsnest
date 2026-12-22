// The repositories Crowsnest audits: every one its owners announce on Nostr
// (NIP-34), mirrored locally and fetched on a timer, with the cheap facts
// about each (languages, size, activity, dependency advisories) that the
// manager weighs before it spends a model run on anything.
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile, rename, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nip19, type Event } from "nostr-tools";
import { config } from "./config.ts";
import { log } from "./log.ts";
import { hexOf, pool } from "./nostr.ts";
import { run } from "./proc.ts";

export interface Advisory {
  id: string;
  pkg: string;
  severity: string;
  summary: string;
}

export interface Repo {
  d: string;
  owner: string;
  name: string;
  description: string;
  relays: string[];
  cloneUrl: string;
  web: string;
  maintainers: string[];
  defaultBranch?: string;
  head?: string;
  headAt?: number;
  fetchedAt?: number;
  error?: string;
  facts?: {
    head: string;
    files: number;
    langs: string;
    top: string;
    commits30d: number;
    lockfiles: string[];
  };
  advisories?: { head: string; total: number; top: Advisory[] };
}

const file = () => `${config.stateDir}/repos.json`;

const LANG: Record<string, string> = {
  ts: "TypeScript", tsx: "TypeScript", js: "JavaScript", jsx: "JavaScript", mjs: "JavaScript", mts: "TypeScript",
  rs: "Rust", go: "Go", py: "Python", ex: "Elixir", exs: "Elixir", rb: "Ruby", kt: "Kotlin", swift: "Swift",
  java: "Java", c: "C", h: "C", cpp: "C++", sh: "Shell", nix: "Nix", sql: "SQL", html: "HTML", css: "CSS",
  vue: "Vue", svelte: "Svelte", dart: "Dart", php: "PHP", gd: "GDScript", zig: "Zig",
};

const LOCKFILES = /(^|\/)(package-lock\.json|Cargo\.lock|bun\.lock|yarn\.lock|pnpm-lock\.yaml|go\.mod|deno\.lock|poetry\.lock|requirements\.txt|Gemfile\.lock|mix\.lock|pubspec\.lock|composer\.lock)$/;

export class RepoStore {
  repos: Repo[] = [];
  #writing: Promise<void> = Promise.resolve();
  #lock: Promise<unknown> = Promise.resolve();

  load(): void {
    if (existsSync(file())) this.repos = JSON.parse(readFileSync(file(), "utf8"));
  }

  save(): Promise<void> {
    const snapshot = JSON.stringify(this.repos, null, 2);
    this.#writing = this.#writing.then(async () => {
      await writeFile(`${file()}.tmp`, snapshot);
      await rename(`${file()}.tmp`, file());
    });
    return this.#writing;
  }

  get(d: string): Repo | undefined {
    return this.repos.find((r) => r.d === d);
  }

  dir(repo: Repo): string {
    return `${config.reposDir}/${repo.d}`;
  }

  /** Who may speak for a repository: its owner and the maintainers it lists. */
  isMaintainer(repo: Repo, pubkey: string): boolean {
    return repo.owner === pubkey || repo.maintainers.includes(pubkey);
  }

  /** Read the owners' announcements; add new repositories, update known ones. */
  async discover(): Promise<void> {
    const owners = config.owners.map(hexOf);
    const events = await pool.querySync(config.gitRelays, { kinds: [30617], authors: owners }, { maxWait: 8000 });
    const latest = new Map<string, Event>();
    for (const e of events) {
      const d = e.tags.find((t) => t[0] === "d")?.[1];
      if (!d || config.skipRepos.includes(d)) continue;
      const key = `${e.pubkey}:${d}`;
      if ((latest.get(key)?.created_at ?? 0) < e.created_at) latest.set(key, e);
    }
    let added = 0;
    for (const e of latest.values()) {
      const tag = (n: string) => e.tags.find((t) => t[0] === n);
      const d = tag("d")?.[1] as string;
      const relays = (tag("relays")?.slice(1) ?? []).filter((r) => /^wss?:\/\//.test(r));
      const relay = relays.find((r) => r.includes("relay.ngit.dev")) ?? relays[0] ?? config.gitRelays[0];
      const npub = nip19.npubEncode(e.pubkey);
      const host = relay.replace(/^wss?:\/\//, "").replace(/\/$/, "");
      const fields = {
        d,
        owner: e.pubkey,
        name: tag("name")?.[1] ?? d,
        description: (tag("description")?.[1] ?? "").slice(0, 300),
        relays: relays.length ? relays : config.gitRelays,
        cloneUrl: `nostr://${npub}/${host}/${d}`,
        web: tag("web")?.[1] ?? `${config.gitWeb}/${npub}/${host}/${d}`,
        maintainers: [...new Set(e.tags.filter((t) => t[0] === "maintainers").flatMap((t) => t.slice(1)).filter((p) => /^[0-9a-f]{64}$/.test(p)))],
      };
      const known = this.get(d);
      if (known) Object.assign(known, fields);
      else {
        this.repos.push(fields);
        added++;
      }
    }
    log.info(`repos: ${this.repos.length} known${added ? `, ${added} new` : ""}`);
    await this.save();
  }

  /** Clone or fetch one repository; returns whether its default branch moved. */
  refresh(repo: Repo): Promise<boolean> {
    const next = this.#lock.then(() => this.#refresh(repo));
    this.#lock = next.catch(() => {});
    return next;
  }

  async #refresh(repo: Repo): Promise<boolean> {
    const dir = this.dir(repo);
    try {
      await mkdir(config.reposDir, { recursive: true });
      if (!existsSync(`${dir}/.git`)) {
        log.info(`cloning ${repo.cloneUrl}`);
        await rm(dir, { recursive: true, force: true });
        await run("git", ["clone", "--no-checkout", repo.cloneUrl, dir], { timeoutMs: 30 * 60_000, umask: "022" });
        // Hunts clone --shared from here and borrow its objects.
        await run("git", ["-C", dir, "config", "gc.auto", "0"]);
        await run("git", ["-C", dir, "config", "core.sharedRepository", "0644"]);
      }
      // Workers clone from here as another user. The remote helper only
      // honours the umask, not core.sharedRepository, so anything still
      // unreadable afterwards is repaired. The code is public.
      await run("git", ["-C", dir, "fetch", "--prune", "origin", "+refs/heads/*:refs/remotes/origin/*"], { timeoutMs: 20 * 60_000, umask: "022" });
      await run("chmod", ["-R", "a+rX", `${dir}/.git`]);
      const branch = await this.#defaultBranch(dir);
      const head = (await run("git", ["-C", dir, "rev-parse", `refs/remotes/origin/${branch}`])).stdout.trim();
      await run("git", ["-C", dir, "update-ref", "refs/crowsnest/head", head]);
      const at = Number((await run("git", ["-C", dir, "log", "-1", "--format=%ct", head])).stdout.trim()) * 1000;
      const moved = head !== repo.head;
      Object.assign(repo, { defaultBranch: branch, head, headAt: at, fetchedAt: Date.now(), error: undefined });
      if (repo.facts?.head !== head) repo.facts = await this.#facts(dir, head);
      if (repo.advisories?.head !== head) repo.advisories = await this.#advisories(dir, head, repo.facts?.lockfiles ?? []);
      await this.save();
      return moved;
    } catch (err) {
      repo.error = (err as Error).message.slice(0, 300);
      log.warn(`refreshing ${repo.d}: ${repo.error}`);
      await this.save();
      return false;
    }
  }

  async #defaultBranch(dir: string): Promise<string> {
    const sym = await run("git", ["-C", dir, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { check: false });
    if (sym.code === 0 && sym.stdout.trim()) return sym.stdout.trim().replace(/^origin\//, "");
    const heads = (await run("git", ["-C", dir, "for-each-ref", "--format=%(refname:short)", "refs/remotes/origin/"])).stdout.split("\n");
    for (const b of ["main", "master", "develop"]) if (heads.includes(`origin/${b}`)) return b;
    const first = heads.find((h) => h && h !== "origin/HEAD");
    if (!first) throw new Error("no branches");
    return first.replace(/^origin\//, "");
  }

  async #facts(dir: string, head: string): Promise<Repo["facts"]> {
    const files = (await run("git", ["-C", dir, "ls-tree", "-r", "--name-only", head], { maxBytes: 32 * 1024 * 1024 })).stdout.split("\n").filter(Boolean);
    const counts = new Map<string, number>();
    for (const f of files) {
      if (/(^|\/)(node_modules|vendor|dist|third_party)\//.test(f)) continue;
      const lang = LANG[f.split(".").pop()?.toLowerCase() ?? ""];
      if (lang) counts.set(lang, (counts.get(lang) ?? 0) + 1);
    }
    const total = [...counts.values()].reduce((a, b) => a + b, 0) || 1;
    const langs = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([l, n]) => `${l} ${Math.round((100 * n) / total)}%`).join(", ");
    const top = [...new Set(files.map((f) => (f.includes("/") ? `${f.split("/")[0]}/` : f)))].slice(0, 30).join(" ");
    const commits30d = Number((await run("git", ["-C", dir, "rev-list", "--count", "--since=30.days", head])).stdout.trim()) || 0;
    const lockfiles = files.filter((f) => LOCKFILES.test(f) && !/node_modules|vendor|test|fixture|example/i.test(f)).slice(0, 12);
    return { head, files: files.length, langs, top, commits30d, lockfiles };
  }

  /**
   * Known advisories in the dependencies (osv-scanner), read from the
   * lockfiles at this commit. Lockfiles come out of git as data, never from
   * a checkout anyone ran code in.
   */
  async #advisories(dir: string, head: string, lockfiles: string[]): Promise<Repo["advisories"]> {
    if (!lockfiles.length) return { head, total: 0, top: [] };
    const tmp = await mkdtemp(join(tmpdir(), "cn-osv-"));
    try {
      const args: string[] = [];
      for (const [i, f] of lockfiles.entries()) {
        const sub = join(tmp, String(i));
        await mkdir(sub);
        const out = join(sub, f.split("/").pop() as string);
        const blob = await run("git", ["-C", dir, "cat-file", "blob", `${head}:${f}`], { check: false, maxBytes: 64 * 1024 * 1024 });
        if (blob.code !== 0) continue;
        await writeFile(out, blob.stdout);
        args.push("-L", out);
      }
      if (!args.length) return { head, total: 0, top: [] };
      const res = await run("osv-scanner", ["scan", "source", "--format", "json", ...args], { check: false, timeoutMs: 5 * 60_000, maxBytes: 64 * 1024 * 1024 });
      if (res.code !== 0 && res.code !== 1) throw new Error(res.stderr.trim().slice(-300));
      const json = JSON.parse(res.stdout || "{}");
      const all: Advisory[] = [];
      for (const r of json.results ?? []) {
        for (const p of r.packages ?? []) {
          const sev = new Map<string, string>();
          for (const g of p.groups ?? []) for (const id of g.ids ?? []) sev.set(id, g.max_severity ?? "");
          for (const v of p.vulnerabilities ?? []) {
            all.push({ id: v.id, pkg: `${p.package?.name}@${p.package?.version}`, severity: sev.get(v.id) || "?", summary: (v.summary ?? "").slice(0, 140) });
          }
        }
      }
      const score = (a: Advisory) => Number.parseFloat(a.severity) || 0;
      all.sort((a, b) => score(b) - score(a));
      return { head, total: all.length, top: all.slice(0, 8) };
    } catch (err) {
      log.warn(`osv-scanner on ${dir}: ${(err as Error).message}`);
      return { head, total: -1, top: [] };
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // ── Read-only views for the manager (git objects only, never a checkout) ──

  async tree(repo: Repo, path = "", depth = 2): Promise<string> {
    const files = (await run("git", ["-C", this.dir(repo), "ls-tree", "-r", "--name-only", "refs/crowsnest/head", "--", path || "."], { maxBytes: 32 * 1024 * 1024 })).stdout.split("\n").filter(Boolean);
    const base = path ? path.replace(/\/$/, "").split("/").length : 0;
    const seen = new Map<string, number>();
    for (const f of files) {
      const parts = f.split("/");
      const key = parts.slice(0, base + depth).join("/") + (parts.length > base + depth ? "/" : "");
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    return [...seen].map(([k, n]) => (k.endsWith("/") ? `${k} (${n} files)` : k)).slice(0, 400).join("\n");
  }

  async read(repo: Repo, path: string, from = 1, to = 400): Promise<string> {
    const res = await run("git", ["-C", this.dir(repo), "show", `refs/crowsnest/head:${path}`], { check: false, maxBytes: 4 * 1024 * 1024 });
    if (res.code !== 0) return `(no such file: ${path})`;
    const lines = res.stdout.split("\n");
    return lines.slice(from - 1, to).map((l, i) => `${from + i}: ${l}`).join("\n") + (lines.length > to ? `\n… (${lines.length} lines)` : "");
  }

  async grep(repo: Repo, pattern: string, path?: string): Promise<string> {
    const res = await run("git", ["-C", this.dir(repo), "grep", "-n", "-I", "-E", "--max-count=5", "-e", pattern, "refs/crowsnest/head", "--", ...(path ? [path] : [])], { check: false, maxBytes: 1024 * 1024 });
    const lines = res.stdout.split("\n").filter(Boolean).map((l) => l.replace(/^refs\/crowsnest\/head:/, ""));
    return lines.slice(0, 150).join("\n") + (lines.length > 150 ? `\n… ${lines.length - 150} more` : "") || "(no matches)";
  }

  async log(repo: Repo, opts: { since?: string; path?: string; limit?: number }): Promise<string> {
    const range = opts.since ? `${opts.since}..refs/crowsnest/head` : "refs/crowsnest/head";
    const res = await run("git", ["-C", this.dir(repo), "log", "--format=%h %as %s", "--stat=120,100", "--stat-count=12", `-n${opts.limit ?? 30}`, range, ...(opts.path ? ["--", opts.path] : [])], { check: false, maxBytes: 1024 * 1024 });
    return res.stdout.trim().slice(0, 30_000) || "(no commits)";
  }

  /** Commits and files changed on the default branch since a commit. */
  async changedSince(repo: Repo, since: string): Promise<{ commits: number; files: string[] } | undefined> {
    const dir = this.dir(repo);
    const n = await run("git", ["-C", dir, "rev-list", "--count", `${since}..refs/crowsnest/head`], { check: false });
    if (n.code !== 0) return undefined;
    const f = await run("git", ["-C", dir, "diff", "--name-only", since, "refs/crowsnest/head"], { check: false, maxBytes: 4 * 1024 * 1024 });
    return { commits: Number(n.stdout.trim()), files: f.stdout.split("\n").filter(Boolean) };
  }
}
