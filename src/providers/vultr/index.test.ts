// Fixtures (test/fixtures/vultr/), each a documented reply. Source: the
// Vultr API v2 OpenAPI spec embedded in https://www.vultr.com/api/ (read
// 2026-12-10 through a browser; the site refuses plain fetches), the response
// example of the operation named. Adaptations, per test/fixtures/README.md:
// - the fleet's carriers replace example tags, labels, names and descriptions
//   (`convex-fleet-fleet:dev` / `convex-fleet-token:abcdefgh234567qz` tags;
//   `<name>-cf-dev-abcdefgh234567qz` text; `prod`/`bbcdefgh234567qz` in the
//   `.foreign` cases);
// - createInstance.json: create-instance (202), label "web";
// - getInstance*.json: get-instance; `.stopped` sets `power_status` stopped and
//   a `firewall_group_id` (both documented fields);
// - listInstances.json: list-instances as documented; `.byToken` the same
//   instance with carrier tags and `next: ""`;
// - updateInstance.json: update-instance (202);
// - createReservedIp/getReservedIp/listReservedIps.json: create-reserved-ip,
//   get-reserved-ip, list-reserved-ips;
// - createFirewallGroup/getFirewallGroup/listFirewallGroups.json and
//   createFirewallGroupRule/listFirewallGroupRules.json: the firewall
//   operations;
// - createSshKey/getSshKey/listSshKeys.json: the SSH key operations
//   (`getSshKey.foreign`: another fleet's carrier in the name);
// - createSnapshot/getSnapshot/listSnapshots.json: the snapshot operations
//   (`getSnapshot.foreign`: another fleet's carrier in the description);
// - listRegions, listPlans, listAvailablePlansRegion, listOs.json: as
//   documented.
// Error replies: the spec documents only that every 4xx body is JSON with an
// `error` attribute; `status` beside it is the official govultr client's
// `ErrorResponse`. The messages are field evidence (the audit), not docs:
// `deleteInstance.locked` ("Server is currently locked", 500),
// `getInstance.unauthorizedIp` ("Unauthorized IP address", 401),
// `createInstance.invalidPlan` ("Invalid plan chosen.", 400).
import { describe, expect, test, vi } from "vitest";
import {
  isProviderCallError,
  type ProviderHttpError,
} from "../../shared/classify.js";
import { FleetError } from "../../shared/types.js";
import { deleteOwned } from "../guard.js";
import type { AdapterContext, FleetAdapter } from "../types.js";
import { ruleBodies } from "./firewalls.js";
import {
  createVultrAdapter,
  VULTR_CAPABILITIES,
  vultrAdapter,
} from "./index.js";

const FIXTURES = import.meta.glob<string>(
  "../../../test/fixtures/vultr/*.json",
  {
    query: "?raw",
    import: "default",
    eager: true,
  },
);

function fixture(name: string): string {
  const text = FIXTURES[`../../../test/fixtures/vultr/${name}.json`];
  if (text === undefined) throw new Error(`no fixture ${name}`);
  return text;
}

const TOKEN = "vultr-test-token-0123456789";
const BASE = "https://api.vultr.com/v2";
const FLEET = "dev";
const ROW = "abcdefgh234567qz";
const CARRIER_TAGS = [
  "convex-fleet-fleet:dev",
  "convex-fleet-token:abcdefgh234567qz",
];
const INSTANCE = "cb676a46-66fd-4dfb-b839-443f2e6c0b60";

type Step = {
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  status?: number;
  fixture?: string;
  json?: unknown;
  headers?: Record<string, string>;
};

/**
 * A stub `fetch` serving a script of replies in order. Each request is
 * checked against its step (method, URL, query, JSON body, the bearer
 * token); a mismatch is recorded and surfaces in `done()` (an error thrown
 * inside `fetch` would only become a status-0 provider error).
 */
function stub(steps: Step[]) {
  const queue = [...steps];
  const errors: unknown[] = [];
  const requests: { method: string; path: string; body?: unknown }[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const text = await req.text();
    const body = text === "" ? undefined : JSON.parse(text);
    requests.push({ method: req.method, path: url.pathname, body });
    const step = queue.shift();
    try {
      if (step === undefined) {
        throw new Error(
          `unexpected ${req.method} ${url.pathname}${url.search}`,
        );
      }
      expect(req.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(`${req.method} ${url.origin}${url.pathname}`).toBe(
        `${step.method} ${BASE}${step.path}`,
      );
      expect(Object.fromEntries(url.searchParams)).toEqual(step.query ?? {});
      expect(body).toEqual(step.body);
      if (body !== undefined) {
        expect(req.headers.get("content-type")).toBe("application/json");
      }
    } catch (e) {
      errors.push(e);
      throw e;
    }
    const status = step.status ?? 200;
    const payload =
      step.fixture !== undefined
        ? fixture(step.fixture)
        : step.json !== undefined
          ? JSON.stringify(step.json)
          : null;
    return new Response(status === 204 ? null : payload, {
      status,
      headers: { "content-type": "application/json", ...step.headers },
    });
  }) as typeof globalThis.fetch;
  return {
    fetch: fetchStub,
    requests,
    done() {
      if (errors.length > 0) throw errors[0];
      expect(queue).toEqual([]);
    },
  };
}

function context(
  s: { fetch: typeof fetch },
  warn: (m: string) => void = () => {},
): AdapterContext {
  return {
    credentials: { token: TOKEN },
    fetch: s.fetch,
    now: 1_700_000_000_000,
    warn,
  };
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

async function fleetCode(p: Promise<unknown>): Promise<string> {
  const e = await caught(p);
  if (!(e instanceof FleetError)) throw e;
  return e.data.code;
}

function group<T>(g: T | undefined): T {
  if (g === undefined) throw new Error("group missing");
  return g;
}

const ips = group(vultrAdapter.reservedIps);
const firewalls = group(vultrAdapter.firewalls);
const keys = group(vultrAdapter.sshKeys);
const images = group(vultrAdapter.images);

const baseCreate = {
  name: "web",
  location: "ewr",
  serverType: "vc2-1c-1gb",
  image: "2284",
  firewallIds: [] as string[],
  sshKeys: { providerIds: [] as string[], inline: [] as string[] },
  fleetId: FLEET,
  token: ROW,
};

// ---------------------------------------------------------------------------
// Capabilities and classification
// ---------------------------------------------------------------------------

describe("capabilities", () => {
  test("declares the audit's Vultr facts", () => {
    expect(vultrAdapter.provider).toBe("vultr");
    expect(vultrAdapter.capabilities).toEqual(VULTR_CAPABILITIES);
    expect(VULTR_CAPABILITIES).toEqual({
      reservedIps: { attach: "afterReady", pinsLocation: true },
      scope: { firewall: "account", sshKey: "account" },
      firewalls: {
        attach: "atCreate",
        outbound: false,
        denyAllOutbound: false,
      },
      sshKeys: "object",
      images: { regional: false, copy: false, snapshotReboots: false },
      power: true,
      stock: true,
      quotas: false,
      prices: "complete",
      bootScript: { encoding: "base64", maxBytes: 65536, gate: "none" },
      carriers: {
        server: "tags",
        reservedIp: "name",
        firewall: "description",
        sshKey: "name",
        image: "description",
      },
      failover: { capacity: true, quota: false },
    });
  });

  test("offers no image copy and no quotas", () => {
    expect(images.copy).toBeUndefined();
    expect(vultrAdapter.catalog.quotas).toBeUndefined();
  });
});

describe("classify", () => {
  const cases: [string, ProviderHttpError, string][] = [
    [
      "401 unauthorized IP",
      { status: 401, message: "Unauthorized IP address" },
      "credentials",
    ],
    ["401", { status: 401, message: "Invalid API token." }, "credentials"],
    ["403", { status: 403, message: "Forbidden" }, "credentials"],
    ["404", { status: 404, message: "Not found" }, "notFound"],
    ["409 (delete while busy)", { status: 409, message: "Conflict" }, "busy"],
    [
      "400 another server still holds the IP (any prefix)",
      {
        status: 400,
        message: "Floating IPv4 address is already attached to another server",
      },
      "busy",
    ],
    [
      "500 locked",
      { status: 500, message: "Server is currently locked" },
      "busy",
    ],
    [
      "503 LOCKED, any case",
      { status: 503, message: "Unable to destroy: LOCKED" },
      "busy",
    ],
    [
      "500 other",
      { status: 500, message: "Internal Server Error" },
      "transient",
    ],
    ["429", { status: 429, message: "Rate limit reached" }, "rateLimited"],
    [
      "400 invalid plan (no capacity matcher yet)",
      { status: 400, message: "Invalid plan chosen." },
      "validation",
    ],
    [
      "400 locked is not a 5xx",
      { status: 400, message: "locked" },
      "validation",
    ],
    ["0 no reply", { status: 0, message: "socket hang up" }, "transient"],
    [
      "a prototype key as a code",
      { status: 400, code: "constructor", message: "x" },
      "validation",
    ],
  ];
  test.each(cases)("%s", (_name, e, cls) => {
    expect(vultrAdapter.classify(e)).toBe(cls);
  });

  test("a refusal other than the recorded plan message is neither capacity nor quota", () => {
    for (const status of [400, 403, 404, 409, 412, 422, 429, 500, 503]) {
      for (const message of [
        "Invalid plan chosen.",
        "quota",
        "capacity",
        "limit reached",
      ]) {
        expect(["capacity", "quota"]).not.toContain(
          vultrAdapter.classify({ status, message }),
        );
      }
    }
  });

  test("an allowlist 401 keeps its message, so the README note can match it", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/instances/x",
        status: 401,
        fixture: "getInstance.unauthorizedIp",
      },
    ]);
    const e = await caught(vultrAdapter.servers.get(context(s), "x"));
    s.done();
    if (!isProviderCallError(e)) throw e;
    expect(e.status).toBe(401);
    expect(e.message).toBe("Unauthorized IP address");
    expect(vultrAdapter.classify(e)).toBe("credentials");
  });

  test("a locked delete is busy", async () => {
    const s = stub([
      {
        method: "DELETE",
        path: `/instances/${INSTANCE}`,
        status: 500,
        fixture: "deleteInstance.locked",
      },
    ]);
    const e = await caught(vultrAdapter.servers.delete(context(s), INSTANCE));
    s.done();
    if (!isProviderCallError(e)) throw e;
    expect(vultrAdapter.classify(e)).toBe("busy");
  });

  // Recorded live (Task 19): a plan offered elsewhere but not in this
  // region. Capacity: a region create moves to its next candidate.
  test("a plan not offered in the region is capacity", () => {
    const body = JSON.parse(fixture("createInstance.planUnavailable")) as {
      error: string;
      status: number;
    };
    expect(
      vultrAdapter.classify({ status: body.status, message: body.error }),
    ).toBe("capacity");
  });

  test("the plan matcher is anchored: other text around it stays validation", () => {
    for (const message of [
      "Invalid request: plan is not available in the selected region for this OS",
      "plan is not available in the selected region unless a VPC is attached",
    ]) {
      expect(vultrAdapter.classify({ status: 400, message })).toBe(
        "validation",
      );
    }
  });

  // Recorded live (Task 19): a delete sent while the instance is still
  // being made answers 409 for about 35 s; busy, so the delete retries.
  test("a recorded 409 locked delete is busy", () => {
    const body = JSON.parse(fixture("deleteInstance.locked409")) as {
      error: string;
      status: number;
    };
    expect(
      vultrAdapter.classify({ status: body.status, message: body.error }),
    ).toBe("busy");
  });

  test("an invalid plan is validation", async () => {
    const s = stub([
      {
        method: "POST",
        path: "/instances",
        status: 400,
        fixture: "createInstance.invalidPlan",
        body: {
          region: "ewr",
          plan: "vc2-1c-1gb",
          label: "web",
          os_id: 2284,
          tags: CARRIER_TAGS,
        },
      },
    ]);
    const e = await caught(vultrAdapter.servers.create(context(s), baseCreate));
    s.done();
    if (!isProviderCallError(e)) throw e;
    expect(e.message).toBe("Invalid plan chosen.");
    expect(vultrAdapter.classify(e)).toBe("validation");
  });

  test("a 429 is rateLimited with its Retry-After", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/instances/x",
        status: 429,
        json: { error: "Rate limit reached", status: 429 },
        headers: { "retry-after": "2" },
      },
    ]);
    const e = await caught(vultrAdapter.servers.get(context(s), "x"));
    s.done();
    if (!isProviderCallError(e)) throw e;
    expect(e.retryAfter).toBe(2);
    expect(vultrAdapter.classify(e)).toBe("rateLimited");
  });

  test("the token never appears in an error", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/instances/x",
        status: 400,
        json: { error: `bad token ${TOKEN}`, status: 400 },
      },
    ]);
    const e = await caught(vultrAdapter.servers.get(context(s), "x"));
    s.done();
    expect(String((e as Error).message)).not.toContain(TOKEN);
  });
});

describe("requests", () => {
  test("refuse key-pair credentials before any request", async () => {
    const s = stub([]);
    const ctx = {
      ...context(s),
      credentials: { accessKeyId: "a", secretAccessKey: "b" },
    };
    expect(await fleetCode(vultrAdapter.servers.get(ctx, "x"))).toBe(
      "CREDENTIALS",
    );
    s.done();
    expect(s.requests).toEqual([]);
  });

  test("go to ctx.endpoint when set", async () => {
    const seen: string[] = [];
    const ctx: AdapterContext = {
      credentials: { token: TOKEN },
      now: 0,
      warn: () => {},
      fetch: (async (input: RequestInfo | URL) => {
        seen.push(input instanceof Request ? input.url : String(input));
        return new Response(fixture("getInstance"), { status: 200 });
      }) as typeof fetch,
      endpoint: "http://127.0.0.1:9999/v2",
    };
    await vultrAdapter.servers.get(ctx, INSTANCE);
    expect(seen).toEqual([`http://127.0.0.1:9999/v2/instances/${INSTANCE}`]);
  });
});

// ---------------------------------------------------------------------------
// Servers
// ---------------------------------------------------------------------------

describe("servers", () => {
  test("create sends the carrier tags and every documented field", async () => {
    const script = "#!/bin/sh\necho héllo\n";
    const s = stub([
      {
        method: "POST",
        path: "/instances",
        status: 202,
        fixture: "createInstance",
        body: {
          region: "ewr",
          plan: "vc2-1c-1gb",
          label: "web",
          os_id: 2284,
          tags: CARRIER_TAGS,
          sshkey_id: ["key-1", "key-2"],
          firewall_group_id: "fw-1",
          user_data: btoa(
            String.fromCharCode(...new TextEncoder().encode(script)),
          ),
        },
      },
    ]);
    const server = await vultrAdapter.servers.create(context(s), {
      ...baseCreate,
      bootScript: script,
      firewallIds: ["fw-1"],
      sshKeys: { providerIds: ["key-1", "key-2"], inline: [] },
    });
    s.done();
    expect(server).toEqual({
      providerId: "4f0f12e5-1f84-404f-aa84-85f431ea5ec2",
      name: "web",
      location: "ewr",
      serverType: "vc2-1c-1gb",
      state: "pending",
      carrier: { fleetId: FLEET, token: ROW },
      tags: CARRIER_TAGS,
      createdAt: Date.parse("2021-09-14T13:22:20+00:00"),
    });
    // The default password in the reply is never surfaced.
    expect(JSON.stringify(server)).not.toContain("v5{Fkvb");
  });

  test("create from a snapshot sends snapshot_id and omits what is empty", async () => {
    const s = stub([
      {
        method: "POST",
        path: "/instances",
        status: 202,
        fixture: "createInstance",
        body: {
          region: "ewr",
          plan: "vc2-1c-1gb",
          label: "web",
          snapshot_id: "cb676a46-66fd-4dfb-b839-443f2e6c0b60",
          tags: CARRIER_TAGS,
        },
      },
    ]);
    await vultrAdapter.servers.create(context(s), {
      ...baseCreate,
      image: "cb676a46-66fd-4dfb-b839-443f2e6c0b60",
    });
    s.done();
  });

  test("a boot script above the limit is refused before any request", async () => {
    const s = stub([]);
    const code = await fleetCode(
      vultrAdapter.servers.create(context(s), {
        ...baseCreate,
        bootScript: "x".repeat(65537),
      }),
    );
    expect(code).toBe("BOOT_SCRIPT_TOO_LARGE");
    s.done();
    expect(s.requests).toEqual([]);
  });

  test("a boot script at the limit is sent", async () => {
    const script = "x".repeat(65536);
    const s = stub([
      {
        method: "POST",
        path: "/instances",
        status: 202,
        fixture: "createInstance",
        body: {
          region: "ewr",
          plan: "vc2-1c-1gb",
          label: "web",
          os_id: 2284,
          tags: CARRIER_TAGS,
          user_data: btoa(script),
        },
      },
    ]);
    await vultrAdapter.servers.create(context(s), {
      ...baseCreate,
      bootScript: script,
    });
    s.done();
  });

  test("refuses what Vultr cannot do, before any request", async () => {
    const s = stub([]);
    const ctx = context(s);
    const ip = {
      providerId: "ip-1",
      ip: "192.0.2.123",
      location: "ewr",
      carrier: { fleetId: FLEET, token: ROW },
    };
    const e = await caught(
      vultrAdapter.servers.create(ctx, { ...baseCreate, reservedIp: ip }),
    );
    expect(e).toBeInstanceOf(FleetError);
    expect((e as FleetError).data).toMatchObject({
      code: "CAPABILITY",
      capability: "reservedIps.attach atCreate",
    });
    expect(
      await fleetCode(
        vultrAdapter.servers.create(ctx, {
          ...baseCreate,
          firewallIds: ["a", "b"],
        }),
      ),
    ).toBe("VALIDATION");
    expect(
      await fleetCode(
        vultrAdapter.servers.create(ctx, {
          ...baseCreate,
          sshKeys: { providerIds: [], inline: ["ssh-ed25519 AAAA"] },
        }),
      ),
    ).toBe("CAPABILITY");
    expect(
      await fleetCode(
        vultrAdapter.servers.create(ctx, { ...baseCreate, token: "BAD" }),
      ),
    ).toBe("VALIDATION");
    s.done();
    expect(s.requests).toEqual([]);
  });

  test("with attach atCreate declared, the reserved IP goes in the create call (Task 19 flag)", async () => {
    const adapter = createVultrAdapter({
      capabilities: {
        ...VULTR_CAPABILITIES,
        reservedIps: { attach: "atCreate", pinsLocation: true },
      },
    });
    const s = stub([
      {
        method: "POST",
        path: "/instances",
        status: 202,
        fixture: "createInstance",
        body: {
          region: "ewr",
          plan: "vc2-1c-1gb",
          label: "web",
          os_id: 2284,
          tags: CARRIER_TAGS,
          reserved_ipv4: "ip-1",
        },
      },
    ]);
    await adapter.servers.create(context(s), {
      ...baseCreate,
      reservedIp: {
        providerId: "ip-1",
        ip: "192.0.2.123",
        location: "ewr",
        carrier: null,
      },
    });
    s.done();
  });

  test("get maps a running instance and its carrier", async () => {
    const s = stub([
      { method: "GET", path: `/instances/${INSTANCE}`, fixture: "getInstance" },
    ]);
    expect(await vultrAdapter.servers.get(context(s), INSTANCE)).toEqual({
      providerId: INSTANCE,
      name: "Example Instance",
      location: "ewr",
      serverType: "vc2-6c-16gb",
      state: "running",
      ipv4: "192.0.2.123",
      carrier: { fleetId: FLEET, token: ROW },
      tags: ["a tag", ...CARRIER_TAGS],
      createdAt: Date.parse("2020-10-10T01:56:20+00:00"),
    });
    s.done();
  });

  test("get: a stopped instance is off; 404 is null; another location is null", async () => {
    const s = stub([
      {
        method: "GET",
        path: `/instances/${INSTANCE}`,
        fixture: "getInstance.stopped",
      },
      {
        method: "GET",
        path: "/instances/gone",
        status: 404,
        json: { error: "Invalid instance-id.", status: 404 },
      },
      { method: "GET", path: `/instances/${INSTANCE}`, fixture: "getInstance" },
    ]);
    const ctx = context(s);
    expect((await vultrAdapter.servers.get(ctx, INSTANCE))?.state).toBe("off");
    expect(await vultrAdapter.servers.get(ctx, "gone")).toBeNull();
    expect(await vultrAdapter.servers.get(ctx, INSTANCE, "ams")).toBeNull();
    s.done();
  });

  test("list reads one page with the cursor and region filter", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/instances",
        query: { per_page: "500", region: "atl" },
        fixture: "listInstances",
      },
      {
        method: "GET",
        path: "/instances",
        query: { per_page: "500", cursor: "WxYzExampleNext" },
        fixture: "listInstances.byToken",
      },
    ]);
    const ctx = context(s);
    const first = await vultrAdapter.servers.list(ctx, { location: "atl" });
    expect(first.cursor).toBe("WxYzExampleNext");
    expect(
      first.items.map((i) => [i.providerId, i.ipv4, i.ipv6, i.carrier]),
    ).toEqual([
      [
        INSTANCE,
        "192.0.2.123",
        "2001:0db8:1112:18fb:0200:00ff:fe00:0000",
        null,
      ],
    ]);
    const last = await vultrAdapter.servers.list(ctx, {
      cursor: "WxYzExampleNext",
    });
    expect("cursor" in last).toBe(false);
    expect(last.items[0]?.carrier).toEqual({ fleetId: FLEET, token: ROW });
    s.done();
  });

  test("findByToken filters by the token tag", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/instances",
        query: { per_page: "500", tag: `convex-fleet-token:${ROW}` },
        fixture: "listInstances.byToken",
      },
      {
        method: "GET",
        path: "/instances",
        query: {
          per_page: "500",
          tag: `convex-fleet-token:${ROW}`,
          region: "ewr",
        },
        fixture: "listInstances.byToken",
      },
    ]);
    const ctx = context(s);
    const found = await vultrAdapter.servers.findByToken(ctx, ROW);
    expect(found?.providerId).toBe(INSTANCE);
    expect(found?.carrier).toEqual({ fleetId: FLEET, token: ROW });
    // The listed instance sits in atl, so a search in ewr finds nothing.
    expect(await vultrAdapter.servers.findByToken(ctx, ROW, "ewr")).toBeNull();
    s.done();
  });

  test("delete and power", async () => {
    const s = stub([
      { method: "DELETE", path: `/instances/${INSTANCE}`, status: 204 },
      { method: "POST", path: `/instances/${INSTANCE}/start`, status: 204 },
      { method: "POST", path: `/instances/${INSTANCE}/halt`, status: 204 },
      { method: "POST", path: `/instances/${INSTANCE}/reboot`, status: 204 },
    ]);
    const ctx = context(s);
    const power = group(vultrAdapter.servers.power);
    await vultrAdapter.servers.delete(ctx, INSTANCE);
    await power(ctx, INSTANCE, "on");
    await power(ctx, INSTANCE, "off");
    await power(ctx, INSTANCE, "reboot");
    s.done();
  });

  test("setCarrier keeps other tags and replaces an old carrier", async () => {
    const s = stub([
      {
        method: "GET",
        path: `/instances/${INSTANCE}`,
        fixture: "getInstance.foreign",
      },
      {
        method: "PATCH",
        path: `/instances/${INSTANCE}`,
        status: 202,
        fixture: "updateInstance",
        body: { tags: ["a tag", ...CARRIER_TAGS] },
      },
    ]);
    await group(vultrAdapter.servers.setCarrier)(
      context(s),
      INSTANCE,
      FLEET,
      ROW,
    );
    s.done();
  });

  test("deleteOwned refuses another fleet's instance and sends no DELETE", async () => {
    const s = stub([
      {
        method: "GET",
        path: `/instances/${INSTANCE}`,
        fixture: "getInstance.foreign",
      },
    ]);
    expect(
      await fleetCode(
        deleteOwned(vultrAdapter, "server", context(s), {
          id: INSTANCE,
          fleetId: FLEET,
        }),
      ),
    ).toBe("FOREIGN");
    s.done();
    expect(s.requests.map((r) => r.method)).toEqual(["GET"]);
  });

  test("deleteOwned deletes our own instance", async () => {
    const s = stub([
      { method: "GET", path: `/instances/${INSTANCE}`, fixture: "getInstance" },
      { method: "DELETE", path: `/instances/${INSTANCE}`, status: 204 },
    ]);
    await expect(
      deleteOwned(vultrAdapter, "server", context(s), {
        id: INSTANCE,
        fleetId: FLEET,
      }),
    ).resolves.toBe("deleted");
    s.done();
  });
});

// ---------------------------------------------------------------------------
// Reserved IPs
// ---------------------------------------------------------------------------

describe("reserved IPs", () => {
  test("create puts the carrier in the label", async () => {
    const s = stub([
      {
        method: "POST",
        path: "/reserved-ips",
        status: 201,
        fixture: "createReservedIp",
        body: {
          region: "ewr",
          ip_type: "v4",
          label: `web-ip-cf-${FLEET}-${ROW}`,
        },
      },
    ]);
    const ip = await ips.create(context(s), {
      name: "web-ip",
      location: "ewr",
      fleetId: FLEET,
      token: ROW,
    });
    expect(ip).toEqual({
      providerId: INSTANCE,
      ip: "192.0.2.123",
      location: "ewr",
      serverId: INSTANCE,
      carrier: { fleetId: FLEET, token: ROW },
    });
    s.done();
  });

  test("findByToken lists and parses the labels", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/reserved-ips",
        query: { per_page: "500" },
        fixture: "listReservedIps",
      },
      {
        method: "GET",
        path: "/reserved-ips",
        query: { per_page: "500" },
        fixture: "listReservedIps",
      },
    ]);
    const ctx = context(s);
    expect((await ips.findByToken(ctx, ROW))?.ip).toBe("192.0.2.123");
    expect(await ips.findByToken(ctx, "zzzzzzzzzzzzzzzz")).toBeNull();
    s.done();
  });

  test("a listing stops at its page cap, with one warning", async () => {
    const s = stub(endless("/reserved-ips", "reserved_ips"));
    const warn = vi.fn();
    // A token lookup over a cut listing throws rather than answer "not found".
    const e = await caught(ips.findByToken(context(s, warn), ROW));
    s.done();
    expect(e).toMatchObject({ status: 0, code: "incomplete_listing" });
    expect(s.requests).toHaveLength(20);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(/20-page cap/);
  });

  test("a catalog listing cut at its page cap throws a transient incomplete_listing error", async () => {
    const steps: Step[] = [];
    for (let n = 0; n < 20; n++) {
      steps.push({
        method: "GET",
        path: "/regions",
        query:
          n === 0 ? { per_page: "500" } : { per_page: "500", cursor: `c${n}` },
        json: {
          regions: [],
          meta: { total: 99999, links: { next: `c${n + 1}`, prev: "" } },
        },
      });
    }
    const s = stub(steps);
    const e = await vultrAdapter.catalog.locations(context(s, vi.fn())).then(
      () => null,
      (x: unknown) => x,
    );
    s.done();
    expect(isProviderCallError(e)).toBe(true);
    expect(e).toMatchObject({ status: 0, code: "incomplete_listing" });
    expect(vultrAdapter.classify(e as ProviderHttpError)).toBe("transient");
  });

  test("a full page with no paging metadata warns that the listing may be incomplete", async () => {
    const full = Array.from({ length: 500 }, (_, n) => ({
      id: `ip-${n}`,
      region: "ewr",
      ip_type: "v4",
      subnet: "192.0.2.123",
      subnet_size: 32,
      label: `other-${n}`,
      instance_id: "",
    }));
    const s = stub([
      {
        method: "GET",
        path: "/reserved-ips",
        query: { per_page: "500" },
        json: { reserved_ips: full },
      },
    ]);
    const warn = vi.fn();
    expect(await ips.findByToken(context(s, warn), ROW)).toBeNull();
    s.done();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(/full page \(500\) with no cursor/);
  });

  test("list filters by location and passes the cursor", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/reserved-ips",
        query: { per_page: "500", cursor: "abc" },
        fixture: "listReservedIps",
      },
    ]);
    const page = await ips.list(context(s), { location: "ams", cursor: "abc" });
    expect(page).toEqual({ items: [] });
    s.done();
  });

  test("attach waits for the instance to be active, then attaches", async () => {
    const adapter = createVultrAdapter({ pollIntervalMs: 0 });
    const s = stub([
      {
        method: "GET",
        path: `/instances/${INSTANCE}`,
        fixture: "createInstance",
      },
      { method: "GET", path: `/instances/${INSTANCE}`, fixture: "getInstance" },
      {
        method: "POST",
        path: "/reserved-ips/ip-1/attach",
        status: 204,
        body: { instance_id: INSTANCE },
      },
    ]);
    await group(group(adapter.reservedIps).attach)(
      context(s),
      "ip-1",
      INSTANCE,
    );
    s.done();
  });

  // Recorded live (Task 19): 27 s after the IP's last server was deleted,
  // Vultr still held it as attached: "Floating IPv4 address is already
  // attached to another server" (400). That is release lag: busy, so an
  // attach is retried until the old server lets go.
  test("an IP still attached to a deleted server is busy", async () => {
    const adapter = createVultrAdapter({ pollIntervalMs: 0 });
    const s = stub([
      { method: "GET", path: `/instances/${INSTANCE}`, fixture: "getInstance" },
      {
        method: "POST",
        path: "/reserved-ips/ip-1/attach",
        status: 400,
        fixture: "createInstance.reservedIpAttached",
        body: { instance_id: INSTANCE },
      },
    ]);
    const e = await caught(
      group(group(adapter.reservedIps).attach)(context(s), "ip-1", INSTANCE),
    );
    s.done();
    if (!isProviderCallError(e)) throw e;
    expect(e.status).toBe(400);
    expect(vultrAdapter.classify(e)).toBe("busy");
  });

  // Recorded live (Task 19): the attach itself answers 400 "IP is already
  // attached to a server" through the release lag (about 90 s after the
  // IP's server was deleted, re-verified live); busy, so it is retried.
  test("an attach refused while the IP is still held is busy", async () => {
    const adapter = createVultrAdapter({ pollIntervalMs: 0 });
    const s = stub([
      { method: "GET", path: `/instances/${INSTANCE}`, fixture: "getInstance" },
      {
        method: "POST",
        path: "/reserved-ips/ip-1/attach",
        status: 400,
        fixture: "attachReservedIp.alreadyAttached",
        body: { instance_id: INSTANCE },
      },
    ]);
    const e = await caught(
      group(group(adapter.reservedIps).attach)(context(s), "ip-1", INSTANCE),
    );
    s.done();
    if (!isProviderCallError(e)) throw e;
    expect(e.status).toBe(400);
    expect(vultrAdapter.classify(e)).toBe("busy");
  });

  test("attach gives up when the instance stays pending, without attaching, busy so the step is retried", async () => {
    const adapter = createVultrAdapter({ pollIntervalMs: 0, pollAttempts: 2 });
    const s = stub([
      {
        method: "GET",
        path: `/instances/${INSTANCE}`,
        fixture: "createInstance",
      },
      {
        method: "GET",
        path: `/instances/${INSTANCE}`,
        fixture: "createInstance",
      },
    ]);
    let e: unknown;
    try {
      await group(group(adapter.reservedIps).attach)(
        context(s),
        "ip-1",
        INSTANCE,
      );
    } catch (x) {
      e = x;
    }
    s.done();
    expect(isProviderCallError(e)).toBe(true);
    expect(adapter.classify(e as ProviderHttpError)).toBe("busy");
  });

  test("detach, delete and setCarrier", async () => {
    const s = stub([
      { method: "POST", path: "/reserved-ips/ip-1/detach", status: 204 },
      { method: "DELETE", path: "/reserved-ips/ip-1", status: 204 },
      {
        method: "GET",
        path: "/reserved-ips/ip-1",
        fixture: "getReservedIp.foreign",
      },
      {
        method: "PATCH",
        path: "/reserved-ips/ip-1",
        body: { label: `web-ip-cf-${FLEET}-${ROW}` },
      },
    ]);
    const ctx = context(s);
    await group(ips.detach)(ctx, "ip-1");
    await ips.delete(ctx, "ip-1");
    await group(ips.setCarrier)(ctx, "ip-1", FLEET, ROW);
    s.done();
  });

  test("deleteOwned refuses another fleet's reserved IP and sends no DELETE", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/reserved-ips/ip-1",
        fixture: "getReservedIp.foreign",
      },
    ]);
    expect(
      await fleetCode(
        deleteOwned(vultrAdapter, "reservedIp", context(s), {
          id: "ip-1",
          fleetId: FLEET,
        }),
      ),
    ).toBe("FOREIGN");
    s.done();
    expect(s.requests.map((r) => r.method)).toEqual(["GET"]);
  });
});

// ---------------------------------------------------------------------------
// Firewalls
// ---------------------------------------------------------------------------

describe("firewalls", () => {
  const FW = "cb676a46-66fd-4dfb-b839-443f2e6c0b60";

  test("create puts the carrier in the description and adds one rule per source", async () => {
    const s = stub([
      {
        method: "POST",
        path: "/firewalls",
        status: 201,
        fixture: "createFirewallGroup",
        body: { description: `web-fw-cf-${FLEET}-${ROW}` },
      },
      {
        method: "POST",
        path: `/firewalls/${FW}/rules`,
        status: 201,
        fixture: "createFirewallGroupRule",
        body: {
          ip_type: "v4",
          protocol: "tcp",
          port: "22",
          subnet: "192.0.2.0",
          subnet_size: 24,
        },
      },
      {
        method: "POST",
        path: `/firewalls/${FW}/rules`,
        status: 201,
        fixture: "createFirewallGroupRule",
        body: {
          ip_type: "v6",
          protocol: "tcp",
          port: "22",
          subnet: "2001:db8::",
          subnet_size: 32,
        },
      },
      {
        method: "POST",
        path: `/firewalls/${FW}/rules`,
        status: 201,
        fixture: "createFirewallGroupRule",
        body: {
          ip_type: "v4",
          protocol: "udp",
          port: "8000:8100",
          subnet: "198.51.100.7",
          subnet_size: 32,
        },
      },
      {
        method: "POST",
        path: `/firewalls/${FW}/rules`,
        status: 201,
        fixture: "createFirewallGroupRule",
        body: {
          ip_type: "v4",
          protocol: "tcp",
          port: "1:65535",
          subnet: "0.0.0.0",
          subnet_size: 0,
        },
      },
      {
        method: "POST",
        path: `/firewalls/${FW}/rules`,
        status: 201,
        fixture: "createFirewallGroupRule",
        body: {
          ip_type: "v4",
          protocol: "icmp",
          subnet: "0.0.0.0",
          subnet_size: 0,
        },
      },
    ]);
    const fw = await firewalls.create(context(s), {
      name: "web-fw",
      inbound: [
        {
          protocol: "tcp",
          ports: "22",
          sources: ["192.0.2.0/24", "2001:db8::/32"],
        },
        { protocol: "udp", ports: "8000-8100", sources: ["198.51.100.7"] },
        { protocol: "tcp", sources: ["0.0.0.0/0"] },
        { protocol: "icmp", sources: ["0.0.0.0/0"] },
      ],
      fleetId: FLEET,
      token: ROW,
    });
    expect(fw).toEqual({
      providerId: FW,
      name: "web-fw",
      carrier: { fleetId: FLEET, token: ROW },
      createdAt: Date.parse("2020-10-10T01:56:20+00:00"),
    });
    s.done();
  });

  test("outbound [] (deny all) can't be expressed: CAPABILITY before any request", async () => {
    const s = stub([]);
    const ctx = context(s);
    for (const p of [
      firewalls.create(ctx, {
        name: "web-fw",
        fleetId: FLEET,
        token: ROW,
        inbound: [],
        outbound: [],
      }),
      firewalls.update(ctx, "fw-1", { inbound: [], outbound: [] }),
    ]) {
      expect(((await caught(p)) as FleetError).data).toMatchObject({
        code: "CAPABILITY",
        capability: "firewalls.outbound",
      });
    }
    s.done();
  });

  test("create refuses outbound rules and bad rules before any request", async () => {
    const s = stub([]);
    const ctx = context(s);
    const base = { name: "web-fw", fleetId: FLEET, token: ROW };
    const e = await caught(
      firewalls.create(ctx, {
        ...base,
        inbound: [],
        outbound: [{ protocol: "tcp", sources: ["0.0.0.0/0"] }],
      }),
    );
    expect((e as FleetError).data).toMatchObject({
      code: "CAPABILITY",
      capability: "firewalls.outbound",
    });
    expect(
      await fleetCode(
        firewalls.create(ctx, {
          ...base,
          inbound: [{ protocol: "icmp", ports: "1", sources: ["0.0.0.0/0"] }],
        }),
      ),
    ).toBe("VALIDATION");
    expect(
      await fleetCode(
        firewalls.create(ctx, {
          ...base,
          inbound: [{ protocol: "tcp", sources: ["not-an-ip/8"] }],
        }),
      ),
    ).toBe("VALIDATION");
    s.done();
    expect(s.requests).toEqual([]);
  });

  test("a failed rule deletes the new group and rethrows", async () => {
    const s = stub([
      {
        method: "POST",
        path: "/firewalls",
        status: 201,
        fixture: "createFirewallGroup",
        body: { description: `web-fw-cf-${FLEET}-${ROW}` },
      },
      {
        method: "POST",
        path: `/firewalls/${FW}/rules`,
        status: 400,
        json: { error: "Invalid port", status: 400 },
        body: {
          ip_type: "v4",
          protocol: "tcp",
          port: "22",
          subnet: "0.0.0.0",
          subnet_size: 0,
        },
      },
      { method: "DELETE", path: `/firewalls/${FW}`, status: 204 },
    ]);
    const e = await caught(
      firewalls.create(context(s), {
        name: "web-fw",
        inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
        fleetId: FLEET,
        token: ROW,
      }),
    );
    s.done();
    if (!isProviderCallError(e)) throw e;
    expect(e.message).toBe("Invalid port");
  });

  test("a failed rollback delete warns with the group id and the rule error still throws", async () => {
    const s = stub([
      {
        method: "POST",
        path: "/firewalls",
        status: 201,
        fixture: "createFirewallGroup",
        body: { description: `web-fw-cf-${FLEET}-${ROW}` },
      },
      {
        method: "POST",
        path: `/firewalls/${FW}/rules`,
        status: 400,
        json: { error: "Invalid port", status: 400 },
        body: {
          ip_type: "v4",
          protocol: "tcp",
          port: "22",
          subnet: "0.0.0.0",
          subnet_size: 0,
        },
      },
      {
        method: "DELETE",
        path: `/firewalls/${FW}`,
        status: 500,
        json: { error: "Internal Server Error", status: 500 },
      },
    ]);
    const warn = vi.fn();
    const e = await caught(
      firewalls.create(context(s, warn), {
        name: "web-fw",
        inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
        fleetId: FLEET,
        token: ROW,
      }),
    );
    s.done();
    if (!isProviderCallError(e)) throw e;
    expect(e.message).toBe("Invalid port");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain(FW);
    expect(warn.mock.calls[0]?.[0]).not.toContain(TOKEN);
  });

  test("source CIDRs are sent as their network address", () => {
    expect(
      ruleBodies([
        {
          protocol: "tcp",
          ports: "22",
          sources: [
            "192.0.2.5/24",
            "2001:db8::1/32",
            "2001:0DB8:0:0:1:0:0:1",
            "203.0.113.9",
          ],
        },
      ]).map((r) => `${r.subnet}/${r.subnet_size}`),
    ).toEqual([
      "192.0.2.0/24",
      "2001:db8::/32",
      "2001:db8::1:0:0:1/128",
      "203.0.113.9/32",
    ]);
  });

  test("malformed IPv6 sources are refused before any request", async () => {
    const s = stub([]);
    for (const source of [
      ":",
      "::::",
      "1:2:3:4:5:6:7:8:9",
      "2001:db8::1::2",
      "12345::",
      "2001:db8::/129",
    ]) {
      expect(
        await fleetCode(
          firewalls.create(context(s), {
            name: "web-fw",
            inbound: [{ protocol: "tcp", sources: [source] }],
            fleetId: FLEET,
            token: ROW,
          }),
        ),
        source,
      ).toBe("VALIDATION");
    }
    s.done();
    expect(s.requests).toEqual([]);
  });

  test("detach does nothing when the instance has no group", async () => {
    const s = stub([
      { method: "GET", path: `/instances/${INSTANCE}`, fixture: "getInstance" },
    ]);
    await firewalls.detach(context(s), FW, INSTANCE);
    s.done();
  });

  test("list passes the cursor", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/firewalls",
        query: { per_page: "500", cursor: "abc" },
        fixture: "listFirewallGroups",
      },
    ]);
    const p = await firewalls.list(context(s), { cursor: "abc" });
    expect(p.items.map((f) => f.providerId)).toEqual([FW]);
    expect("cursor" in p).toBe(false);
    s.done();
  });

  test("update adds the missing rules first, then deletes the extra ones", async () => {
    const s = stub([
      {
        method: "GET",
        path: `/firewalls/${FW}/rules`,
        query: { per_page: "500" },
        fixture: "listFirewallGroupRules",
      },
      {
        method: "POST",
        path: `/firewalls/${FW}/rules`,
        status: 201,
        fixture: "createFirewallGroupRule",
        body: {
          ip_type: "v4",
          protocol: "tcp",
          port: "443",
          subnet: "0.0.0.0",
          subnet_size: 0,
        },
      },
      { method: "DELETE", path: `/firewalls/${FW}/rules/1`, status: 204 },
      {
        method: "GET",
        path: `/firewalls/${FW}/rules`,
        query: { per_page: "500" },
        fixture: "listFirewallGroupRules",
      },
    ]);
    const ctx = context(s);
    await firewalls.update(ctx, FW, {
      inbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
    });
    // Already as declared: nothing to change.
    await firewalls.update(ctx, FW, {
      inbound: [{ protocol: "tcp", ports: "80", sources: ["192.0.2.0/24"] }],
    });
    s.done();
  });

  test("attach sets the instance's group; detach clears only this group", async () => {
    const OTHER = "cb676a46-66fd-4dfb-b839-443f2e6c0b61";
    const s = stub([
      {
        method: "PATCH",
        path: `/instances/${INSTANCE}`,
        status: 202,
        fixture: "updateInstance",
        body: { firewall_group_id: FW },
      },
      {
        method: "GET",
        path: `/instances/${INSTANCE}`,
        fixture: "getInstance.stopped",
      },
      {
        method: "PATCH",
        path: `/instances/${INSTANCE}`,
        status: 202,
        fixture: "updateInstance",
        body: { firewall_group_id: "" },
      },
      {
        method: "GET",
        path: `/instances/${INSTANCE}`,
        fixture: "getInstance.stopped",
      },
    ]);
    const ctx = context(s);
    await firewalls.attach(ctx, FW, INSTANCE);
    await firewalls.detach(ctx, OTHER, INSTANCE);
    await firewalls.detach(ctx, FW, INSTANCE);
    s.done();
  });

  test("get, list, findByToken, delete and setCarrier", async () => {
    const s = stub([
      { method: "GET", path: `/firewalls/${FW}`, fixture: "getFirewallGroup" },
      {
        method: "GET",
        path: "/firewalls",
        query: { per_page: "500" },
        fixture: "listFirewallGroups",
      },
      {
        method: "GET",
        path: "/firewalls",
        query: { per_page: "500" },
        fixture: "listFirewallGroups",
      },
      { method: "DELETE", path: `/firewalls/${FW}`, status: 204 },
      {
        method: "GET",
        path: `/firewalls/${FW}`,
        fixture: "getFirewallGroup.foreign",
      },
      {
        method: "PUT",
        path: `/firewalls/${FW}`,
        status: 204,
        body: { description: `web-fw-cf-${FLEET}-${ROW}` },
      },
    ]);
    const ctx = context(s);
    expect((await firewalls.get(ctx, FW))?.carrier).toEqual({
      fleetId: FLEET,
      token: ROW,
    });
    expect((await firewalls.list(ctx, {})).items).toHaveLength(1);
    expect((await firewalls.findByToken(ctx, ROW))?.providerId).toBe(FW);
    await firewalls.delete(ctx, FW);
    await group(firewalls.setCarrier)(ctx, FW, FLEET, ROW);
    s.done();
  });

  test("deleteOwned refuses another fleet's firewall and sends no DELETE", async () => {
    const s = stub([
      {
        method: "GET",
        path: `/firewalls/${FW}`,
        fixture: "getFirewallGroup.foreign",
      },
    ]);
    expect(
      await fleetCode(
        deleteOwned(vultrAdapter, "firewall", context(s), {
          id: FW,
          fleetId: FLEET,
        }),
      ),
    ).toBe("FOREIGN");
    s.done();
  });
});

// ---------------------------------------------------------------------------
// SSH keys and images
// ---------------------------------------------------------------------------

describe("SSH keys", () => {
  test("create puts the carrier in the name", async () => {
    const s = stub([
      {
        method: "POST",
        path: "/ssh-keys",
        status: 201,
        fixture: "createSshKey",
        body: {
          name: `deploy-cf-${FLEET}-${ROW}`,
          ssh_key: "ssh-ed25519 AAAAexample",
        },
      },
    ]);
    const key = await keys.create(context(s), {
      name: "deploy",
      publicKey: "ssh-ed25519 AAAAexample",
      fleetId: FLEET,
      token: ROW,
    });
    expect(key).toEqual({
      providerId: INSTANCE,
      name: `deploy-cf-${FLEET}-${ROW}`,
      carrier: { fleetId: FLEET, token: ROW },
      createdAt: Date.parse("2020-10-10T01:56:20+00:00"),
    });
    s.done();
  });

  test("get, findByToken, delete and setCarrier", async () => {
    const s = stub([
      { method: "GET", path: "/ssh-keys/k1", fixture: "getSshKey" },
      {
        method: "GET",
        path: "/ssh-keys",
        query: { per_page: "500" },
        fixture: "listSshKeys",
      },
      { method: "DELETE", path: "/ssh-keys/k1", status: 204 },
      { method: "GET", path: "/ssh-keys/k1", fixture: "getSshKey" },
      {
        method: "PATCH",
        path: "/ssh-keys/k1",
        status: 204,
        body: { name: `deploy-cf-${FLEET}-${ROW}` },
      },
    ]);
    const ctx = context(s);
    expect((await keys.get(ctx, "k1"))?.providerId).toBe(
      "3b8066a7-b438-455a-9688-44afc9a3597f",
    );
    expect((await keys.findByToken(ctx, ROW))?.name).toBe(
      `deploy-cf-${FLEET}-${ROW}`,
    );
    await keys.delete(ctx, "k1");
    await group(keys.setCarrier)(ctx, "k1", FLEET, ROW);
    s.done();
  });
});

describe("SSH keys, more", () => {
  test("list passes the cursor", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/ssh-keys",
        query: { per_page: "500", cursor: "abc" },
        fixture: "listSshKeys",
      },
    ]);
    const p = await keys.list(context(s), { cursor: "abc" });
    expect(p.items.map((k) => k.carrier)).toEqual([
      { fleetId: FLEET, token: ROW },
    ]);
    expect("cursor" in p).toBe(false);
    s.done();
  });

  test("deleteOwned refuses another fleet's SSH key and sends no DELETE", async () => {
    const s = stub([
      { method: "GET", path: "/ssh-keys/k1", fixture: "getSshKey.foreign" },
    ]);
    expect(
      await fleetCode(
        deleteOwned(vultrAdapter, "sshKey", context(s), {
          id: "k1",
          fleetId: FLEET,
        }),
      ),
    ).toBe("FOREIGN");
    s.done();
    expect(s.requests.map((r) => r.method)).toEqual(["GET"]);
  });
});

describe("images", () => {
  const SNAP = "cb676a46-66fd-4dfb-b839-443f2e6c0b60";

  test("snapshot puts the carrier in the description", async () => {
    const s = stub([
      {
        method: "POST",
        path: "/snapshots",
        status: 201,
        fixture: "createSnapshot",
        body: { instance_id: INSTANCE, description: `base-cf-${FLEET}-${ROW}` },
      },
    ]);
    const img = await images.snapshot(context(s), {
      serverId: INSTANCE,
      name: "base",
      location: "ewr",
      fleetId: FLEET,
      token: ROW,
    });
    expect(img).toEqual({
      providerId: SNAP,
      name: "base",
      state: "pending",
      carrier: { fleetId: FLEET, token: ROW },
      createdAt: Date.parse("2020-10-10T01:56:20+00:00"),
    });
    s.done();
  });

  test("get, findByToken, delete and setCarrier", async () => {
    const s = stub([
      { method: "GET", path: `/snapshots/${SNAP}`, fixture: "getSnapshot" },
      {
        method: "GET",
        path: "/snapshots",
        query: { per_page: "500" },
        fixture: "listSnapshots",
      },
      { method: "DELETE", path: `/snapshots/${SNAP}`, status: 204 },
      { method: "GET", path: `/snapshots/${SNAP}`, fixture: "getSnapshot" },
      {
        method: "PUT",
        path: `/snapshots/${SNAP}`,
        status: 204,
        body: { description: `base-cf-${FLEET}-${ROW}` },
      },
    ]);
    const ctx = context(s);
    expect((await images.get(ctx, SNAP))?.state).toBe("available");
    expect((await images.findByToken(ctx, ROW))?.providerId).toBe(SNAP);
    await images.delete(ctx, SNAP);
    await group(images.setCarrier)(ctx, SNAP, FLEET, ROW);
    s.done();
  });

  test("resolveBase maps an OS name or id to its os_id, and refuses an unknown one", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/os",
        query: { per_page: "500" },
        fixture: "listOs",
      },
      {
        method: "GET",
        path: "/os",
        query: { per_page: "500" },
        fixture: "listOs",
      },
      {
        method: "GET",
        path: "/os",
        query: { per_page: "500" },
        fixture: "listOs",
      },
    ]);
    const ctx = context(s);
    expect(await images.resolveBase(ctx, "CentOS 6 x64", "ewr")).toBe("127");
    expect(await images.resolveBase(ctx, "127", "ewr")).toBe("127");
    expect(
      await fleetCode(images.resolveBase(ctx, "Ubuntu 99.04", "ewr")),
    ).toBe("NOT_FOUND");
    s.done();
  });
});

describe("images, more", () => {
  const SNAP = "cb676a46-66fd-4dfb-b839-443f2e6c0b60";

  test("list passes the cursor", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/snapshots",
        query: { per_page: "500", cursor: "abc" },
        fixture: "listSnapshots",
      },
    ]);
    const p = await images.list(context(s), { cursor: "abc" });
    expect(p.items.map((i) => [i.providerId, i.name, i.state])).toEqual([
      [SNAP, "base", "available"],
    ]);
    expect("cursor" in p).toBe(false);
    s.done();
  });

  test("deleteOwned refuses another fleet's snapshot and sends no DELETE", async () => {
    const s = stub([
      {
        method: "GET",
        path: `/snapshots/${SNAP}`,
        fixture: "getSnapshot.foreign",
      },
    ]);
    expect(
      await fleetCode(
        deleteOwned(vultrAdapter, "image", context(s), {
          id: SNAP,
          fleetId: FLEET,
        }),
      ),
    ).toBe("FOREIGN");
    s.done();
    expect(s.requests.map((r) => r.method)).toEqual(["GET"]);
  });
});

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

/** `/regions` listing the regions the plan fixtures use. */
const REGIONS_SEA: Step = {
  method: "GET",
  path: "/regions",
  query: { per_page: "500" },
  json: {
    regions: [
      { id: "sea", city: "Seattle", country: "US", continent: "North America" },
      { id: "ams", city: "Amsterdam", country: "NL", continent: "Europe" },
    ],
    meta: { total: 2, links: { next: "", prev: "" } },
  },
};

/** A plan offered in `locations`, at one price everywhere. */
const planIn = (locations: string[]) => ({
  plans: [
    {
      id: "vc2-1c-1gb",
      vcpu_count: 1,
      ram: 1024,
      disk: 25,
      monthly_cost: 5,
      hourly_cost: 0.007,
      type: "vc2",
      locations,
    },
  ],
  meta: { total: 1, links: { next: "", prev: "" } },
});

describe("catalog", () => {
  test("locations come from /regions", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/regions",
        query: { per_page: "500" },
        fixture: "listRegions",
      },
    ]);
    expect(await vultrAdapter.catalog.locations(context(s))).toEqual([
      {
        code: "ams",
        city: "Amsterdam",
        country: "NL",
        continent: "Europe",
        bootScript: true,
      },
    ]);
    s.done();
  });

  test("types carry per-location USD prices and stock from the region's availability", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/plans",
        query: { per_page: "500", type: "all" },
        fixture: "listPlans",
      },
      REGIONS_SEA,
      {
        method: "GET",
        path: "/regions/sea/availability",
        query: { type: "all" },
        fixture: "listAvailablePlansRegion",
      },
    ]);
    expect(await vultrAdapter.catalog.types(context(s), {})).toEqual([
      {
        type: "vhf-8c-32gb",
        cpus: 8,
        memoryMb: 32768,
        diskGb: 512,
        arch: "x86",
        family: "vhf",
        locations: [
          { code: "sea", available: true, hourly: "0.26", monthly: "192" },
        ],
        currency: "USD",
        pricesComplete: true,
      },
    ]);
    s.done();
  });

  test("a plan missing from the availability list is out of stock", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/plans",
        query: { per_page: "500", type: "all" },
        fixture: "listPlans",
      },
      REGIONS_SEA,
      {
        method: "GET",
        path: "/regions/sea/availability",
        query: { type: "all" },
        json: {
          available_plans: [],
          available_vpc_only_plans: ["vhf-8c-32gb"],
        },
      },
    ]);
    const [t] = await vultrAdapter.catalog.types(context(s), {
      types: ["vhf-*"],
    });
    expect(t?.locations).toEqual([
      { code: "sea", available: false, hourly: "0.26", monthly: "192" },
    ]);
    s.done();
  });

  test("a plan listing a region /regions doesn't know is skipped", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/plans",
        query: { per_page: "500", type: "all" },
        json: planIn(["sea", "stl"]),
      },
      REGIONS_SEA,
      {
        method: "GET",
        path: "/regions/sea/availability",
        query: { type: "all" },
        json: { available_plans: ["vc2-1c-1gb"] },
      },
    ]);
    const warn = vi.fn();
    const [t] = await vultrAdapter.catalog.types(context(s, warn), {});
    // No availability call for stl, which /regions doesn't list.
    expect(t?.locations).toEqual([
      { code: "sea", available: true, hourly: "0.007", monthly: "5" },
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("stl"));
    s.done();
  });

  test("a refused availability call leaves stock unknown, not the sync failed", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/plans",
        query: { per_page: "500", type: "all" },
        json: planIn(["sea", "ams"]),
      },
      REGIONS_SEA,
      {
        method: "GET",
        path: "/regions/sea/availability",
        query: { type: "all" },
        json: { available_plans: ["vc2-1c-1gb"] },
      },
      {
        method: "GET",
        path: "/regions/ams/availability",
        query: { type: "all" },
        status: 400,
        json: { error: "Invalid region.", status: 400 },
      },
    ]);
    const warn = vi.fn();
    const [t] = await vultrAdapter.catalog.types(context(s, warn), {});
    expect(t?.locations).toEqual([
      { code: "sea", available: true, hourly: "0.007", monthly: "5" },
      { code: "ams", available: null, hourly: "0.007", monthly: "5" },
    ]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/ams.*availability|availability.*ams/),
    );
    s.done();

    // A refused token is not a refused region: it still fails the sync.
    const denied = stub([
      {
        method: "GET",
        path: "/plans",
        query: { per_page: "500", type: "all" },
        json: planIn(["sea"]),
      },
      REGIONS_SEA,
      {
        method: "GET",
        path: "/regions/sea/availability",
        query: { type: "all" },
        status: 401,
        json: { error: "Invalid API token.", status: 401 },
      },
    ]);
    await expect(
      vultrAdapter.catalog.types(context(denied), {}),
    ).rejects.toMatchObject({ status: 401 });
  });

  test("the filter narrows types and locations, and skips unneeded availability calls", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/plans",
        query: { per_page: "500", type: "all" },
        fixture: "listPlans",
      },
      {
        method: "GET",
        path: "/plans",
        query: { per_page: "500", type: "all" },
        fixture: "listPlans",
      },
    ]);
    const ctx = context(s);
    expect(await vultrAdapter.catalog.types(ctx, { types: ["vc2-*"] })).toEqual(
      [],
    );
    expect(
      await vultrAdapter.catalog.types(ctx, { locations: ["ams"] }),
    ).toEqual([]);
    s.done();
  });
});

/** A listing of `path` that never ends: 20 empty pages, each with a next cursor. */
function endless(
  path: string,
  key: string,
  query: Record<string, string> = {},
): Step[] {
  return Array.from({ length: 20 }, (_, n) => ({
    method: "GET" as const,
    path,
    query:
      n === 0
        ? { per_page: "500", ...query }
        : { per_page: "500", ...query, cursor: `c${n}` },
    json: {
      [key]: [],
      meta: { total: 99999, links: { next: `c${n + 1}`, prev: "" } },
    },
  }));
}

describe("listings that are cut or malformed", () => {
  const servers = vultrAdapter.servers;
  const lookups: [
    string,
    string,
    string,
    Record<string, string>,
    (ctx: AdapterContext) => Promise<unknown>,
  ][] = [
    [
      "servers",
      "/instances",
      "instances",
      { tag: "convex-fleet-token:abcdefgh234567qz" },
      (ctx) => servers.findByToken(ctx, ROW),
    ],
    [
      "reserved IPs",
      "/reserved-ips",
      "reserved_ips",
      {},
      (ctx) => ips.findByToken(ctx, ROW),
    ],
    [
      "firewalls",
      "/firewalls",
      "firewall_groups",
      {},
      (ctx) => firewalls.findByToken(ctx, ROW),
    ],
    [
      "SSH keys",
      "/ssh-keys",
      "ssh_keys",
      {},
      (ctx) => keys.findByToken(ctx, ROW),
    ],
    [
      "images",
      "/snapshots",
      "snapshots",
      {},
      (ctx) => images.findByToken(ctx, ROW),
    ],
  ];

  test.each(lookups)(
    "%s: a token lookup over a cut listing throws a transient incomplete_listing error",
    async (_kind, path, key, query, find) => {
      const s = stub(endless(path, key, query));
      const e = await caught(find(context(s, vi.fn())));
      s.done();
      expect(isProviderCallError(e)).toBe(true);
      expect(e).toMatchObject({ status: 0, code: "incomplete_listing" });
      expect(vultrAdapter.classify(e as ProviderHttpError)).toBe("transient");
    },
  );

  test.each(lookups)(
    "%s: a 2xx listing without its items throws a transient malformed_reply error",
    async (_kind, path, _key, query, find) => {
      const s = stub([
        {
          method: "GET",
          path,
          query: { per_page: "500", ...query },
          json: { meta: { total: 0, links: { next: "", prev: "" } } },
        },
      ]);
      const e = await caught(find(context(s)));
      s.done();
      expect(isProviderCallError(e)).toBe(true);
      expect(e).toMatchObject({ status: 0, code: "malformed_reply" });
      expect(vultrAdapter.classify(e as ProviderHttpError)).toBe("transient");
    },
  );

  test("a catalog listing whose reply has no items is malformed, not empty", async () => {
    const s = stub([
      { method: "GET", path: "/regions", query: { per_page: "500" }, json: {} },
    ]);
    const e = await caught(vultrAdapter.catalog.locations(context(s)));
    s.done();
    expect(e).toMatchObject({ status: 0, code: "malformed_reply" });
  });

  test("types: a cut /regions listing throws a transient incomplete_listing error", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/plans",
        query: { per_page: "500", type: "all" },
        fixture: "listPlans",
      },
      ...endless("/regions", "regions"),
    ]);
    const e = await caught(vultrAdapter.catalog.types(context(s, vi.fn()), {}));
    s.done();
    expect(isProviderCallError(e)).toBe(true);
    expect(e).toMatchObject({ status: 0, code: "incomplete_listing" });
    expect(vultrAdapter.classify(e as ProviderHttpError)).toBe("transient");
  });
});

// Keeps the FleetAdapter type in view for the typecheck.
const _typed: FleetAdapter = vultrAdapter;
void _typed;
