import { ProviderCallError } from "../../shared/classify.js";
import {
  type Carrier,
  carrierFromLabels,
  carrierToken,
  LABEL_FLEET,
  LABEL_TOKEN,
} from "../../shared/tokens.js";
import { xmlChildText, xmlItems } from "../../shared/xml.js";

/**
 * The carrier on AWS: two key/value tags, `convex-fleet/fleet` and
 * `convex-fleet/token`, set at create through `TagSpecification` (atomic
 * with the create) on every kind.
 */

/** The carrier's two tags; validates the fleet id and the token (`VALIDATION`). */
export function carrierTags(
  fleetId: string,
  token: string,
): Record<string, string> {
  carrierToken(fleetId, token);
  return { [LABEL_FLEET]: fleetId, [LABEL_TOKEN]: token };
}

/** The tags at create: the app's name as `Name`, then the carrier. */
export function namedCarrierTags(
  name: string,
  fleetId: string,
  token: string,
): Record<string, string> {
  return { Name: name, ...carrierTags(fleetId, token) };
}

/** A resource's `tagSet` (direct child of `item`), as key/value labels. */
export function tagsOf(item: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of xmlItems(item, "tagSet")) {
    const key = xmlChildText(t, "key");
    if (key !== undefined) out[key] = xmlChildText(t, "value") ?? "";
  }
  return out;
}

/** The labels and the carrier they hold, for a provider shape. */
export function labelled(item: string): {
  labels: Record<string, string>;
  carrier: Carrier | null;
} {
  const labels = tagsOf(item);
  return { labels, carrier: carrierFromLabels(labels) };
}

/** The `Filter` that finds a resource by its row token. */
export function tokenFilter(token: string) {
  return { name: `tag:${LABEL_TOKEN}`, values: [token] };
}

/** An ISO 8601 time in ms, or `undefined` when absent or unreadable. */
export function timeOf(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const at = Date.parse(text);
  return Number.isFinite(at) ? at : undefined;
}

/**
 * The id a create's 200 reply must carry. Missing, the resource may still
 * exist: that is an ambiguous outcome (status 0, `transient`), so the row
 * becomes `unknown` and reconciliation finds it by its token tag.
 */
export function createdId(doc: string, tag: string, action: string): string {
  const id = xmlChildText(doc, tag);
  if (!id) {
    throw new ProviderCallError({
      status: 0,
      message: `${action} replied without ${tag}; the outcome is unknown`,
    });
  }
  return id;
}

/**
 * A created resource's labels and carrier: what the reply's `tagSet` shows,
 * or, where the reply leaves it out, the tags the create set (atomically
 * with the create, so a 200 means they are on it).
 */
export function createdLabels(
  item: string,
  sent: Record<string, string>,
): { labels: Record<string, string>; carrier: Carrier | null } {
  const read = labelled(item);
  return read.carrier !== null
    ? read
    : { labels: sent, carrier: carrierFromLabels(sent) };
}

/**
 * The first resource that really carries `token`: the provider's tag
 * filter is trusted for narrowing, not for the answer.
 */
export function withToken<T extends { carrier: Carrier | null }>(
  found: readonly T[],
  token: string,
): T | null {
  return found.find((r) => r.carrier?.token === token) ?? null;
}
