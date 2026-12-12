import { adapterFor } from "../providers/registry.js";
import type { ErrorClass } from "../shared/classify.js";
import { nameWithCarrier } from "../shared/tokens.js";
import {
  type AccountDecl,
  type Capabilities,
  type ErrorCode,
  type FirewallDecl,
  type FleetConfig,
  FleetError,
  type KeySetDecl,
  type RegionCandidate,
  type RegionDecl,
} from "../shared/types.js";
import type { QueryCtx } from "./_generated/server.js";
import { accountOf } from "./config.js";
import { keyName } from "./materialise.js";
import { candidateFit, lacking, type Pins } from "./pinning.js";

/**
 * Regions: the app's ordered candidates (an account, a location, a server
 * type), and which one a create tries next. Pins (Task 10) filter the
 * candidates first; then a candidate that can't take this create is
 * skipped, with no row written for it; an attempt that fails on `capacity`
 * or `quota` moves to the next (`failsOver`). The rows and the chain
 * between them live in `resources.ts`.
 */

/** A server's image: a provider image id or a registered image's row id, or a base reference. */
export type ImageArg = string | { base: string };

/** What a create asks of a candidate, beyond a server. */
export type Ask = {
  /** The create's own image; absent, each candidate's `image` (a base reference). */
  image?: ImageArg;
  reservedIp: boolean;
  firewalls: FirewallDecl[];
  keySets: KeySetDecl[];
};

/** The candidate an attempt goes to, and the image it takes there. */
export type Choice = {
  index: number;
  candidate: RegionCandidate;
  account: AccountDecl;
  image: ImageArg;
};

/** A candidate passed over, and why: the error a create would throw for it alone. */
export type Skip = {
  index: number;
  code: ErrorCode;
  reason: string;
  capability?: string;
};

/** A declared region by name; `VALIDATION` for an undeclared one. */
export function regionNamed(config: FleetConfig, name: string): RegionDecl {
  const region = config.regions?.find((r) => r.name === name);
  if (!region)
    throw new FleetError("VALIDATION", `no region "${name}" is declared`);
  if (region.candidates.length === 0) {
    throw new FleetError(
      "VALIDATION",
      `region "${name}" declares no candidates`,
    );
  }
  return region;
}

/**
 * Whether a create the provider refused with `cls` moves to the region's
 * next candidate: only `capacity` or `quota`, and only where the adapter's
 * matcher for that class is proven (`capabilities.failover`). Provider
 * refusals only: an attempt whose account has no credentials made no call
 * and fails over regardless (`create` in `calls.ts`).
 */
export function failsOver(caps: Capabilities, cls: ErrorClass): boolean {
  return (cls === "capacity" || cls === "quota") && caps.failover[cls];
}

/** A candidate as messages name it: its place (from 1) and where it is. */
export function candidateName(c: RegionCandidate, index: number): string {
  return `candidate ${index + 1} (${c.account}/${c.location}/${c.serverType})`;
}

/**
 * Where names carry the fleet id, each name must leave room for it: the
 * server's, and its declared firewalls' and keys' provider names.
 * `VALIDATION` otherwise.
 */
export function checkNames(
  caps: Capabilities,
  fleetId: string,
  token: string,
  a: { name: string; firewalls: FirewallDecl[]; keySets: KeySetDecl[] },
): void {
  if (caps.carriers.server === "name") {
    nameWithCarrier(a.name, fleetId, token);
  }
  if (caps.carriers.firewall === "name") {
    for (const f of a.firewalls) nameWithCarrier(f.name, fleetId, token);
  }
  if (caps.sshKeys === "object" && caps.carriers.sshKey === "name") {
    for (const k of a.keySets) {
      nameWithCarrier(keyName(k.name, "0".repeat(8)), fleetId, token);
    }
  }
}

/**
 * Whether a candidate's location is known to take no boot script, for a
 * config that renders one. Only a provider whose boot scripts depend on
 * the location (`bootScript.gate: "locationCapability"`) is asked, through
 * the synced catalog. A location the catalog has no row for yet is unknown,
 * not refused: the candidate is tried, and the provider validates.
 */
async function takesNoBootScript(
  ctx: Pick<QueryCtx, "db">,
  config: FleetConfig,
  caps: Capabilities,
  account: string,
  location: string,
): Promise<boolean> {
  if (config.bootScript === undefined) return false;
  if (caps.bootScript.gate !== "locationCapability") return false;
  const known = await ctx.db
    .query("catalogLocations")
    .withIndex("by_account_code", (q) =>
      q.eq("account", account).eq("code", location),
    )
    .first();
  return known !== null && !known.bootScript;
}

/**
 * A direct create's location, checked against the account's synced
 * catalog where the catalog is authoritative for it: the account declares
 * no `catalog.locations` filter, and its catalog has synced. Then a
 * location the catalog doesn't hold is `VALIDATION`, before any write.
 * A filtered account's catalog limits what the catalog holds, not what
 * can be created, so a location outside the filter (or any location before
 * a first sync) is the provider's to validate, as before.
 */
export async function assertCatalogLocation(
  ctx: Pick<QueryCtx, "db">,
  account: Pick<AccountDecl, "id" | "catalog">,
  location: string,
): Promise<void> {
  if (account.catalog?.locations !== undefined) return;
  const synced = await ctx.db
    .query("catalogLocations")
    .withIndex("by_account_code", (q) => q.eq("account", account.id))
    .first();
  if (synced === null) return;
  const known = await ctx.db
    .query("catalogLocations")
    .withIndex("by_account_code", (q) =>
      q.eq("account", account.id).eq("code", location),
    )
    .first();
  if (known === null) {
    throw new FleetError(
      "VALIDATION",
      `${JSON.stringify(location.slice(0, 64))} is not a location in account ${account.id}'s catalog (syncCatalog brings a new one in)`,
    );
  }
}

/**
 * The candidates from `from` on that can take this create, in order, with
 * the ones passed over. A candidate the pins rule out is filtered
 * (`pinned` counts them); one that can't take the create is skipped: a
 * pinned image not available there yet, a capability its provider lacks
 * (outbound firewall rules, or `outbound: []` where it can't deny all
 * outbound), a location that takes no boot script, or, checked last, an
 * account the last catalog sync found with no credentials
 * (`NOT_CONFIGURED`).
 * A candidate left by the pins with no image to use (the create names
 * none, nor does it) is a config error, not a skip: `VALIDATION`.
 */
export async function candidates(
  ctx: Pick<QueryCtx, "db">,
  config: FleetConfig,
  region: RegionDecl,
  from: number,
  ask: Ask,
  pins: Pins,
): Promise<{ usable: Choice[]; skipped: Skip[]; pinned: number }> {
  const usable: Choice[] = [];
  const skipped: Skip[] = [];
  let pinned = 0;
  for (let index = from; index < region.candidates.length; index++) {
    const candidate = region.candidates[index] as RegionCandidate;
    const at = candidateName(candidate, index);
    const account = accountOf(config, candidate.account);
    const fit = candidateFit(pins, {
      account: account.id,
      location: candidate.location,
    });
    if (fit === "pinned") {
      pinned++;
      continue;
    }
    const image =
      ask.image ??
      (candidate.image === undefined ? undefined : { base: candidate.image });
    if (image === undefined) {
      throw new FleetError(
        "VALIDATION",
        `region ${region.name}: ${at} names no image, and neither does the create`,
      );
    }
    if (fit === "unusable") {
      skipped.push({
        index,
        code: "PINNED",
        reason: `${at}: the pinned image is not available there yet`,
      });
      continue;
    }
    const caps = adapterFor(account.provider).capabilities;
    const missing = lacking(caps, {
      firewalls: ask.firewalls,
      keySets: ask.keySets,
      reservedIp: ask.reservedIp,
      baseImage: typeof image !== "string",
    });
    if (missing !== null) {
      skipped.push({
        index,
        code: "CAPABILITY",
        reason: `${at}: its provider ${missing.reason}`,
        capability: missing.capability,
      });
      continue;
    }
    if (
      await takesNoBootScript(ctx, config, caps, account.id, candidate.location)
    ) {
      skipped.push({
        index,
        code: "VALIDATION",
        reason: `${at}: the location takes no boot script`,
      });
      continue;
    }
    // Last: a candidate that can never take the create says so, whatever
    // its credentials.
    const status = await ctx.db
      .query("catalogSyncs")
      .withIndex("by_account", (q) => q.eq("account", account.id))
      .first();
    if (status?.configured === false) {
      skipped.push({
        index,
        code: "NOT_CONFIGURED",
        reason: `${at}: its account has no credentials (as of the last catalog sync)`,
      });
      continue;
    }
    usable.push({ index, candidate, account, image });
  }
  return { usable, skipped, pinned };
}

/**
 * A provider image id names an image at one provider: a region create
 * naming one is refused (`VALIDATION`) when the candidates its pins leave
 * span providers. A registered image's row id pins the create to its own
 * account; a base reference is resolved at each candidate.
 */
export function checkImage(
  config: FleetConfig,
  region: RegionDecl,
  image: ImageArg | undefined,
  pins: Pins,
): void {
  if (typeof image !== "string" || pins.imageRow !== undefined) return;
  const providers = new Set<string>();
  for (const c of region.candidates) {
    const account = accountOf(config, c.account);
    if (
      candidateFit(pins, { account: account.id, location: c.location }) !==
      "pinned"
    ) {
      providers.add(account.provider);
    }
  }
  if (providers.size > 1) {
    throw new FleetError(
      "VALIDATION",
      `region ${region.name} spans providers, so a provider image id ("${image}") can't serve its candidates: name a base reference ({ base }), or give each candidate its own image`,
    );
  }
}

/**
 * Why a region create has no candidate to start with: `PINNED` when the
 * pins rule out every one; else the first skipped candidate's error, its
 * message naming every candidate passed over.
 */
export function noCandidate(
  region: RegionDecl,
  skipped: Skip[],
  pinned: number,
  pins: Pins,
): FleetError {
  const first = skipped[0];
  if (first === undefined) {
    const what = pins.pins.map((p) => `the ${p.what}`).join(" and ");
    return new FleetError(
      "PINNED",
      `region ${region.name}: ${what} rule${pins.pins.length === 1 ? "s" : ""} out every candidate`,
    );
  }
  const reasons = skipped.map((s) => s.reason);
  if (pinned > 0) reasons.push(`${pinned} ruled out by the pins`);
  return new FleetError(
    first.code,
    `region ${region.name}: no candidate can take this create (${reasons.join("; ")})`,
    first.capability,
  );
}
