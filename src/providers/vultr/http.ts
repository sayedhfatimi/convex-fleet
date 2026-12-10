import { isProviderCallError } from "../../shared/classify.js";
import { providerFetch } from "../../shared/http.js";
import { boundedPages } from "../../shared/paging.js";
import { carrierToken, stripCarrier } from "../../shared/tokens.js";
import { FleetError } from "../../shared/types.js";
import type { AdapterContext, Page } from "../types.js";
import { classify } from "./errors.js";

/** The Vultr API v2 base; `ctx.endpoint` overrides it (tests). */
export const VULTR_API = "https://api.vultr.com/v2";

/** The documented maximum `per_page` on every Vultr listing. */
export const PER_PAGE = 500;

/** The most pages a whole-listing walk reads (10 000 items) before it warns. */
export const PAGE_CAP = 20;

type Method = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

export type CallOptions = {
  query?: Record<string, string | undefined>;
  body?: unknown;
  /** Scrubbed from errors besides the token (a boot script, say). */
  secrets?: string[];
};

/**
 * One Vultr API call: `Authorization: Bearer <token>`, JSON in and out.
 * Returns the parsed reply, or `undefined` for an empty one (204). A non-2xx
 * throws `ProviderCallError` (Vultr's error body is `{ error, status }`, which
 * the common parser reads: the message is the `error` text; there is no code).
 */
export async function call<T>(
  ctx: AdapterContext,
  method: Method,
  path: string,
  opts: CallOptions = {},
): Promise<T> {
  if (!("token" in ctx.credentials)) {
    throw new FleetError("CREDENTIALS", "this provider takes an API token");
  }
  const url = new URL(`${ctx.endpoint ?? VULTR_API}${path}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined) url.searchParams.set(k, v);
  }
  const headers: Record<string, string> = {
    authorization: `Bearer ${ctx.credentials.token}`,
    accept: "application/json",
  };
  const init: RequestInit = { method, headers };
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  const res = await providerFetch(ctx, new Request(url, init), {
    ...(opts.secrets ? { secrets: opts.secrets } : {}),
  });
  const text = await res.text();
  return (text === "" ? undefined : JSON.parse(text)) as T;
}

/** A GET that answers not-found as `null`. */
export async function getOrNull<T>(
  ctx: AdapterContext,
  path: string,
): Promise<T | null> {
  try {
    return await call<T>(ctx, "GET", path);
  } catch (e) {
    if (isProviderCallError(e) && classify(e) === "notFound") return null;
    throw e;
  }
}

type Listing = { meta?: { links?: { next?: string } } };

/**
 * One page of a cursor listing: `items` under `key`, and the next cursor
 * (`meta.links.next`, which is `""` on the last page: then absent).
 */
export async function page<T>(
  ctx: AdapterContext,
  path: string,
  key: string,
  cursor?: string,
  query: Record<string, string | undefined> = {},
): Promise<Page<T>> {
  const reply = await call<Listing & Record<string, unknown>>(
    ctx,
    "GET",
    path,
    { query: { per_page: String(PER_PAGE), ...query, cursor } },
  );
  const items = (reply?.[key] ?? []) as T[];
  const next = reply?.meta?.links?.next;
  return next ? { items, cursor: next } : { items };
}

/** A whole listing, bounded at `PAGE_CAP` pages; a cut listing warns through `ctx.warn`. */
export async function listAll<T>(
  ctx: AdapterContext,
  path: string,
  key: string,
  query: Record<string, string | undefined> = {},
): Promise<T[]> {
  const { items } = await boundedPages<T>(
    (cursor) => page<T>(ctx, path, key, cursor, query),
    { cap: PAGE_CAP, onWarn: (m) => ctx.warn(`${path}: ${m}`) },
  );
  return items;
}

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
