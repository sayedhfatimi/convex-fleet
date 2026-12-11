import { isProviderCallError } from "../../shared/classify.js";
import { pathSegment, providerFetch } from "../../shared/http.js";
import {
  boundedPages,
  completeItems,
  malformedReply,
} from "../../shared/paging.js";
import { GCP_NAME } from "../../shared/tokens.js";
import { FleetError } from "../../shared/types.js";
import type { AdapterContext, Page } from "../types.js";
import { accessFor, forgetToken, googleUrl } from "./auth.js";

/** The Compute Engine API's v1 base; `ctx.endpoint` replaces its host. */
export const COMPUTE_BASE = "https://compute.googleapis.com/compute/v1";

/** The largest `maxResults` a list takes (0 to 500). */
export const MAX_RESULTS = 500;

export type Call = {
  query?: Record<string, string>;
  body?: unknown;
  /** Scrubbed from an error besides the credentials and the token. */
  secrets?: string[];
  /** Another project's path (a public image family). */
  project?: string;
  timeoutMs?: number;
};

/** One path segment (`pathSegment`): a resource name, a zone, an operation. */
export function seg(s: string, what = "id"): string {
  return pathSegment(s, what);
}

/**
 * Google's JSON error body: `error.code` (the HTTP status), `message`,
 * `errors[].reason`, `status`, `details[]`. The code kept is the most
 * specific one: an `ErrorInfo` reason (`SERVICE_DISABLED`,
 * `RATE_LIMIT_EXCEEDED`), else the first `errors[].reason` (`notFound`,
 * `quotaExceeded`), else `status` (`NOT_FOUND`).
 */
export function googleError(body: string): { code?: string; message?: string } {
  const o = JSON.parse(body) as { error?: unknown };
  if (typeof o?.error !== "object" || o.error === null) return {};
  const e = o.error as Record<string, unknown>;
  const str = (v: unknown) =>
    typeof v === "string" && v !== "" ? v : undefined;
  const details = Array.isArray(e.details) ? e.details : [];
  const info = details.find(
    (d) =>
      typeof d === "object" &&
      d !== null &&
      String((d as Record<string, unknown>)["@type"]).endsWith(
        "google.rpc.ErrorInfo",
      ),
  ) as Record<string, unknown> | undefined;
  const first = Array.isArray(e.errors)
    ? (e.errors[0] as Record<string, unknown> | undefined)
    : undefined;
  const code = str(info?.reason) ?? str(first?.reason) ?? str(e.status);
  const message = str(e.message) ?? str(first?.message);
  return {
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
  };
}

/**
 * Calls Compute Engine on `projects/<project>/<path>` (each part of `path`
 * already checked by its caller) with the account's bearer token. A 2xx
 * reply is its JSON body; anything else throws a scrubbed
 * `ProviderCallError` (the token among what is scrubbed) whose code is
 * Google's most specific one.
 */
export async function compute<T>(
  ctx: AdapterContext,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  path: string,
  call: Call = {},
): Promise<T> {
  const access = await accessFor(ctx);
  const project = seg(call.project ?? access.projectId, "GCP project id");
  const url = new URL(
    googleUrl(ctx, `${COMPUTE_BASE}/projects/${project}/${path}`),
  );
  for (const [k, v] of Object.entries(call.query ?? {})) {
    url.searchParams.set(k, v);
  }
  return await send<T>(ctx, method, url, access.token, call);
}

/**
 * Calls another Google API at `real` (a full URL) with the account's
 * token: only an `https` URL on a `googleapis.com` host, checked before
 * the token is attached.
 */
export async function google<T>(
  ctx: AdapterContext,
  real: string,
  query: Record<string, string> = {},
): Promise<T> {
  let host = "";
  let protocol = "";
  try {
    ({ host, protocol } = new URL(real));
  } catch {
    // Refused below.
  }
  if (protocol !== "https:" || !host.endsWith(".googleapis.com")) {
    throw new FleetError(
      "VALIDATION",
      "a Google API URL is https on a googleapis.com host",
    );
  }
  const access = await accessFor(ctx);
  const url = new URL(googleUrl(ctx, real));
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return await send<T>(ctx, "GET", url, access.token, {});
}

async function send<T>(
  ctx: AdapterContext,
  method: string,
  url: URL,
  token: string,
  call: Call,
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  const init: RequestInit = { method, headers };
  if (call.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(call.body);
  }
  let res: Response;
  try {
    res = await providerFetch(ctx, new Request(url, init), {
      secrets: [token, ...(call.secrets ?? [])],
      parseError: googleError,
      ...(call.timeoutMs === undefined ? {} : { timeoutMs: call.timeoutMs }),
    });
  } catch (e) {
    // A token Google refused is not used again.
    if (isProviderCallError(e) && e.status === 401) forgetToken(token);
    throw e;
  }
  const text = await res.text();
  if (text.trim() === "") return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw malformedReply(`${method} ${url.pathname}: not JSON`);
  }
}

/** Whether a 2xx body is a JSON object, as every Compute reply read here is. */
function isObject(body: unknown): body is Record<string, unknown> {
  return typeof body === "object" && body !== null && !Array.isArray(body);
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

/** The page query: `maxResults`, the cursor, and the caller's own. */
function pageQuery(
  cursor: string | undefined,
  query: Record<string, string>,
): Record<string, string> {
  const q: Record<string, string> = {
    ...query,
    maxResults: String(MAX_RESULTS),
  };
  if (cursor !== undefined) q.pageToken = cursor;
  return q;
}

/**
 * One page of a zonal, regional or global list. A page with no `items`
 * is empty (Google leaves the key out); the cursor is `nextPageToken`.
 */
export async function listPage<T>(
  ctx: AdapterContext,
  path: string,
  cursor?: string,
  query: Record<string, string> = {},
): Promise<Page<T>> {
  const body = await compute<unknown>(ctx, "GET", path, {
    query: pageQuery(cursor, query),
  });
  // Google leaves `items` out of an empty page, but every list carries its
  // `kind`: a body with neither is no listing (a proxy's page, a cut
  // reply), never an empty one.
  if (
    !isObject(body) ||
    (body.items === undefined && typeof body.kind !== "string") ||
    (body.items !== undefined && !Array.isArray(body.items))
  ) {
    throw malformedReply(`GET ${path}: not a list`);
  }
  const items = (body.items ?? []) as T[];
  const next = body.nextPageToken;
  return typeof next === "string" && next !== ""
    ? { items, cursor: next }
    : { items };
}

/**
 * One page of an `aggregatedList` (`aggregated/<kind>`), its scopes'
 * `key` arrays flattened, `warning` scopes (no results) skipped. With
 * `returnPartialSuccess`, a scope Google couldn't reach is named in
 * `unreachables`: that is a transient error, never part of a list, since
 * a `Page` can't say it is partial (the sweep would take what is missing
 * from it as gone, and a token lookup would answer "not found").
 */
export async function aggregatedPage<T>(
  ctx: AdapterContext,
  path: string,
  key: string,
  cursor?: string,
  opts: { query?: Record<string, string> } = {},
): Promise<Page<T>> {
  const body = await compute<unknown>(ctx, "GET", path, {
    query: pageQuery(cursor, {
      ...opts.query,
      returnPartialSuccess: "true",
    }),
  });
  if (
    !isObject(body) ||
    (body.items === undefined && typeof body.kind !== "string") ||
    (body.items !== undefined && !isObject(body.items))
  ) {
    throw malformedReply(`GET ${path}: not an aggregated list`);
  }
  const items: T[] = [];
  const unreachable = Array.isArray(body.unreachables)
    ? body.unreachables.filter((u): u is string => typeof u === "string")
    : [];
  const scopes = isObject(body.items) ? Object.entries(body.items) : [];
  for (const [name, scope] of scopes) {
    const s = isObject(scope) ? scope : {};
    // A scope with no results says so in a warning; one Google couldn't
    // reach says `UNREACHABLE`, which is no empty scope.
    const warning = isObject(s.warning) ? s.warning : undefined;
    if (warning?.code === "UNREACHABLE") unreachable.push(name);
    const list = s[key];
    if (Array.isArray(list)) items.push(...(list as T[]));
  }
  if (unreachable.length > 0) {
    const what = `GET ${path}: ${unreachable.slice(0, 5).join(", ")} unreachable`;
    completeItems({ items, complete: false }, what);
  }
  const next = body.nextPageToken;
  return typeof next === "string" && next !== ""
    ? { items, cursor: next }
    : { items };
}

/**
 * Every page of a listing, up to `cap` pages; a cut listing warns once,
 * and with `complete` (named `what`) throws as well.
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
    pageSize: MAX_RESULTS,
  });
  return opts.complete === undefined
    ? listed.items
    : completeItems(listed, opts.complete);
}

/**
 * A zone: `<area>-<place><n>-<letter>` (`us-central1-a`), or an AI zone,
 * `<area>-<place><n>-ai<n><letter>` (`us-central1-ai1a`).
 */
const ZONE = /^[a-z]+-[a-z]+\d+-(?:ai\d+)?[a-z]$/;
/** A region: a zone without its letter (`us-central1`). */
const REGION = /^[a-z]+-[a-z]+\d+$/;

/** `zone` itself, or `VALIDATION` before it becomes part of a path. */
export function zoneOf(zone: string): string {
  if (!ZONE.test(zone)) {
    throw new FleetError(
      "VALIDATION",
      `${JSON.stringify(zone.slice(0, 64))} is not a GCP zone (us-central1-a)`,
    );
  }
  return zone;
}

/** A zone's region (`europe-west4-a` → `europe-west4`). */
export function regionOf(zone: string): string {
  const z = zoneOf(zone);
  return z.slice(0, z.lastIndexOf("-"));
}

/** The region of a location that is a zone or a region, or `VALIDATION`. */
export function regionOfLocation(location: string): string {
  if (REGION.test(location)) return location;
  return regionOf(location);
}

/** Whether `s` is a region code (`us-central1`). */
export function isRegion(s: string): boolean {
  return REGION.test(s);
}

/** A resource URL's last path segment (a `zone` or `machineType` link). */
export function lastSegment(url: unknown): string | undefined {
  if (typeof url !== "string" || url === "") return undefined;
  const last = url.replace(/\/+$/, "").split("/").pop();
  return last === "" ? undefined : last;
}

/** A provider time string as ms, or `undefined`. */
export function timeOf(s: unknown): number | undefined {
  if (typeof s !== "string") return undefined;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : undefined;
}

/**
 * The account's VPC network, by name: `gcp.network` where its declaration
 * names one, else the project's `default` network.
 */
export function networkOf(ctx: AdapterContext): string {
  const network = ctx.account?.gcp?.network;
  return network === undefined ? "default" : gcpName(network);
}

/** `name` itself, or `VALIDATION` naming why: GCP names start with a letter. */
export function gcpName(name: string): string {
  if (!GCP_NAME.test(name)) {
    throw new FleetError(
      "VALIDATION",
      "a GCP resource name starts with a lower-case letter and has at most 63 lower-case letters, digits and hyphens",
    );
  }
  return name;
}
