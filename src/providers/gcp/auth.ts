import { base64url, sha256Hex } from "../../shared/hash.js";
import { providerFetch } from "../../shared/http.js";
import { malformedReply } from "../../shared/paging.js";
import { FleetError } from "../../shared/types.js";
import type { AdapterContext } from "../types.js";

/** Google's OAuth 2.0 token endpoint, and the JWT's `aud`. */
export const TOKEN_URL = "https://oauth2.googleapis.com/token";

/**
 * The one scope asked for: Google's guidance for service accounts, with
 * IAM narrowing what the account may do (it also covers the Billing
 * Catalog).
 */
export const SCOPE = "https://www.googleapis.com/auth/cloud-platform";

/** How long an assertion asks a token for: the documented maximum. */
const LIFETIME_S = 3600;

/**
 * A cached token is renewed this long before it expires: longer than an
 * action may run (ten minutes), since every request of one adapter call
 * checks the cache against the same `ctx.now`, the call's start.
 */
const REFRESH_EARLY_MS = 15 * 60_000;

/** What the exchange needs from a service-account key file. */
export type ServiceAccountKey = {
  clientEmail: string;
  privateKey: string;
  privateKeyId: string;
  projectId: string;
};

/** A bearer token and the project the calls act on. */
export type GcpAccess = { token: string; projectId: string };

const refuse = (message: string): never => {
  throw new FleetError("CREDENTIALS", message);
};

/**
 * The fields of a key file's JSON text. A key that isn't JSON, isn't a
 * service account's or lacks a field is `CREDENTIALS`; no message holds
 * any of its text.
 */
export function parseServiceAccountKey(text: string): ServiceAccountKey {
  let key: unknown;
  try {
    key = JSON.parse(text);
  } catch {
    return refuse("the GCP service-account key is not JSON");
  }
  if (typeof key !== "object" || key === null) {
    return refuse("the GCP service-account key is not a JSON object");
  }
  const k = key as Record<string, unknown>;
  if (k.type !== "service_account") {
    return refuse(
      "the GCP credentials are not a service-account key (its type is not service_account)",
    );
  }
  const field = (name: string): string => {
    const v = k[name];
    return typeof v === "string" && v !== ""
      ? v
      : refuse(`the GCP service-account key lacks ${name}`);
  };
  return {
    clientEmail: field("client_email"),
    privateKey: field("private_key"),
    privateKeyId: field("private_key_id"),
    projectId: field("project_id"),
  };
}

/** A PEM PKCS#8 private key as DER bytes. */
function derOf(pem: string): Uint8Array<ArrayBuffer> {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, "")
    .replace(/-----END PRIVATE KEY-----/, "")
    .replace(/\s+/g, "");
  try {
    return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  } catch {
    return refuse("the GCP service-account key's private_key can't be read");
  }
}

const utf8 = (s: string) => new TextEncoder().encode(s);

/** The signed JWT (RS256) a token request asserts. */
export async function signedAssertion(
  key: ServiceAccountKey,
  now: number,
  aud: string = TOKEN_URL,
): Promise<string> {
  let signer: CryptoKey;
  try {
    signer = await crypto.subtle.importKey(
      "pkcs8",
      derOf(key.privateKey),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch (e) {
    if (e instanceof FleetError) throw e;
    return refuse("the GCP service-account key's private_key can't be read");
  }
  const iat = Math.floor(now / 1000);
  const header = { alg: "RS256", typ: "JWT", kid: key.privateKeyId };
  const claims = {
    iss: key.clientEmail,
    scope: SCOPE,
    aud,
    iat,
    exp: iat + LIFETIME_S,
  };
  const input = `${base64url(utf8(JSON.stringify(header)))}.${base64url(
    utf8(JSON.stringify(claims)),
  )}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    signer,
    utf8(input),
  );
  return `${input}.${base64url(new Uint8Array(signature))}`;
}

/**
 * Tokens minted in this isolate, by a SHA-256 of the key text and the
 * endpoint: never written anywhere, so a miss is only another exchange.
 */
const cache = new Map<string, { token: string; expiresAt: number }>();

/** Drops every cached token (tests). */
export function resetTokenCache(): void {
  cache.clear();
}

/** Drops a token Google refused (a 401), so the next call mints another. */
export function forgetToken(token: string): void {
  for (const [id, entry] of cache) {
    if (entry.token === token) cache.delete(id);
  }
}

/** `ctx.endpoint` (tests, a stand-in) replaces every Google host. */
export function googleUrl(
  ctx: Pick<AdapterContext, "endpoint">,
  real: string,
): string {
  if (ctx.endpoint === undefined) return real;
  const u = new URL(real);
  return `${ctx.endpoint.replace(/\/+$/, "")}${u.pathname}${u.search}`;
}

/**
 * The token endpoint's error body is `{ error, error_description }`: the
 * `error` value is the code (`invalid_grant`, `unauthorized_client`, …).
 */
function tokenError(body: string): { code?: string; message?: string } {
  const o = JSON.parse(body) as Record<string, unknown>;
  const out: { code?: string; message?: string } = {};
  if (typeof o.error === "string") out.code = o.error;
  if (typeof o.error_description === "string") {
    out.message = o.error_description;
  }
  return out;
}

async function exchange(
  ctx: AdapterContext,
  key: ServiceAccountKey,
): Promise<{ token: string; expiresAt: number }> {
  // With a stand-in endpoint, the assertion's audience is the stand-in's
  // token URL, so a real key's assertion is worth nothing at Google.
  const tokenUrl = googleUrl(ctx, TOKEN_URL);
  const assertion = await signedAssertion(key, ctx.now, tokenUrl);
  const form = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion,
  });
  const res = await providerFetch(
    ctx,
    new Request(tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    }),
    { secrets: [assertion], parseError: tokenError },
  );
  let reply: Record<string, unknown>;
  try {
    reply = (await res.json()) as Record<string, unknown>;
  } catch {
    throw malformedReply("POST token: not JSON");
  }
  const token = reply?.access_token;
  if (typeof token !== "string" || token === "") {
    throw malformedReply("POST token: no access_token");
  }
  const expiresIn =
    typeof reply.expires_in === "number" && reply.expires_in > 0
      ? reply.expires_in
      : LIFETIME_S;
  return { token, expiresAt: ctx.now + expiresIn * 1000 };
}

/**
 * The bearer token and project for one adapter call. An access token is
 * used as given. A key's token comes from this isolate's cache, or from a
 * fresh exchange once it is within fifteen minutes of expiry. Credentials of
 * another shape are `CREDENTIALS`, before any request.
 */
export async function accessFor(ctx: AdapterContext): Promise<GcpAccess> {
  const c = ctx.credentials;
  if ("accessToken" in c) {
    return { token: c.accessToken, projectId: c.projectId };
  }
  if (!("serviceAccountKey" in c)) {
    return refuse(
      "this account's credentials are not a GCP service account; GCP takes a service-account key or an access token",
    );
  }
  const key = parseServiceAccountKey(c.serviceAccountKey);
  const projectId = c.projectId ?? key.projectId;
  const id = await sha256Hex(`${c.serviceAccountKey}\n${ctx.endpoint ?? ""}`);
  const hit = cache.get(id);
  if (hit !== undefined && ctx.now < hit.expiresAt - REFRESH_EARLY_MS) {
    return { token: hit.token, projectId };
  }
  const minted = await exchange(ctx, key);
  cache.set(id, minted);
  return { token: minted.token, projectId };
}
