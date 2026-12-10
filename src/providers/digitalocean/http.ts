import { isProviderCallError } from "../../shared/classify.js";
import { providerFetch } from "../../shared/http.js";
import { boundedPages, completeItems, itemsAt } from "../../shared/paging.js";
import { FleetError } from "../../shared/types.js";
import type { AdapterContext, Page } from "../types.js";

/** The API base; `ctx.endpoint` replaces it (tests). */
export const API_BASE = "https://api.digitalocean.com/v2";

/** The largest `per_page` the API takes (shared `per_page` parameter: maximum 200). */
export const PER_PAGE = 200;

export type Call = {
  query?: Record<string, string>;
  body?: unknown;
  /** Scrubbed from an error besides the token (a rendered boot script). */
  secrets?: string[];
};

function tokenOf(ctx: AdapterContext): string {
  const c = ctx.credentials;
  if (!("token" in c)) {
    throw new FleetError(
      "CREDENTIALS",
      "this provider's account takes an API token",
    );
  }
  return c.token;
}

/**
 * One path segment, percent-encoded except `:`, which a path may hold as
 * it is (RFC 3986 `pchar`): SSH key fingerprints and tag names carry it.
 */
export function seg(s: string): string {
  return encodeURIComponent(s).replace(/%3A/gi, ":");
}

/** A numeric API id (droplet, image) from a provider id string. */
export function numericId(id: string, what: string): number {
  if (!/^\d{1,15}$/.test(id)) {
    throw new FleetError("VALIDATION", `a ${what} id is a number`);
  }
  return Number(id);
}

/**
 * Calls the API with the bearer token. A 2xx reply is its JSON body (or
 * `undefined` for 204 and an empty body); anything else throws a scrubbed
 * `ProviderCallError` whose code is the body's `id` (the API's error
 * shape is `{ id, message, request_id? }`).
 */
export async function api<T>(
  ctx: AdapterContext,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  call: Call = {},
): Promise<T> {
  const url = new URL(`${ctx.endpoint ?? API_BASE}${path}`);
  for (const [k, v] of Object.entries(call.query ?? {})) {
    url.searchParams.set(k, v);
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${tokenOf(ctx)}`,
    Accept: "application/json",
  };
  const init: RequestInit = { method, headers };
  if (call.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(call.body);
  }
  const res = await providerFetch(
    ctx,
    new Request(url, init),
    call.secrets === undefined ? {} : { secrets: call.secrets },
  );
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  return (text.trim() === "" ? undefined : JSON.parse(text)) as T;
}

/** A read whose 404 means "not there": `null`. */
export async function orNull<T>(p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (e) {
    if (isProviderCallError(e) && e.status === 404) return null;
    throw e;
  }
}

type Listing = { links?: { pages?: { next?: unknown } } | null };

/** The `page` number in a `links.pages.next` URL, or `undefined`. */
function nextPage(next: unknown): string | undefined {
  if (typeof next !== "string" || next === "") return undefined;
  try {
    const page = new URL(next).searchParams.get("page");
    return page === null || page === "" ? undefined : page;
  } catch {
    return undefined;
  }
}

/**
 * One page of a `page`/`per_page` listing, its items under `key`. The
 * cursor is the next page number, read from `links.pages.next`.
 */
export async function listPage<T>(
  ctx: AdapterContext,
  path: string,
  key: string,
  cursor?: string,
  query: Record<string, string> = {},
): Promise<Page<T>> {
  const page = cursor ?? "1";
  if (!/^[1-9]\d{0,8}$/.test(page)) {
    throw new FleetError("VALIDATION", "not a page cursor of this provider");
  }
  const body = await api<(Record<string, unknown> & Listing) | undefined>(
    ctx,
    "GET",
    path,
    { query: { ...query, page, per_page: String(PER_PAGE) } },
  );
  const items = itemsAt(body, key, `GET ${path}`) as T[];
  const next = nextPage(body?.links?.pages?.next);
  return next === undefined ? { items } : { items, cursor: next };
}

/**
 * Every page of a listing, up to `cap` pages; a cut listing warns once,
 * and with `complete` (a catalog listing or a token lookup, which must not
 * answer "not found" from part of a list; named `what`) throws as well.
 */
export async function allPages<T>(
  ctx: AdapterContext,
  cap: number,
  fetchPage: (cursor?: string) => Promise<Page<T>>,
  opts: { complete?: string } = {},
): Promise<T[]> {
  const listed = await boundedPages(fetchPage, {
    cap,
    onWarn: (m) => ctx.warn(m),
    pageSize: PER_PAGE,
  });
  return opts.complete === undefined
    ? listed.items
    : completeItems(listed, opts.complete);
}

/** A provider time string as ms, or `undefined`. */
export function timeOf(s: unknown): number | undefined {
  if (typeof s !== "string") return undefined;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : undefined;
}

/** The body of a tag (un)assignment for one resource. */
export function tagResources(id: string, type: "droplet" | "image") {
  return { resources: [{ resource_id: id, resource_type: type }] };
}
