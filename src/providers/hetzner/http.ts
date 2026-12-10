import {
  isProviderCallError,
  ProviderCallError,
} from "../../shared/classify.js";
import { providerFetch } from "../../shared/http.js";
import { MAY_BE_INCOMPLETE } from "../../shared/paging.js";
import { LABEL_FLEET, LABEL_TOKEN } from "../../shared/tokens.js";
import { FleetError } from "../../shared/types.js";
import type { AdapterContext } from "../types.js";

/** The Hetzner Cloud API; `ctx.endpoint` overrides it in tests. */
export const BASE_URL = "https://api.hetzner.cloud/v1";

/** The most a list page holds (the API's maximum `per_page`). */
export const PER_PAGE = 50;

/** A decoded JSON object, read field by field. */
export type Json = Record<string, unknown>;

type CallOptions = {
  query?: Record<string, string>;
  body?: unknown;
  /** Scrubbed from an error besides the credentials (a boot script, say). */
  secrets?: string[];
};

function apiToken(ctx: AdapterContext): string {
  const c = ctx.credentials;
  if (!("token" in c) || typeof c.token !== "string" || c.token === "") {
    throw new FleetError(
      "CREDENTIALS",
      "a Hetzner Cloud account takes an API token",
    );
  }
  return c.token;
}

/**
 * One API call through `providerFetch`: the bearer token, a JSON body, the
 * decoded JSON reply (`undefined` for an empty one, such as a 204). An
 * error reply throws a `ProviderCallError` (Hetzner's `{ error: { code,
 * message } }` is one of the common shapes `providerFetch` reads).
 */
export async function call(
  ctx: AdapterContext,
  method: "GET" | "POST" | "PUT" | "DELETE",
  path: string,
  opts: CallOptions = {},
): Promise<Json | undefined> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiToken(ctx)}`,
    Accept: "application/json",
  };
  const init: RequestInit = { method, headers };
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  const query = new URLSearchParams(opts.query ?? {}).toString();
  const url = `${ctx.endpoint ?? BASE_URL}${path}${query ? `?${query}` : ""}`;
  const res = await providerFetch(ctx, new Request(url, init), {
    ...(opts.secrets ? { secrets: opts.secrets } : {}),
  });
  const text = await res.text();
  if (text.trim() === "") return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // A 2xx the API did not answer in JSON: it may have acted, so the
    // outcome is unknown (status 0, transient), never a trusted failure.
    throw new ProviderCallError({
      status: 0,
      message: `${method} ${path}: a 2xx reply that is not JSON`,
    });
  }
  return isObject(json) ? json : undefined;
}

/** `call`, with a 404 as `null`. */
export async function getOrNull(
  ctx: AdapterContext,
  path: string,
): Promise<Json | null> {
  try {
    return (await call(ctx, "GET", path)) ?? null;
  } catch (e) {
    if (isProviderCallError(e) && e.status === 404) return null;
    throw e;
  }
}

/**
 * A Hetzner id (a positive integer) from its string form, refused before
 * any request when it is anything else (it goes into paths and bodies).
 */
export function numericId(id: string, what: string): number {
  // The reference's ids are int64 up to 2^53-1; past it `Number` rounds.
  if (!/^[1-9]\d{0,15}$/.test(id) || Number(id) > Number.MAX_SAFE_INTEGER) {
    throw new FleetError(
      "VALIDATION",
      `${JSON.stringify(id)} is not a ${what} id`,
    );
  }
  return Number(id);
}

/** One listing page and the next page's number, if any. */
export type RawPage = { items: Json[]; cursor?: string };

/**
 * One page of a list endpoint (`cursor` is the page number, from 1).
 * `meta.pagination` may be null: that page is taken as the last, with a
 * warning when it was full (the listing may go on unseen).
 */
export async function listPage(
  ctx: AdapterContext,
  path: string,
  key: string,
  cursor?: string,
  query: Record<string, string> = {},
): Promise<RawPage> {
  const page = cursor ?? "1";
  if (!/^[1-9]\d{0,8}$/.test(page)) {
    throw new FleetError("VALIDATION", `${JSON.stringify(page)} is not a page`);
  }
  const body = await call(ctx, "GET", path, {
    query: { ...query, page, per_page: String(PER_PAGE) },
  });
  const listed = body?.[key];
  const items = Array.isArray(listed) ? listed.filter(isObject) : [];
  const meta = body?.meta;
  const pagination = isObject(meta) ? meta.pagination : undefined;
  if (!isObject(pagination)) {
    if (items.length >= PER_PAGE) {
      ctx.warn(
        `GET ${path} page ${page}: a full page with no meta.pagination; stopping after it, ${MAY_BE_INCOMPLETE}`,
      );
    }
    return { items };
  }
  const next = pagination.next_page;
  return typeof next === "number" && Number.isInteger(next)
    ? { items, cursor: String(next) }
    : { items };
}

/** The label selector that finds a row's resource. */
export function tokenSelector(token: string): string {
  return `${LABEL_TOKEN}==${token}`;
}

/** The carrier as Hetzner labels. */
export function carrierLabels(
  fleetId: string,
  token: string,
): Record<string, string> {
  return { [LABEL_FLEET]: fleetId, [LABEL_TOKEN]: token };
}

export function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** A resource's labels, keeping string values only. */
export function labelsOf(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObject(v)) return out;
  for (const [k, value] of Object.entries(v)) {
    if (typeof value === "string") out[k] = value;
  }
  return out;
}

/** An ISO time as ms, or `undefined`. */
export function timeOf(v: unknown): number | undefined {
  if (typeof v !== "string") return undefined;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : undefined;
}

/** An id as the adapter returns it. */
export function idOf(v: unknown): string {
  return typeof v === "number" || typeof v === "string" ? String(v) : "";
}

/**
 * The object under `key` in a 2xx reply. A reply without it leaves the
 * outcome unknown (the provider may have acted), so it throws a status-0
 * `ProviderCallError`: transient, never a failure the caller trusts.
 */
export function objectIn(reply: Json | undefined, key: string): Json {
  const v = reply?.[key];
  if (!isObject(v)) {
    throw new ProviderCallError({
      status: 0,
      message: `the reply held no ${key}`,
    });
  }
  return v;
}
