// Crowsnest: boot and wiring.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { AuthProxy } from "./authproxy.ts";
import { config } from "./config.ts";
import { Dm } from "./dm.ts";
import { assertIdentity, loadKey } from "./identity.ts";
import { log } from "./log.ts";
import { Operators } from "./operator.ts";
import { RepoStore } from "./repos.ts";
import { ReviewWatcher } from "./review.ts";
import { Runner } from "./runner.ts";
import { assertSandbox } from "./sandbox.ts";
import { ControlStore, HuntStore } from "./state.ts";

mkdirSync(config.stateDir, { recursive: true });
// The CLI refuses to change hunts while this runs: we hold them in memory.
writeFileSync(`${config.stateDir}/service.pid`, String(process.pid));
// No agent runs (and no hunt resumes) unless the sandbox holds.
await assertSandbox();
const signer = await loadKey();
log.info(`I am ${signer.npub}`);

// Read on every request, so the token can be rotated without a restart.
const proxy = new AuthProxy(() => readFileSync(config.claudeTokenFile, "utf8").trim());
await proxy.listen();

const hunts = new HuntStore();
hunts.load();
const control = new ControlStore();
control.load();
const repos = new RepoStore();
repos.load();
const dm = new Dm(signer);
const runner = new Runner({ hunts, repos, proxy, signer, dm, control });
const operators = new Operators({ dm, hunts, repos, runner, control, proxy });
const review = new ReviewWatcher({ hunts, repos, self: signer.pubkey, onReview: (h, thread, fresh) => operators.review(h, thread, fresh) });

await assertIdentity(signer).catch((err) => log.warn(`identity: ${err.message}`));
dm.start();
review.start();

if (!control.state.introduced) {
  try {
    await dm.send(
      [
        "👋 Crowsnest here, up and running. I'll hunt for vulnerabilities across Team Soapbox's repositories on ngit, one hunt at a time, and open PRs for what I can prove and fix.",
        "Anything that could steal keys or money I'll hold here first, for you to decide: open the PR, send you the patch, or drop it.",
        "You can also tell me what to focus on or avoid, ask what I'm doing or have spent, or pause me.",
      ].join("\n\n"),
    );
    control.state.introduced = true;
    await control.save();
  } catch (err) {
    log.warn(`introduction: ${(err as Error).message}`);
  }
}

/** Find new repositories, fetch every one, and work out what changed. */
let refreshing = false;
async function refreshAll(): Promise<void> {
  if (refreshing) return;
  refreshing = true;
  try {
    await repos.discover().catch((err) => log.warn(`discover: ${err.message}`));
    let moved = 0;
    for (const repo of repos.repos) if (await repos.refresh(repo)) moved++;
    log.info(`refreshed ${repos.repos.length} repositories; ${moved} moved`);
  } finally {
    refreshing = false;
  }
}

await refreshAll();
runner.kick();
setInterval(() => void refreshAll().then(() => runner.kick()), config.refreshMin * 60_000);
// Budgets reset at midnight and backoffs expire: look for work regularly.
setInterval(() => runner.kick(), 5 * 60_000);
setInterval(() => void runner.sweep().catch((err) => log.warn(`sweep: ${err.message}`)), 6 * 3600_000);

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    log.info("stopping");
    dm.stop();
    void hunts.save().finally(() => process.exit(0));
  });
}
