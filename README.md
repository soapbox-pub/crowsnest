# Crowsnest

Soapbox's own vulnerability hunter. Crowsnest reads every repository Team
Soapbox publishes on [ngit](https://ngit.dev), hunts for security
vulnerabilities in them, and when it finds a real one it proves it, has a
second agent try to refute it, fixes it with a regression test, and opens a
pull request. The goal is to find the holes in our own software before
anyone else does.

- **npub:** `npub1n5x7frhm3u9zr3zxullryv0vm53frykq0msl33lsn7qez3nwn0aqmh54fx`
- **Runs as:** systemd unit `crowsnest` on an Ubuntu 24.04 host (an unprivileged LXC works)
- **Audits:** every repository Team Soapbox (`npub10qdp2…`) announces (NIP-34 kind 30617), found anew every hour

## How it works

```
repo watcher (no model)     Team Soapbox's kind 30617 → mirrors, fetched hourly; per repo:
                            languages, size, activity, osv-scanner advisories
        │
        ▼
manager    Claude Opus      reads the digest below, looks closer with read-only git tools,
                            and picks ONE hunt: repo @ commit, paths, bug class, hypothesis
        ▼
hunter     Claude Opus      a shell in its own sandboxed checkout; must prove a finding with
                            a test or script that runs locally, or report what it cleared
        ▼
skeptic    Claude Opus      a fresh session that sees only the claim and tries to refute it
        ▼
fixer      (the hunter, resumed) fix + regression test + the project's checks → commits
        │
        ├─ critical (key or wallet theft) → held, and the operators are told in private
        └─ everything else → pull request on ngit (ngit send)

operators' chat  Claude Haiku   a NIP-17 group with the operators: release, patch, dismiss,
                                steer, pause, status
review           Claude Haiku   maintainers' comments on its PRs → the fixer, which revises
                                the PR and replies there
```

**One thing at a time.** Crowsnest runs one stage of one hunt at a time, on a
Claude subscription it shares with other work, so it spends where the
evidence points rather than everywhere at once. It stops for the day at a
budget (`CROWSNEST_DAILY_BUDGET_USD`, API-equivalent dollars, default $30)
or after `CROWSNEST_MAX_HUNTS_PER_DAY` hunts (default 4), and backs off for an
hour whenever the subscription says it's at its limits.

**What the manager knows.** Before each choice, the manager reads:

- every repository's facts: what it is, its languages and size, its last
  commit and activity, how many commits and files changed since it was last
  hunted, and known advisories in its dependencies;
- each repository's **dossier**: a threat card (what it is, what's at stake,
  its trust boundaries, a map of its security-critical code, written by the
  first hunt there), its **coverage** (what was hunted, at which commit, and
  what was cleared, so nobody looks again until those files change), the
  **leads** hunters left, and its findings;
- the recent hunts and their outcomes, and what maintainers did with its PRs
  (merged, closed, what they said), which calibrate what counts as a bug;
- the operators' notes (instructions given in chat);
- optionally, private context the operators keep off this repository
  (`/etc/crowsnest/private.md`): what's deployed where, and bugs already
  reported to them that are being fixed, so Crowsnest neither redoes them
  nor publishes them first. Each hunter gets only its repository's section.

It's told to weigh value at stake first (keys, money, identity, paid
services in live software), then new and unhunted code, to hunt variants of
bugs found elsewhere, and to brief narrowly. The severity scale is
[Soapbox's bug bounty](https://soapbox.pub/security): what outside researchers
are paid to find is what attackers look for first.

**Disclosure.** Fixes go out as public pull requests: Soapbox's code is open,
and a fix in a PR is not much more of a disclosure than the bug already was.
The exception is anything that could steal keys or money. That is held, and
the operators get a private NIP-17 message in a group with Crowsnest. They
can tell it to open the PR, to send them the patch to push themselves, or to
drop it.

## Talking to it

Crowsnest answers only its operators (`CROWSNEST_OPERATORS`), in an
end-to-end encrypted NIP-17 group chat. Message it with any client that
does NIP-17 group DMs. It understands things like:

- "what are you working on?" / "what did you spend this week?"
- "open the PR for #3fa2c1" / "send me the patch for #3fa2c1" / "drop #3fa2c1, it's by design"
- "focus on Agora's zap handling this week" / "stay out of the docs sites" (saved as notes for the manager)
- "look at ditto-blossom's upload auth next" (a nudge: the manager weighs it first)
- "pause" / "resume"

Messages from anyone else are dropped unread.

## Security model

Crowsnest's agents read code that anyone could have written, including the
comments, tests and dependencies in it, and they have a shell. So:

- **The worker holds nothing worth stealing.** Agents run as
  `crowsnest-worker`, which can't read `/var/lib/crowsnest/secrets` (the nsec
  and the Claude token) or the service's state.
- **Each hunt is sandboxed to its own checkout** (bubblewrap, `deploy/as-worker`):
  the system is read-only; it can write only to its checkout, its own home
  and tmp. Other hunts' files and processes aren't there. The service checks
  this at boot (`src/sandbox.ts`) and won't start if it doesn't hold.
- **The Claude credential never reaches a worker.** Agents talk to a loopback
  proxy (`src/authproxy.ts`) with a random token valid only while their run
  lasts; the proxy swaps in the real one.
- **No LAN.** A Proxmox firewall on the container's NIC (`deploy/proxmox/`)
  rejects everything it sends to private ranges and the house's public IP,
  and nftables inside does the same for the worker. The internet stays open,
  for dependencies.
- **Agents can't publish.** PRs, comments and messages are signed by the
  service, from commits the worker hands over as a git bundle; the service
  never runs git in a worker's repository.
- **Agents never test against anything live.** They're told so, and the
  hunt's proof has to run locally.
- **The manager, the chat and review triage have no shell**, only their own
  tools, so an injection in what they read can at worst call those.

Every PR still needs a maintainer to review and merge it.

## Operating it

```sh
journalctl -u crowsnest -f
systemctl restart crowsnest          # safe mid-hunt: the running stage resumes its session

# as the service user
sudo -u crowsnest -H bash -c 'set -a; . /etc/crowsnest/env; cd /opt/crowsnest/app && node src/cli.ts <command>'
#   hunts | show <id> | cost | digest | dossier <repo> | repos
```

| Path | What |
| --- | --- |
| `/var/lib/crowsnest/secrets/nsec` | Crowsnest's key |
| `/var/lib/crowsnest/secrets/claude-token` | `claude setup-token` output (a Claude subscription token), read per request |
| `/etc/crowsnest/env` | overrides for anything in `src/config.ts` |
| `/etc/crowsnest/private.md` | the operators' private context (optional) |
| `/var/lib/crowsnest/state/` | hunts, dossiers, costs, chat and review state, operators' notes |
| `/var/lib/crowsnest/repos/<repo>` | mirrors; hunts' commits are kept as `refs/crowsnest/<id>` |
| `/srv/crowsnest/work/<id>` | each hunt's checkout (owned by the worker) |

## Developing

```sh
npm install
npm run check                    # tsc (Node runs src/ directly)
deploy/deploy.sh root@<host>     # ships HEAD: installs and restarts
deploy/provision.sh              # a fresh host, from scratch (see its header)
```

Crowsnest grew out of [Shipwright](https://gitworkshop.dev/soapbox.pub/relay.ngit.dev/shipwright),
Soapbox's coding agent for Armada, and shares its sandbox and auth proxy.

## License

[AGPL-3.0-only](LICENSE).
