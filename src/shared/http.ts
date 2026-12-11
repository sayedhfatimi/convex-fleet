import { ProviderCallError, type ProviderHttpError } from "./classify.js";
import { scrub } from "./scrub.js";
import { FleetError, type ProviderCredentials } from "./types.js";
import { xmlText } from "./xml.js";

/**
 * One path segment from an id or a location, or `VALIDATION` before any
 * request: letters, digits, `.`, `_`, `:` and `-` only, never `.` or `..`
 * alone. A `/`, `?`, `#` or `%` (or a dot segment, which a URL resolves)
 * would move an authenticated request to another path on the same host.
 * The characters allowed need no escaping in a path.
 */
export function pathSegment(id: string, what = "id"): string {
  if (!/^[A-Za-z0-9._:-]+$/.test(id) || id === "." || id === "..") {
    throw new FleetError(
      "VALIDATION",
      `${JSON.stringify(id.slice(0, 64))} is not a ${what} this API takes in a path`,
    );
  }
  return id;
}

/** The longest error message kept, after scrubbing. */
export const MAX_ERROR_MESSAGE = 1000;

/**
 * How long one provider request may take, reply body included, unless its
 * adapter names its own (`ProviderFetchOptions.timeoutMs`). A Vultr create
 * once waited about 5 minutes on a reply that never came (Task 19); every
 * reply seen live came back within seconds (the slowest a few seconds, a
 * Hetzner or Linode create), so a minute is ample for one request, and a
 * hang costs one minute of the action's ten, not most of them. A request
 * that runs out is a status-0 error: `transient`, so a create is left
 * ambiguous (`unknown`, found by its token), never failed.
 */
export const PROVIDER_REQUEST_TIMEOUT_MS = 60_000;

/** What `providerFetch` needs of an adapter's context. */
export type FetchContext = {
  fetch: typeof fetch;
  credentials: ProviderCredentials;
  now: number;
  /** The account's endpoint, if it has one: scrubbed like a credential. */
  endpoint?: string;
};

export type ProviderFetchOptions = {
  /**
   * Strings to scrub from an error besides the credentials, which are always
   * scrubbed: say, a rendered boot script and its encoded form.
   */
  secrets?: string[];
  /**
   * Refines what the common shapes read from an error body. Only the fields
   * it returns as non-empty strings win; its output is scrubbed too. If it
   * throws (say, `JSON.parse` on an HTML error page), the common shapes
   * stand.
   */
  parseError?: (
    body: string,
    status: number,
  ) => { code?: string; message?: string } | undefined;
  /**
   * The adapter's own timeout for this request, where its provider is
   * known to be slower than `PROVIDER_REQUEST_TIMEOUT_MS` allows for.
   */
  timeoutMs?: number;
};

/**
 * Every secret string in a set of credentials: a GCP key's whole text, and
 * its `private_key` as parsed (with real line breaks, as a message quoting
 * it would hold it), never its project id.
 */
export function credentialSecrets(c: ProviderCredentials): string[] {
  // Every secret field present, whatever the shape, so an object carrying
  // two shapes' fields is scrubbed of both.
  const o = c as Record<string, unknown>;
  const out: string[] = [];
  for (const field of [
    "token",
    "accessKeyId",
    "secretAccessKey",
    "sessionToken",
    "accessToken",
    "serviceAccountKey",
  ]) {
    const v = o[field];
    if (typeof v === "string" && v !== "") out.push(v);
  }
  if (typeof o.serviceAccountKey === "string") {
    out.push(...privateKeyOf(o.serviceAccountKey));
  }
  return out;
}

/** A key file's `private_key`, if the text parses and holds one. */
function privateKeyOf(keyText: string): string[] {
  try {
    const key = JSON.parse(keyText) as { private_key?: unknown };
    return typeof key?.private_key === "string" && key.private_key !== ""
      ? [key.private_key]
      : [];
  } catch {
    return [];
  }
}

/**
 * An account's endpoint as strings to scrub: the URL, and its path when
 * that is long enough to be a key (a stand-in's secret path, say; a short
 * one such as `/v1` is ordinary text). None without an endpoint.
 */
export function endpointSecrets(endpoint: string | undefined): string[] {
  if (endpoint === undefined || endpoint === "") return [];
  let path = "";
  try {
    path = new URL(endpoint).pathname.replace(/\/+$/, "");
  } catch {
    // Not a URL: the string itself is still scrubbed.
  }
  return path.length >= 8 ? [endpoint, path] : [endpoint];
}

/**
 * `req` as `fetch`'s init, its body read into memory, with the request's
 * timeout as its signal. Convex's runtime
 * sends a `Request` object's body chunked, with no `Content-Length`, and
 * EC2's Query API reads such a body as empty ("No action was supplied with
 * this request", found live in Task 19); a buffered body goes out sized.
 */
async function sized(req: Request, timeoutMs: number): Promise<RequestInit> {
  // `redirect` is never read: a self-hosted Convex runtime throws an
  // uncatchable error for it, and the default (`follow`) is what every
  // adapter's Request carries anyway.
  const init: RequestInit = {
    method: req.method,
    headers: req.headers,
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (req.body !== null) init.body = await req.arrayBuffer();
  return init;
}

/**
 * Sends `req` through the context's `fetch` (never the global one), as its
 * URL and an init with the body buffered (`sized`), and returns a 2xx
 * response. Anything else throws a `ProviderCallError`, its
 * message scrubbed of the credentials, the endpoint and `secrets`, then cut to
 * `MAX_ERROR_MESSAGE`: a status with the body's code and message, or
 * status 0 when the request got no reply (classified `transient`).
 */
export async function providerFetch(
  ctx: FetchContext,
  req: Request,
  opts: ProviderFetchOptions = {},
): Promise<Response> {
  const secrets = [
    ...credentialSecrets(ctx.credentials),
    ...endpointSecrets(ctx.endpoint),
    ...(opts.secrets ?? []),
  ];
  const clean = (s: string) => scrub(s, secrets).slice(0, MAX_ERROR_MESSAGE);

  let res: Response;
  try {
    res = await ctx.fetch(
      req.url,
      await sized(req, opts.timeoutMs ?? PROVIDER_REQUEST_TIMEOUT_MS),
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new ProviderCallError({
      status: 0,
      message: clean(message || "the request got no reply"),
    });
  }
  if (res.ok) return res;

  let body = "";
  try {
    body = await res.text();
  } catch {
    // The body is best effort; the status still classifies.
  }
  const parsed = parseErrorBody(body);
  let refined: { code?: string; message?: string } | undefined;
  try {
    refined = opts.parseError?.(body, res.status);
  } catch {
    // A hook that cannot read the body (an HTML error page, say) keeps the
    // common shapes: the status still classifies, the message is scrubbed.
  }
  if (typeof refined?.code === "string" && refined.code !== "") {
    parsed.code = refined.code;
  }
  if (typeof refined?.message === "string" && refined.message !== "") {
    parsed.message = refined.message;
  }
  const text = parsed.message || body.trim() || `HTTP ${res.status}`;
  const out: ProviderHttpError = { status: res.status, message: clean(text) };
  if (parsed.code) out.code = clean(parsed.code);
  const retryAfter = retryAfterOf(res, ctx.now);
  if (retryAfter !== undefined) out.retryAfter = retryAfter;
  throw new ProviderCallError(out);
}

/**
 * The code and message in common error body shapes: JSON `error.code` and
 * `error.message`, a bare `error` string, a top-level `code` (else `id`) and
 * `message`, or the first of an `errors` array; XML `<Code>` and `<Message>`.
 */
function parseErrorBody(body: string): { code?: string; message?: string } {
  const trimmed = body.trim();
  if (trimmed.startsWith("<")) {
    const code = xmlText(trimmed, "Code");
    const message = xmlText(trimmed, "Message");
    return {
      ...(code ? { code } : {}),
      ...(message ? { message } : {}),
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(trimmed);
  } catch {
    return {};
  }
  if (typeof json !== "object" || json === null) return {};
  const o = json as Record<string, unknown>;
  const str = (v: unknown) =>
    typeof v === "string" && v !== "" ? v : undefined;
  const error = o.error;
  const first = Array.isArray(o.errors) ? o.errors[0] : undefined;
  const nested =
    typeof error === "object" && error !== null
      ? (error as Record<string, unknown>)
      : typeof first === "object" && first !== null
        ? (first as Record<string, unknown>)
        : {};
  const code = str(nested.code) ?? str(o.code) ?? str(o.id);
  const message =
    str(nested.message) ?? str(nested.reason) ?? str(error) ?? str(o.message);
  return {
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
  };
}

/** An epoch in seconds: anything past 2001-09-09 (1e9 s). */
const EPOCH_SECONDS = 1e9;

/**
 * Seconds to wait, from the reply's headers, rounded up, never negative.
 *
 * - `Retry-After`, on any error: delta seconds, or an HTTP date.
 * - `RateLimit-Reset` and `X-RateLimit-Reset` (header names are
 *   case-insensitive, so `ratelimit-reset` is the first), only on a 429 or
 *   when `RateLimit-Remaining`/`X-RateLimit-Remaining` is 0: some
 *   providers send them on every reply. A value of 1e9 or more is an epoch
 *   in seconds, anything smaller delta seconds.
 */
function retryAfterOf(res: Response, now: number): number | undefined {
  const seconds = (s: number) => Math.max(0, Math.ceil(s));
  const retryAfter = res.headers.get("retry-after")?.trim();
  if (retryAfter) {
    if (/^\d+(\.\d+)?$/.test(retryAfter)) return seconds(Number(retryAfter));
    const at = Date.parse(retryAfter);
    if (Number.isFinite(at)) return seconds((at - now) / 1000);
  }
  const remaining =
    res.headers.get("ratelimit-remaining") ??
    res.headers.get("x-ratelimit-remaining");
  if (res.status !== 429 && remaining?.trim() !== "0") return undefined;
  const reset =
    res.headers.get("ratelimit-reset") ?? res.headers.get("x-ratelimit-reset");
  if (reset === null || !/^\d+(\.\d+)?$/.test(reset.trim())) return undefined;
  const value = Number(reset);
  return seconds(value >= EPOCH_SECONDS ? value - now / 1000 : value);
}
