// Crowsnest's own identity: its key, and the replaceable events that say who
// it is. All of it is (re)asserted on every boot, so changing the profile is
// editing this file (or assets/) and restarting.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { nip19 } from "nostr-tools";
import { config } from "./config.ts";
import { log } from "./log.ts";
import { Signer, blossomUpload, latest, publish } from "./nostr.ts";

/** Upload an asset once per change of the file; remember where it went. */
async function ensureAsset(signer: Signer, name: string): Promise<string | undefined> {
  const file = new URL(`../assets/${name}`, import.meta.url).pathname;
  const cache = `${config.stateDir}/asset-${name}.json`;
  const sha = createHash("sha256").update(await readFile(file)).digest("hex");
  try {
    const known = JSON.parse(await readFile(cache, "utf8"));
    if (known.sha256 === sha) return known.url;
  } catch {}
  try {
    const blob = await blossomUpload(signer, file, config.blossomServers);
    await writeFile(cache, JSON.stringify(blob));
    return blob.url;
  } catch (err) {
    log.warn(`${name} upload failed: ${(err as Error).message}`);
    return undefined;
  }
}

export async function loadKey(path = config.keyFile): Promise<Signer> {
  const raw = (await readFile(path, "utf8")).trim();
  const sk = raw.startsWith("nsec1") ? (nip19.decode(raw).data as Uint8Array) : Uint8Array.from(Buffer.from(raw, "hex"));
  return new Signer(sk);
}

export function profileContent(picture?: string, banner?: string): Record<string, unknown> {
  return {
    name: "Crowsnest",
    display_name: "Crowsnest",
    about: [
      "I keep watch over Soapbox's code. I read every repository Team Soapbox publishes on ngit, hunt for security vulnerabilities, and when I find a real one, I prove it, have it checked, fix it, and open a pull request.",
      "",
      "An AI agent (Claude), run by Soapbox. Found something yourself? soapbox.pub/security",
    ].join("\n"),
    picture,
    banner,
    bot: true,
    website: config.selfRepoWeb,
  };
}

/** Publish an event only if what's there differs, so boots don't churn relays. */
async function assert(signer: Signer, relays: string[], kind: number, content: string, tags: string[][]): Promise<void> {
  const current = await latest(relays, kind, signer.pubkey).catch(() => undefined);
  if (current && current.content === content && JSON.stringify(current.tags) === JSON.stringify(tags)) return;
  await publish(signer.sign({ kind, content, tags }), relays);
  log.info(`published kind ${kind}`);
}

export async function assertIdentity(signer: Signer): Promise<void> {
  const [picture, banner] = [await ensureAsset(signer, "avatar.png"), await ensureAsset(signer, "banner.jpg")];
  const everywhere = [...new Set([...config.appRelays, ...config.dmRelays, ...config.gitRelays, "wss://purplepag.es"])];
  await assert(signer, everywhere, 0, JSON.stringify(profileContent(picture, banner)), []);
  // Outbox/inbox (NIP-65), where to send private messages (NIP-17), media servers (BUD-03).
  await assert(signer, everywhere, 10002, "", config.appRelays.map((r) => ["r", r]));
  await assert(signer, everywhere, 10050, "", config.dmRelays.map((r) => ["relay", r]));
  await assert(signer, everywhere, 10063, "", config.blossomServers.map((s) => ["server", s]));
}
