import { describe, expect, test, vi } from "vitest";
import {
  defaultClassify,
  isProviderCallError,
  ProviderCallError,
} from "./classify.js";
import { credentialSecrets, providerFetch } from "./http.js";

const TOKEN = "tok_0123456789abcdef";
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);

function ctxFor(reply: Response | (() => never)) {
  const fetch = vi.fn(async (_req: RequestInfo | URL) =>
    typeof reply === "function" ? reply() : reply,
  );
  return {
    ctx: {
      fetch: fetch as unknown as typeof globalThis.fetch,
      credentials: { token: TOKEN },
      now: NOW,
    },
    fetch,
  };
}

async function thrown(p: Promise<unknown>): Promise<ProviderCallError> {
  try {
    await p;
  } catch (e) {
    if (isProviderCallError(e)) return e;
    throw e;
  }
  throw new Error("did not throw");
}

const req = () => new Request("https://api.example.test/v1/things");

describe("providerFetch", () => {
  test("returns a 2xx response, through the context's fetch", async () => {
    const { ctx, fetch } = ctxFor(new Response('{"ok":true}'));
    const globalFetch = vi.spyOn(globalThis, "fetch");
    const res = await providerFetch(ctx, req(), {});
    expect(await res.json()).toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledOnce();
    expect(globalFetch).not.toHaveBeenCalled();
    globalFetch.mockRestore();
  });

  test("a 429 with Retry-After: 3 is rateLimited, retryAfter 3", async () => {
    const { ctx } = ctxFor(
      new Response(
        '{"error":{"code":"rate_limit_exceeded","message":"slow"}}',
        {
          status: 429,
          headers: { "Retry-After": "3" },
        },
      ),
    );
    const e = await thrown(providerFetch(ctx, req(), {}));
    expect(defaultClassify(e)).toBe("rateLimited");
    expect(e.retryAfter).toBe(3);
    expect(e.status).toBe(429);
    expect(e.code).toBe("rate_limit_exceeded");
    expect(e.message).toBe("slow");
  });

  test("Retry-After as an HTTP date is seconds from now, rounded up", async () => {
    const at = new Date(NOW + 4500).toUTCString(); // whole seconds: 4 s later
    const { ctx } = ctxFor(
      new Response("", { status: 503, headers: { "Retry-After": at } }),
    );
    const e = await thrown(providerFetch(ctx, req(), {}));
    expect(e.retryAfter).toBe(4);
  });

  test("RateLimit-Reset as an epoch, on a 429", async () => {
    const { ctx } = ctxFor(
      new Response("{}", {
        status: 429,
        headers: { "RateLimit-Reset": String(NOW / 1000 + 30) },
      }),
    );
    expect((await thrown(providerFetch(ctx, req(), {}))).retryAfter).toBe(30);
  });

  test("X-RateLimit-Reset as delta seconds, on a 429", async () => {
    const { ctx } = ctxFor(
      new Response("{}", {
        status: 429,
        headers: { "X-RateLimit-Reset": "12" },
      }),
    );
    expect((await thrown(providerFetch(ctx, req(), {}))).retryAfter).toBe(12);
  });

  test("a reset header on another error is ignored unless the limit is spent", async () => {
    const plain = ctxFor(
      new Response("{}", {
        status: 500,
        headers: { "ratelimit-reset": String(NOW / 1000 + 3600) },
      }),
    );
    const e1 = await thrown(providerFetch(plain.ctx, req(), {}));
    expect("retryAfter" in e1).toBe(false);
    const spent = ctxFor(
      new Response("{}", {
        status: 403,
        headers: { "ratelimit-reset": "9", "ratelimit-remaining": "0" },
      }),
    );
    expect((await thrown(providerFetch(spent.ctx, req(), {}))).retryAfter).toBe(
      9,
    );
  });

  test("reads a top-level message and a bare error string", async () => {
    const a = ctxFor(
      new Response('{"id":"not_found","message":"gone"}', { status: 404 }),
    );
    expect((await thrown(providerFetch(a.ctx, req(), {}))).message).toBe(
      "gone",
    );
    const b = ctxFor(
      new Response('{"error":"bad plan","status":400}', { status: 400 }),
    );
    expect((await thrown(providerFetch(b.ctx, req(), {}))).message).toBe(
      "bad plan",
    );
  });

  test("reads Code and Message from an XML error reply", async () => {
    const { ctx } = ctxFor(
      new Response(
        "<Response><Errors><Error><Code>Busy.Thing</Code><Message>in use &amp; locked</Message></Error></Errors></Response>",
        { status: 400, headers: { "Content-Type": "text/xml" } },
      ),
    );
    const e = await thrown(providerFetch(ctx, req(), {}));
    expect(e.code).toBe("Busy.Thing");
    expect(e.message).toBe("in use & locked");
  });

  test("an adapter's parseError refines code and message", async () => {
    const { ctx } = ctxFor(
      new Response('{"errors":[{"reason":"nope"}]}', { status: 400 }),
    );
    const e = await thrown(
      providerFetch(ctx, req(), {
        parseError: (body) => ({
          code: "refined",
          message: JSON.parse(body).errors[0].reason,
        }),
      }),
    );
    expect([e.code, e.message]).toEqual(["refined", "nope"]);
  });

  test("an unparsed body becomes the message; none falls back to the status", async () => {
    const a = ctxFor(new Response("Bad Gateway", { status: 502 }));
    expect((await thrown(providerFetch(a.ctx, req(), {}))).message).toBe(
      "Bad Gateway",
    );
    const b = ctxFor(new Response(null, { status: 500 }));
    expect((await thrown(providerFetch(b.ctx, req(), {}))).message).toBe(
      "HTTP 500",
    );
  });

  test("the message is scrubbed of the credentials and the given secrets", async () => {
    const { ctx } = ctxFor(
      new Response(
        JSON.stringify({
          error: {
            code: "invalid",
            message: `token ${TOKEN} and ${btoa(TOKEN)} and script SCRIPT-SECRET-1`,
          },
        }),
        { status: 401 },
      ),
    );
    const e = await thrown(
      providerFetch(ctx, req(), { secrets: ["SCRIPT-SECRET-1"] }),
    );
    expect(e.message).not.toContain(TOKEN);
    expect(e.message).not.toContain(btoa(TOKEN).replace(/=+$/, ""));
    expect(e.message).not.toContain("SCRIPT-SECRET-1");
    expect(e.message).toContain("[redacted]");
  });

  test("the message is scrubbed of the context's endpoint and its path", async () => {
    const endpoint = "https://sim.example.com/k-7f3a9c2e-secret";
    const { ctx } = ctxFor(
      new Response(
        JSON.stringify({
          error: {
            code: "invalid",
            message: `no route ${endpoint}/servers (path /k-7f3a9c2e-secret/servers)`,
          },
        }),
        { status: 404 },
      ),
    );
    const e = await thrown(providerFetch({ ...ctx, endpoint }, req(), {}));
    expect(e.message).not.toContain("sim.example.com/k-7f3a9c2e");
    expect(e.message).not.toContain("k-7f3a9c2e-secret");
    expect(e.message).toContain("[redacted]");
  });

  test("a long message is truncated after scrubbing", async () => {
    const { ctx } = ctxFor(
      new Response(`${"x".repeat(995)}${TOKEN}${"y".repeat(100)}`, {
        status: 400,
      }),
    );
    const e = await thrown(providerFetch(ctx, req(), {}));
    expect(e.message.length).toBeLessThanOrEqual(1000);
    // Truncating first would have left the token's first 5 characters.
    expect(e.message).not.toContain(TOKEN.slice(0, 5));
  });

  test("a network failure is status 0, transient, scrubbed", async () => {
    const { ctx } = ctxFor(() => {
      throw new TypeError(`connect failed for ${TOKEN}`);
    });
    const e = await thrown(providerFetch(ctx, req(), {}));
    expect(e.status).toBe(0);
    expect(defaultClassify(e)).toBe("transient");
    expect(e.message).toBe("connect failed for [redacted]");
  });
});

describe("providerFetch hardening", () => {
  test("a parseError hook that throws keeps the common shapes: an HTML 502 stays transient", async () => {
    const { ctx } = ctxFor(
      new Response(`<html><body>502 Bad Gateway ${TOKEN}</body></html>`, {
        status: 502,
        headers: { "Content-Type": "text/html" },
      }),
    );
    const e = await thrown(
      providerFetch(ctx, req(), {
        parseError: (body) => JSON.parse(body),
      }),
    );
    expect(e).toBeInstanceOf(ProviderCallError);
    expect(e.status).toBe(502);
    expect(defaultClassify(e)).toBe("transient");
    expect(e.message).not.toContain(TOKEN);
    expect(e.message).toContain("[redacted]");
  });

  test("only the fields parseError defines override the common shapes", async () => {
    const { ctx } = ctxFor(
      new Response('{"error":{"code":"c1","message":"kept"}}', { status: 400 }),
    );
    const e = await thrown(
      providerFetch(ctx, req(), {
        parseError: () => ({ code: "refined", message: undefined }),
      }),
    );
    expect([e.code, e.message]).toEqual(["refined", "kept"]);
  });

  test("a top-level code or id is the code", async () => {
    const a = ctxFor(
      new Response('{"id":"not_found","message":"gone"}', { status: 404 }),
    );
    expect((await thrown(providerFetch(a.ctx, req()))).code).toBe("not_found");
    const b = ctxFor(
      new Response('{"code":"top","id":"ignored","message":"m"}', {
        status: 400,
      }),
    );
    expect((await thrown(providerFetch(b.ctx, req()))).code).toBe("top");
  });
});

describe("credentialSecrets", () => {
  test("every credential string", () => {
    expect(credentialSecrets({ token: "a" })).toEqual(["a"]);
    expect(
      credentialSecrets({
        accessKeyId: "k",
        secretAccessKey: "s",
        sessionToken: "t",
      }),
    ).toEqual(["k", "s", "t"]);
  });
});
