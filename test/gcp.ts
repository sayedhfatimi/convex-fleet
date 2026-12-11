/**
 * A stub `fetch` for the GCP adapter's tests: it serves a script of
 * expected requests in order, asserting each one's method, path, query,
 * body and bearer token, and replies with a fixture
 * (`test/fixtures/gcp/<name>.json`) or an object.
 */
import { afterEach, expect } from "vitest";
import type { AdapterContext } from "../src/providers/types.js";

const fixtures = import.meta.glob<unknown>("./fixtures/gcp/*.json", {
  eager: true,
  import: "default",
});

/** A fixture, cloned. */
export function fx(name: string): unknown {
  const f = fixtures[`./fixtures/gcp/${name}.json`];
  if (f === undefined) throw new Error(`no fixture ${name}`);
  return structuredClone(f);
}

export const PROJECT = "proj-1";
export const ACCESS_TOKEN = "ya29.gcp-test-token-0123456789";
export const COMPUTE = "https://compute.googleapis.com/compute/v1";
export const NOW = Date.parse("2026-12-11T12:00:00Z");

export type Expected = {
  method: string;
  /**
   * The path after `/compute/v1/projects/<project>/` (`zones/z/instances`),
   * or a full path starting with `/` (another project's, the billing API).
   */
  path: string;
  /**
   * The Google host the request goes to (`cloudbilling.googleapis.com`);
   * absent: Compute Engine's. Ignored with an `endpoint`, which replaces
   * every Google host.
   */
  host?: string;
  query?: Record<string, string>;
  body?: unknown;
  status?: number;
  /** A fixture name, or a reply object; absent: `{}`. */
  reply?: string | object;
  headers?: Record<string, string>;
};

/** Every stub made by the current test; each is checked when it ends. */
const live: { done(): void }[] = [];
afterEach(() => {
  for (const s of live.splice(0)) s.done();
});

export type Stub = {
  ctx: AdapterContext;
  warnings: string[];
  /** Requests still expected. */
  left(): number;
};

/** A context with an access token whose `fetch` serves `script` in order. */
export function stub(
  script: Expected[],
  over: Partial<AdapterContext> = {},
): Stub {
  const queue = [...script];
  const warnings: string[] = [];
  const failures: unknown[] = [];
  const baseOf = (host = "compute.googleapis.com") =>
    (over.endpoint ?? `https://${host}`).replace(/\/+$/, "");
  const serve = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const next = queue.shift();
    if (next === undefined) {
      throw new Error(`unexpected request ${req.method} ${url.pathname}`);
    }
    const want = next.path.startsWith("/")
      ? next.path
      : `/compute/v1/projects/${PROJECT}/${next.path}`;
    const base = baseOf(next.host);
    expect(`${url.origin}${url.pathname}`.startsWith(base)).toBe(true);
    const path = `${url.origin}${url.pathname}`.slice(base.length);
    expect(req.headers.get("authorization")).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(`${req.method} ${path}`).toBe(`${next.method} ${want}`);
    expect(Object.fromEntries(url.searchParams)).toEqual(next.query ?? {});
    const text = await req.text();
    if (next.body === undefined) {
      expect(text).toBe("");
    } else {
      expect(req.headers.get("content-type")).toBe("application/json");
      expect(JSON.parse(text)).toEqual(next.body);
    }
    const reply =
      typeof next.reply === "string" ? fx(next.reply) : (next.reply ?? {});
    return new Response(JSON.stringify(reply), {
      status: next.status ?? 200,
      headers: { "content-type": "application/json", ...next.headers },
    });
  };
  const ctx: AdapterContext = {
    credentials: { accessToken: ACCESS_TOKEN, projectId: PROJECT },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      try {
        return await serve(input, init);
      } catch (e) {
        failures.push(e);
        throw e;
      }
    }) as typeof fetch,
    now: NOW,
    warn: (m) => warnings.push(m),
    ...over,
  };
  live.push({
    done() {
      if (failures.length > 0) throw failures[0];
      expect(
        queue.map((q) => `${q.method} ${q.path}`),
        "requests the test expected but never saw",
      ).toEqual([]);
    },
  });
  return { ctx, warnings, left: () => queue.length };
}

/** A Google JSON error body, as `{ error: { code, message, errors, status, details } }`. */
export function googleError(
  code: number,
  reason: string,
  message: string,
  extra: Record<string, unknown> = {},
): object {
  return {
    error: {
      code,
      message,
      errors: [{ message, domain: "global", reason }],
      ...extra,
    },
  };
}

/** A `DONE` operation, as an insert, delete or action replies (`compute#operation`). */
export function doneOp(
  scope: { zone?: string; region?: string },
  name = "operation-1733918400000-abc",
  extra: Record<string, unknown> = {},
): object {
  const at = (s: string) => `${COMPUTE}/projects/${PROJECT}/${s}`;
  return {
    kind: "compute#operation",
    id: "4567890123456789012",
    name,
    ...(scope.zone ? { zone: at(`zones/${scope.zone}`) } : {}),
    ...(scope.region ? { region: at(`regions/${scope.region}`) } : {}),
    operationType: "insert",
    status: "DONE",
    progress: 100,
    selfLink: at(
      scope.zone
        ? `zones/${scope.zone}/operations/${name}`
        : scope.region
          ? `regions/${scope.region}/operations/${name}`
          : `global/operations/${name}`,
    ),
    ...extra,
  };
}
