// Maintenance commands, run on the server as the service user:
//
//   sudo -u crowsnest -H bash -c 'set -a; . /etc/crowsnest/env; cd /opt/crowsnest/app && node src/cli.ts <command>'
//
//   hunts             list hunts
//   show <id>         one hunt in full
//   cost              spend per day for the last week, by role, and the priciest hunts
//   digest            what the manager reads before choosing a hunt
//   dossier <repo>    what Crowsnest knows about a repository
//   repos             the repositories, with when each was fetched
import { config } from "./config.ts";
import { readCosts } from "./costs.ts";
import { digest } from "./manager.ts";
import { RepoStore } from "./repos.ts";
import { ControlStore, HuntStore, readDossier } from "./state.ts";

const [cmd, arg] = process.argv.slice(2);
const hunts = new HuntStore();
hunts.load();
const repos = new RepoStore();
repos.load();
const control = new ControlStore();
control.load();

switch (cmd) {
  case "hunts":
    for (const h of hunts.recent(60)) {
      const f = h.report?.findings[0];
      console.log(`#${h.id} ${new Date(h.createdAt).toISOString().slice(0, 10)} ${h.status.padEnd(9)} ${h.repo.padEnd(18)} ${h.brief.bugClass.slice(0, 60)}${f && h.status !== "nothing" ? ` → ${f.title}` : ""}${h.prUrl ? `  ${h.prUrl}` : ""}  $${h.costUsd.toFixed(2)}`);
    }
    break;
  case "show": {
    const h = arg && hunts.get(arg);
    if (!h) {
      console.error("no such hunt");
      process.exit(1);
    }
    console.log(JSON.stringify(h, null, 2));
    break;
  }
  case "cost": {
    const entries = await readCosts();
    const dayOf = (ts: number) => new Date(ts).toLocaleDateString("en-CA");
    const kinds = ["manager", "hunter", "skeptic", "fixer", "chat", "review"] as const;
    console.log(`API-equivalent spend (on a subscription: share of the plan's limits, not a bill). Budget: $${config.dailyBudgetUsd}/day\n`);
    console.log(`day         ${kinds.map((k) => k.padStart(9)).join("")}     total`);
    for (let i = 6; i >= 0; i--) {
      const day = dayOf(Date.now() - i * 86_400_000);
      const on = entries.filter((e) => dayOf(e.ts) === day);
      const sum = (k?: string) => on.filter((e) => !k || e.kind === k).reduce((a, e) => a + e.usd, 0);
      console.log(`${day}  ${kinds.map((k) => `$${sum(k).toFixed(2)}`.padStart(9)).join("")}  ${`$${sum().toFixed(2)}`.padStart(8)}`);
    }
    const month = entries.filter((e) => e.ts > Date.now() - 30 * 86_400_000).reduce((a, e) => a + e.usd, 0);
    console.log(`\nlast 30 days: $${month.toFixed(2)}\n\npriciest hunts:`);
    for (const h of [...hunts.hunts].sort((a, b) => b.costUsd - a.costUsd).slice(0, 10)) console.log(`  $${h.costUsd.toFixed(2).padStart(7)}  #${h.id} ${h.status.padEnd(9)} ${h.repo}: ${h.brief.bugClass}`);
    break;
  }
  case "digest":
    console.log(await digest(repos, hunts, control));
    process.exit(0);
    break;
  case "dossier":
    console.log((arg && (await readDossier(arg))) || "(empty)");
    break;
  case "repos":
    for (const r of repos.repos) console.log(`${r.d.padEnd(24)} ${(r.head ?? "").slice(0, 10).padEnd(11)} ${r.fetchedAt ? new Date(r.fetchedAt).toISOString().slice(0, 16) : "never".padEnd(16)} ${r.facts?.langs ?? ""}${r.error ? `  ERROR ${r.error.slice(0, 80)}` : ""}`);
    break;
  default:
    console.log("commands: hunts | show <id> | cost | digest | dossier <repo> | repos");
}
