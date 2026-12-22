// Every knob in one place. Production values are the defaults; /etc/crowsnest/env
// overrides any of them.
const env = (k: string, d: string): string => process.env[k]?.trim() || d;
const list = (k: string, d: string[]): string[] =>
  process.env[k]?.split(",").map((s) => s.trim()).filter(Boolean) ?? d;
const int = (k: string, d: number): number => Number.parseInt(process.env[k] ?? "", 10) || d;
const num = (k: string, d: number): number => Number.parseFloat(process.env[k] ?? "") || d;

export const config = {
  stateDir: env("CROWSNEST_STATE_DIR", "/var/lib/crowsnest/state"),
  keyFile: env("CROWSNEST_KEY_FILE", "/var/lib/crowsnest/secrets/nsec"),
  claudeTokenFile: env("CROWSNEST_CLAUDE_TOKEN_FILE", "/var/lib/crowsnest/secrets/claude-token"),
  /**
   * Context the operators keep off the public repository: what's deployed
   * where, and bugs already reported to them privately that are being fixed
   * (so Crowsnest neither redoes them nor publishes them first). Optional.
   */
  privateContextFile: env("CROWSNEST_PRIVATE_CONTEXT", "/etc/crowsnest/private.md"),
  /** Home for the manager's and chat's Claude Code sessions (no secrets in it). */
  agentHome: env("CROWSNEST_AGENT_HOME", "/var/lib/crowsnest/agent"),

  // ── What Crowsnest audits ──
  /** Every repository these keys announce (NIP-34 kind 30617). Team Soapbox by default. */
  owners: list("CROWSNEST_OWNERS", ["npub10qdp2fc9ta6vraczxrcs8prqnv69fru2k6s2dj48gqjcylulmtjsg9arpj"]),
  /** Announced repositories to leave alone, by d tag. */
  skipRepos: list("CROWSNEST_SKIP_REPOS", []),
  reposDir: env("CROWSNEST_REPOS_DIR", "/var/lib/crowsnest/repos"),
  publishDir: env("CROWSNEST_PUBLISH_DIR", "/var/lib/crowsnest/publish"),
  workDir: env("CROWSNEST_WORK_DIR", "/srv/crowsnest/work"),
  /** How the worker's commands are run. Empty means "as ourselves" (local dev only). */
  asWorker: list("CROWSNEST_AS_WORKER", ["sudo", "-n", "-u", "crowsnest-worker", "/opt/crowsnest/libexec/as-worker"]),
  /** Open PRs for real. Off means: do everything else and log the PR it would have sent. */
  openPrs: env("CROWSNEST_OPEN_PRS", "1") === "1",

  // ── The people Crowsnest answers to (NIP-17 group chat) ──
  /** Alex and chad. Only they can talk to Crowsnest; it ignores everyone else. */
  operators: list("CROWSNEST_OPERATORS", [
    "npub1q3sle0kvfsehgsuexttt3ugjd8xdklxfwwkh559wxckmzddywnws6cd26p",
    "npub1scvyzz02ayma34hesz62pdrd5nhsmxp74hjq8msmfs9khh3r3drsnw68d8",
  ]),

  // ── Models ──
  managerModel: env("CROWSNEST_MANAGER_MODEL", "claude-opus-5-5"),
  hunterModel: env("CROWSNEST_HUNTER_MODEL", "claude-opus-5-5"),
  /** The group chat and review triage: cheap, and it only routes. */
  chatModel: env("CROWSNEST_CHAT_MODEL", "claude-haiku-5-5"),
  hunterModelName: env("CROWSNEST_HUNTER_MODEL_NAME", "Claude Opus 5.5"),

  // ── The budget (API-equivalent USD; on a subscription, a share of its limits) ──
  dailyBudgetUsd: num("CROWSNEST_DAILY_BUDGET_USD", 30),
  maxHuntsPerDay: int("CROWSNEST_MAX_HUNTS_PER_DAY", 4),
  /** After the usage limit or a rate limit, wait this long before trying again. */
  backoffMin: int("CROWSNEST_BACKOFF_MIN", 60),
  hunterTimeoutMin: int("CROWSNEST_HUNTER_TIMEOUT_MIN", 90),
  hunterMaxTurns: int("CROWSNEST_HUNTER_MAX_TURNS", 300),
  skepticMaxTurns: int("CROWSNEST_SKEPTIC_MAX_TURNS", 150),
  managerMaxTurns: int("CROWSNEST_MANAGER_MAX_TURNS", 24),
  /** CPU for a hunt's builds and tests. */
  testWorkers: int("CROWSNEST_TEST_WORKERS", 8),
  /** How often the repositories are fetched. */
  refreshMin: int("CROWSNEST_REFRESH_MIN", 60),

  // ── Nostr ──
  appRelays: list("CROWSNEST_APP_RELAYS", ["wss://relay.ditto.pub", "wss://relay.primal.net", "wss://relay.damus.io"]),
  /** Where people send Crowsnest NIP-17 messages (its kind 10050). */
  dmRelays: list("CROWSNEST_DM_RELAYS", ["wss://relay.ditto.pub", "wss://relay.damus.io", "wss://nos.lol"]),
  /** Where repository announcements, PRs and their comments are. */
  gitRelays: list("CROWSNEST_GIT_RELAYS", ["wss://relay.ngit.dev", "wss://git.shakespeare.diy"]),
  blossomServers: list("CROWSNEST_BLOSSOM", ["https://blossom.ditto.pub", "https://blossom.primal.net", "https://nostr.download"]),
  /** Where PR links point. */
  gitWeb: env("CROWSNEST_GIT_WEB", "https://gitworkshop.dev"),
  /** This project's own repository, for the profile. */
  selfRepoWeb: env("CROWSNEST_SELF_WEB", "https://gitworkshop.dev/soapbox.pub/relay.ngit.dev/crowsnest"),
};
