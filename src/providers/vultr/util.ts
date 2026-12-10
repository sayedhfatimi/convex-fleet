import { carrierToken, stripCarrier } from "../../shared/tokens.js";

/** A provider time string as ms, or absent. */
export function timeOf(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Free provider text (a label or description that may not be an app name)
 * with this fleet's carrier at its end, replacing any carrier already there.
 * Used to put the carrier on an existing resource (adoption).
 */
export function textWithCarrier(
  text: string,
  fleetId: string,
  token: string,
): string {
  const carrier = carrierToken(fleetId, token);
  const base = stripCarrier(text);
  return base === "" ? carrier : `${base}-${carrier}`;
}

/** Whether a resource in `at` passes a `location` scope. */
export function inLocation(at: string, location?: string): boolean {
  return location === undefined || at === location;
}
