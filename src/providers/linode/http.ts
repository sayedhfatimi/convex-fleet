import { isProviderCallError } from "../../shared/classify.js";
import { pathSegment, providerFetch } from "../../shared/http.js";
import { boundedPages, completeItems, itemsAt } from "../../shared/paging.js";
import {
  type Carrier,
  carrierFromTags,
  carrierToken,
  fleetTag,
  TAG_FLEET_PREFIX,
  TAG_TOKEN_PREFIX,
  tokenTag,
} from "../../shared/tokens.js";
import { FleetError } from "../../shared/types.js";
import type { AdapterContext, Page } from "../types.js";

/**
 * Linode API v4 plumbing: authenticated JSON calls, page-number listings
 * and the bare-string carrier tags. Source: `linode-api-openapi` 4.229.1.
 */

export const LINODE_API = "https://api.linode.com/v4";

/** The largest `page_size` Linode takes (`page_size` is 25 to 500). */
export const PAGE_SIZE = 500;

/** The most pages a bounded listing reads (5000 items at 500 a page). */
export const PAGE_CAP = 10;

/**
 * Linode's per-request timeout: twice the shared default. Linode was the
 * slowest provider live (Task 19: a nanode took about two minutes from
 * create to booted, and its actions queue behind each other), so its
 * replies get more room before a request is given up as ambiguous.
 */
export const LINODE_REQUEST_TIMEOUT_MS = 120_000;

/** A Linode listing: `{ data, page, pages, results }`. */
type ListReply<T> = { data?: T[]; page?: number; pages?: number };

export type CallOptions = {
  body?: unknown;
  query?: Record<string, string>;
  /** Sent as the `X-Filter` header (JSON). */
  filter?: Record<string, unknown>;
  /** Scrubbed from errors besides the token: a boot script, a password. */
  secrets?: string[];
};

/** One path segment (a reserved IP's address): `pathSegment`. Numeric ids go through `numericId` instead. */
export function segment(id: string): string {
  return pathSegment(id);
}

/** An image id: one or two `segment`s (`private/15`, `linode/debian13`). */
export function imageSegments(id: string): string {
  const parts = id.split("/");
  if (parts.length > 2) segment("/");
  return parts.map(segment).join("/");
}

/**
 * An authenticated call; returns the parsed JSON reply (`{}` when empty).
 * Errors are `ProviderCallError`s: Linode bodies are
 * `{ errors: [{ reason, field? }] }`, and `providerFetch` reads
 * `errors[0].reason` as the message. Linode sends no error code.
 */
export async function call<T>(
  ctx: AdapterContext,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  opts: CallOptions = {},
): Promise<T> {
  if (!("token" in ctx.credentials)) {
    throw new FleetError(
      "CREDENTIALS",
      "this provider takes an API token, and the credentials hold none",
    );
  }
  const url = new URL(`${ctx.endpoint ?? LINODE_API}${path}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    url.searchParams.set(k, v);
  }
  const headers = new Headers({
    Authorization: `Bearer ${ctx.credentials.token}`,
    Accept: "application/json",
  });
  if (opts.filter !== undefined) {
    headers.set("X-Filter", JSON.stringify(opts.filter));
  }
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(opts.body);
  }
  const res = await providerFetch(
    ctx,
    new Request(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
    }),
    { secrets: opts.secrets ?? [], timeoutMs: LINODE_REQUEST_TIMEOUT_MS },
  );
  const text = await res.text();
  return (text.trim() === "" ? {} : JSON.parse(text)) as T;
}

/** A `get` that answers `null` for a 404. */
export async function getOrNull<T>(
  ctx: AdapterContext,
  path: string,
): Promise<T | null> {
  try {
    return await call<T>(ctx, "GET", path);
  } catch (e) {
    if (isProviderCallError(e) && e.status === 404) return null;
    throw e;
  }
}

function pageNumber(cursor: string | undefined): number {
  if (cursor === undefined) return 1;
  if (!/^[1-9]\d{0,6}$/.test(cursor)) {
    throw new FleetError("VALIDATION", "a page cursor is a page number");
  }
  return Number(cursor);
}

/**
 * One page of a listing. The cursor is the next page number, absent on the
 * last page (or where the reply carries no paging, as `/regions`' example).
 */
export async function listPage<T>(
  ctx: AdapterContext,
  path: string,
  cursor: string | undefined,
  filter?: Record<string, unknown>,
): Promise<Page<T>> {
  const page = pageNumber(cursor);
  const reply = await call<ListReply<T>>(ctx, "GET", path, {
    query: { page: String(page), page_size: String(PAGE_SIZE) },
    ...(filter === undefined ? {} : { filter }),
  });
  const items = itemsAt(reply, "data", `GET ${path}`) as T[];
  const pages = reply.pages;
  return typeof pages === "number" && page < pages
    ? { items, cursor: String(page + 1) }
    : { items };
}

/**
 * Every item of a listing, at most `PAGE_CAP` pages, warning when cut;
 * with `complete` (a catalog listing, or a token lookup, which must not
 * answer "not found" from part of a list), a cut listing throws as well.
 */
export async function listAll<T>(
  ctx: AdapterContext,
  path: string,
  filter?: Record<string, unknown>,
  opts: { complete?: boolean } = {},
): Promise<T[]> {
  const listed = await boundedPages<T>(
    (cursor) => listPage<T>(ctx, path, cursor, filter),
    { cap: PAGE_CAP, onWarn: (m) => ctx.warn(`listing ${path}: ${m}`) },
  );
  return opts.complete ? completeItems(listed, `GET ${path}`) : listed.items;
}

/** The token-tag filter `findByToken` lists with. */
export function tokenFilter(token: string): Record<string, unknown> {
  return { tags: tokenTag(token) };
}

/** The carrier tags for a create; validates the fleet id and token first. */
export function carrierTags(fleetId: string, token: string): string[] {
  carrierToken(fleetId, token);
  return [fleetTag(fleetId), tokenTag(token)];
}

/** `tags` with its carrier tags replaced by this fleet's (a full replacement on PUT). */
export function withCarrier(
  tags: readonly string[] | undefined,
  fleetId: string,
  token: string,
): string[] {
  const next = carrierTags(fleetId, token);
  return [
    ...(tags ?? []).filter(
      (t) => !t.startsWith(TAG_FLEET_PREFIX) && !t.startsWith(TAG_TOKEN_PREFIX),
    ),
    ...next,
  ];
}

/** The carrier in a resource's tags, or `null`. */
export function tagCarrier(
  tags: readonly string[] | undefined,
): Carrier | null {
  return tags === undefined ? null : carrierFromTags(tags);
}

/** Linode timestamps carry no zone (`2018-01-01T00:01:01`) and are UTC. */
export function parseTime(text: string | null | undefined): number | undefined {
  if (typeof text !== "string" || text === "") return undefined;
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

/** A numeric id for a request body, or `VALIDATION` before any request. */
export function numericId(id: string, what: string): number {
  if (!/^\d{1,15}$/.test(id)) {
    throw new FleetError("VALIDATION", `a ${what} id is a number`);
  }
  return Number(id);
}

/**
 * Why Linode would refuse a label (instances and firewalls share the
 * rule), or `undefined`. The spec's pattern is
 * `^[a-zA-Z]((?!--|__|\.\.)[a-zA-Z0-9-_.])+$`, and its prose adds that a
 * label ends with a letter or digit.
 */
function labelRule(label: string, max: number): string | undefined {
  if (label.length < 3 || label.length > max) {
    return `must make a label of 3 to ${max} characters`;
  }
  if (!/^[a-zA-Z]/.test(label)) return "must start with a letter";
  if (!/^[a-zA-Z0-9._-]+$/.test(label)) {
    return "may hold only letters, digits, hyphens, underscores and periods";
  }
  if (/--|__|\.\./.test(label)) {
    return "may not hold two hyphens, underscores or periods in a row";
  }
  if (!/[a-zA-Z0-9]$/.test(label)) return "must end with a letter or digit";
  return undefined;
}

/**
 * Throws `VALIDATION` before any request when Linode would refuse `label`.
 * The message names `what` and the rule only: never the label, which
 * carries the row's token.
 */
export function assertLabel(label: string, what: string, max: number): void {
  const rule = labelRule(label, max);
  if (rule !== undefined) {
    throw new FleetError("VALIDATION", `${what} here ${rule}`);
  }
}
