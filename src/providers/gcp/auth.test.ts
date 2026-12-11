/**
 * The GCP adapter's access tokens over a stub `fetch`: the service-account
 * JWT, its exchange at the OAuth token endpoint, and the per-isolate cache.
 * Keys are generated at test time (no private key is in the repo). The
 * request and reply shapes are Google's documented ones ("Using OAuth 2.0
 * for Server to Server Applications", HTTP/REST, read 2026-12-11): the
 * header and claims, the form body, the `access_token`/`expires_in`/
 * `token_type` reply, and the `error`/`error_description` pairs. UNVERIFIED
 * against a live reply until the recording run.
 */
import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { isProviderCallError } from "../../shared/classify.js";
import { FleetError } from "../../shared/types.js";
import type { AdapterContext } from "../types.js";
import {
  accessFor,
  forgetToken,
  parseServiceAccountKey,
  resetTokenCache,
  SCOPE,
  TOKEN_URL,
} from "./auth.js";
import { classify } from "./errors.js";

let keyText: string;
let otherKeyText: string;
let publicKey: CryptoKey;
const EMAIL = "fleet@proj-1.iam.gserviceaccount.com";
const NOW = Date.parse("2026-12-11T12:00:00Z");

function pem(der: ArrayBuffer): string {
  const b64 = btoa(String.fromCharCode(...new Uint8Array(der)));
  return `-----BEGIN PRIVATE KEY-----\n${b64.match(/.{1,64}/g)?.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  publicKey = pair.publicKey;
  keyText = JSON.stringify({
    type: "service_account",
    project_id: "proj-1",
    private_key_id: "kid0123",
    private_key: pem(await crypto.subtle.exportKey("pkcs8", pair.privateKey)),
    client_email: EMAIL,
    client_id: "1234567890",
    token_uri: TOKEN_URL,
  });
  const other = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign"],
  );
  otherKeyText = JSON.stringify({
    ...JSON.parse(keyText),
    private_key_id: "kid9999",
    private_key: pem(await crypto.subtle.exportKey("pkcs8", other.privateKey)),
  });
});
beforeEach(() => resetTokenCache());

const unb64 = (s: string) =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
    c.charCodeAt(0),
  );
const json = (s: string) => JSON.parse(new TextDecoder().decode(unb64(s)));

type Reply = { status?: number; body: unknown };

/** A context whose `fetch` answers the token endpoint with `replies`, in order. */
function ctxWith(
  replies: Reply[],
  over: Partial<AdapterContext> = {},
): { ctx: AdapterContext; bodies: URLSearchParams[]; urls: string[] } {
  const bodies: URLSearchParams[] = [];
  const urls: string[] = [];
  const queue = [...replies];
  const ctx: AdapterContext = {
    credentials: { serviceAccountKey: keyText },
    now: NOW,
    warn: () => {},
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      urls.push(req.url);
      expect(req.method).toBe("POST");
      expect(req.headers.get("content-type")).toBe(
        "application/x-www-form-urlencoded",
      );
      bodies.push(new URLSearchParams(await req.text()));
      const next = queue.shift();
      if (next === undefined) throw new Error("unexpected token request");
      return new Response(JSON.stringify(next.body), {
        status: next.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
    ...over,
  };
  return { ctx, bodies, urls };
}

const TOKEN_REPLY = {
  access_token: "ya29.test-access-token-0001",
  expires_in: 3600,
  token_type: "Bearer",
};

describe("the service-account key", () => {
  test("parses the fields the exchange needs", () => {
    expect(parseServiceAccountKey(keyText)).toMatchObject({
      clientEmail: EMAIL,
      privateKeyId: "kid0123",
      projectId: "proj-1",
    });
  });

  for (const [what, text] of [
    ["not JSON", "{oops"],
    ["not a service account", JSON.stringify({ type: "authorized_user" })],
    [
      "missing client_email",
      JSON.stringify({ type: "service_account", private_key: "x" }),
    ],
  ] as const) {
    test(`a key ${what} is CREDENTIALS, its text never in the message`, () => {
      let thrown: unknown;
      try {
        parseServiceAccountKey(text);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(FleetError);
      expect((thrown as FleetError).data.code).toBe("CREDENTIALS");
      expect((thrown as FleetError).message).not.toContain(text);
    });
  }
});

describe("accessFor", () => {
  test("an access token is used as given, with its project", async () => {
    const { ctx, urls } = ctxWith([], {
      credentials: { accessToken: "ya29.mine", projectId: "proj-9" },
    });
    expect(await accessFor(ctx)).toEqual({
      token: "ya29.mine",
      projectId: "proj-9",
    });
    expect(urls).toEqual([]);
  });

  test("a token or AWS keys are CREDENTIALS before any request", async () => {
    for (const credentials of [
      { token: "t" },
      { accessKeyId: "k", secretAccessKey: "s" },
    ]) {
      const { ctx, urls } = ctxWith([], { credentials });
      await expect(accessFor(ctx)).rejects.toMatchObject({
        data: { code: "CREDENTIALS" },
      });
      expect(urls).toEqual([]);
    }
  });

  test("a key signs an RS256 JWT and exchanges it for a token", async () => {
    const { ctx, bodies, urls } = ctxWith([{ body: TOKEN_REPLY }]);
    expect(await accessFor(ctx)).toEqual({
      token: TOKEN_REPLY.access_token,
      projectId: "proj-1",
    });
    expect(urls).toEqual([TOKEN_URL]);
    const form = bodies[0] as URLSearchParams;
    expect(form.get("grant_type")).toBe(
      "urn:ietf:params:oauth:grant-type:jwt-bearer",
    );
    const [h, c, s] = (form.get("assertion") ?? "").split(".") as [
      string,
      string,
      string,
    ];
    expect(json(h)).toEqual({ alg: "RS256", typ: "JWT", kid: "kid0123" });
    const iat = Math.floor(NOW / 1000);
    expect(json(c)).toEqual({
      iss: EMAIL,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat,
      exp: iat + 3600,
    });
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      publicKey,
      unb64(s),
      new TextEncoder().encode(`${h}.${c}`),
    );
    expect(ok).toBe(true);
  });

  test("a key's projectId overrides its project_id", async () => {
    const { ctx } = ctxWith([{ body: TOKEN_REPLY }], {
      credentials: { serviceAccountKey: keyText, projectId: "proj-other" },
    });
    expect((await accessFor(ctx)).projectId).toBe("proj-other");
  });

  test("the token is cached until fifteen minutes before it expires", async () => {
    const first = ctxWith([
      { body: TOKEN_REPLY },
      { body: { ...TOKEN_REPLY, access_token: "ya29.second" } },
    ]);
    await accessFor(first.ctx);
    // A later call within the hour: no request.
    const later = { ...first.ctx, now: NOW + 44 * 60_000 };
    expect((await accessFor(later)).token).toBe(TOKEN_REPLY.access_token);
    expect(first.urls).toHaveLength(1);
    // Within fifteen minutes of expiry: a fresh exchange.
    const late = { ...first.ctx, now: NOW + 45 * 60_000 };
    expect((await accessFor(late)).token).toBe("ya29.second");
    expect(first.urls).toHaveLength(2);
  });

  test("the cache is per key and per endpoint", async () => {
    const a = ctxWith([{ body: TOKEN_REPLY }]);
    await accessFor(a.ctx);
    const b = ctxWith([{ body: TOKEN_REPLY }], {
      endpoint: "http://127.0.0.1:9999/fake",
    });
    await accessFor(b.ctx);
    expect(b.urls).toEqual(["http://127.0.0.1:9999/fake/token"]);
    // With an endpoint, the assertion's audience is the stand-in's, so it
    // is worth nothing at Google.
    const claims = (b.bodies[0]?.get("assertion") ?? "").split(".")[1] ?? "";
    expect(json(claims).aud).toBe("http://127.0.0.1:9999/fake/token");
    const c = ctxWith([{ body: { ...TOKEN_REPLY, access_token: "ya29.c" } }], {
      credentials: { serviceAccountKey: otherKeyText },
    });
    expect((await accessFor(c.ctx)).token).toBe("ya29.c");
  });

  test("forgetToken drops a token Google refused", async () => {
    const s = ctxWith([
      { body: TOKEN_REPLY },
      { body: { ...TOKEN_REPLY, access_token: "ya29.after" } },
    ]);
    await accessFor(s.ctx);
    forgetToken(TOKEN_REPLY.access_token);
    expect((await accessFor(s.ctx)).token).toBe("ya29.after");
  });

  test("an error echoing the assertion or the key is scrubbed of both", async () => {
    const { ctx, bodies } = ctxWith([
      {
        status: 400,
        body: { error: "invalid_grant", error_description: "PLACEHOLDER" },
      },
    ]);
    // The stub can't know the assertion before it is sent: echo it back.
    const fetch = ctx.fetch;
    ctx.fetch = (async (...a: Parameters<typeof fetch>) => {
      const res = await fetch(...a);
      const assertion = bodies[0]?.get("assertion") ?? "";
      const pk = JSON.parse(keyText).private_key as string;
      return new Response(
        JSON.stringify({
          error: "invalid_grant",
          error_description: `bad ${assertion} for ${pk} in ${keyText}`,
        }),
        { status: res.status },
      );
    }) as typeof fetch;
    const e = (await accessFor(ctx).catch((x: unknown) => x)) as Error;
    expect(e.message).toContain("bad ");
    expect(e.message).not.toContain(bodies[0]?.get("assertion") ?? "?");
    expect(e.message).not.toContain("BEGIN PRIVATE KEY");
  });

  test("invalid_grant and unauthorized_client are credentials, scrubbed", async () => {
    for (const error of ["invalid_grant", "unauthorized_client"]) {
      resetTokenCache();
      const { ctx, bodies } = ctxWith([
        {
          status: 400,
          body: { error, error_description: "Invalid JWT Signature." },
        },
      ]);
      let thrown: unknown;
      try {
        await accessFor(ctx);
      } catch (e) {
        thrown = e;
      }
      expect(isProviderCallError(thrown)).toBe(true);
      if (!isProviderCallError(thrown)) return;
      expect(thrown.code).toBe(error);
      expect(classify(thrown)).toBe("credentials");
      const assertion = bodies[0]?.get("assertion") ?? "";
      expect(thrown.message).not.toContain(assertion);
    }
  });

  test("a reply without an access token is a malformed reply", async () => {
    const { ctx } = ctxWith([{ body: { token_type: "Bearer" } }]);
    await expect(accessFor(ctx)).rejects.toMatchObject({
      status: 0,
      code: "malformed_reply",
    });
  });

  test("a private key that can't be read is CREDENTIALS, never echoed", async () => {
    const bad = JSON.stringify({
      ...JSON.parse(keyText),
      private_key:
        "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n",
    });
    const { ctx, urls } = ctxWith([], {
      credentials: { serviceAccountKey: bad },
    });
    const e = await accessFor(ctx).catch((x: unknown) => x);
    expect((e as FleetError).data?.code).toBe("CREDENTIALS");
    expect((e as FleetError).message).not.toContain("AAAA");
    expect(urls).toEqual([]);
  });
});
