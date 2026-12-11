import { base64url, sha256Hex } from "./hash.js";
import { FleetError } from "./types.js";

/**
 * Fleet ids and row tokens, and the carrier that puts both on a provider
 * resource. A fleet id has no hyphen, so the carrier parses one way only.
 */

const FLEET_ID = /^[a-z0-9]{1,16}$/;
const ROW_TOKEN = /^[a-z0-9]{16}$/;
const APP_NAME = /^[a-z0-9](?:[a-z0-9-]{0,24}[a-z0-9])?$/;
const CARRIER = /(?:^|-)cf-([a-z0-9]{1,16})-([a-z0-9]{16})$/;

/** The longest app name `nameWithCarrier` takes: with the carrier, 63 characters. */
export const MAX_APP_NAME = 26;

/** A fleet id and a row token, as a resource carries them. */
export type Carrier = { fleetId: string; token: string };

/** Keys for providers with key/value labels or tags. */
export const LABEL_FLEET = "convex-fleet/fleet";
export const LABEL_TOKEN = "convex-fleet/token";

/**
 * GCP's label keys: its keys are lower-case `[a-z0-9_-]`, so they can't
 * hold the `/` of the keys above.
 */
export const GCP_LABEL_FLEET = "convex-fleet-fleet";
export const GCP_LABEL_TOKEN = "convex-fleet-token";

/** Which label keys hold the fleet id and the token. */
export type LabelKeys = { fleet: string; token: string };

/**
 * A resource name GCP takes (`[a-z]([-a-z0-9]*[a-z0-9])?`, 1 to 63): its
 * adapter's names, and the client's check of an account's `gcp` options.
 */
export const GCP_NAME = /^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/;

/** GCP's label keys, for `carrierFromLabels`. */
export const GCP_LABEL_KEYS: LabelKeys = Object.freeze({
  fleet: GCP_LABEL_FLEET,
  token: GCP_LABEL_TOKEN,
});

/** Prefixes for providers whose tags are bare strings. */
export const TAG_FLEET_PREFIX = "convex-fleet-fleet:";
export const TAG_TOKEN_PREFIX = "convex-fleet-token:";

/** Throws `NO_FLEET_ID` for an empty id and `VALIDATION` for one not `[a-z0-9]{1,16}`. */
export function assertFleetId(id: string): void {
  if (id === "") {
    throw new FleetError("NO_FLEET_ID", "no fleet id is set");
  }
  if (!FLEET_ID.test(id)) {
    throw new FleetError(
      "VALIDATION",
      "a fleet id is 1 to 16 lower-case letters and digits",
    );
  }
}

function assertRowToken(token: string): void {
  if (!ROW_TOKEN.test(token)) {
    throw new FleetError(
      "VALIDATION",
      "a row token is 16 lower-case letters and digits",
    );
  }
}

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** A fresh row token: 16 characters of lower-case base32 (80 random bits). */
export function newRowToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let token = "";
  // 256 is a multiple of 32, so the low five bits are uniform.
  for (const byte of bytes) token += BASE32[byte & 31];
  return token;
}

/** `cf-<fleetId>-<token>`: the carrier for a name or a description. */
export function carrierToken(fleetId: string, token: string): string {
  assertFleetId(fleetId);
  assertRowToken(token);
  return `cf-${fleetId}-${token}`;
}

/**
 * The app's name with the carrier appended. `appName` is `[a-z0-9-]`, at
 * most 26 characters, and neither starts nor ends with a hyphen (no `--`
 * before the carrier), so the whole stays a valid hostname of at most 63
 * characters.
 */
export function nameWithCarrier(
  appName: string,
  fleetId: string,
  token: string,
): string {
  if (!APP_NAME.test(appName)) {
    throw new FleetError(
      "VALIDATION",
      `a name is 1 to ${MAX_APP_NAME} lower-case letters, digits and hyphens, not starting or ending with a hyphen`,
    );
  }
  return `${appName}-${carrierToken(fleetId, token)}`;
}

/** The carrier at the end of a name or description, exactly, or `null`. */
export function parseCarrier(text: string): Carrier | null {
  const match = CARRIER.exec(text);
  if (!match) return null;
  return { fleetId: match[1] as string, token: match[2] as string };
}

/**
 * `text` without the carrier at its end (and the hyphen before it), or
 * unchanged when it ends in none: a name's app part, before a new carrier
 * is put on it.
 */
export function stripCarrier(text: string): string {
  return text.replace(CARRIER, "");
}

/** `convex-fleet-fleet:<fleetId>` */
export function fleetTag(fleetId: string): string {
  return `${TAG_FLEET_PREFIX}${fleetId}`;
}

/** `convex-fleet-token:<token>` */
export function tokenTag(token: string): string {
  return `${TAG_TOKEN_PREFIX}${token}`;
}

function carrierOf(
  fleetId: string | undefined,
  token: string | undefined,
): Carrier | null {
  if (fleetId === undefined || token === undefined) return null;
  if (!FLEET_ID.test(fleetId) || !ROW_TOKEN.test(token)) return null;
  return { fleetId, token };
}

/**
 * The carrier in k/v labels or tags, exactly, or `null`: under
 * `convex-fleet/fleet` and `convex-fleet/token`, or the provider's own
 * keys (`GCP_LABEL_KEYS`).
 */
export function carrierFromLabels(
  labels: Record<string, string>,
  keys: LabelKeys = { fleet: LABEL_FLEET, token: LABEL_TOKEN },
): Carrier | null {
  return carrierOf(labels[keys.fleet], labels[keys.token]);
}

/**
 * The carrier in bare-string tags, exactly, or `null`. Two different fleet
 * or token tags make it ambiguous, so that is `null` too.
 */
export function carrierFromTags(tags: readonly string[]): Carrier | null {
  const valuesOf = (prefix: string) => [
    ...new Set(
      tags
        .filter((t) => t.startsWith(prefix))
        .map((t) => t.slice(prefix.length)),
    ),
  ];
  const fleets = valuesOf(TAG_FLEET_PREFIX);
  const tokens = valuesOf(TAG_TOKEN_PREFIX);
  if (fleets.length !== 1 || tokens.length !== 1) return null;
  return carrierOf(fleets[0], tokens[0]);
}

/** A booted token: 32 random bytes, base64url without padding. */
export const BOOT_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * A new booted token and its SHA-256 (the only part stored, on the server's
 * row). The token stays in the create action's memory; the server sends it
 * in the booted request's body or `Authorization` header, never its URL.
 */
export async function newBootToken(): Promise<{
  token: string;
  tokenHash: string;
}> {
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)));
  return { token, tokenHash: await sha256Hex(token) };
}
