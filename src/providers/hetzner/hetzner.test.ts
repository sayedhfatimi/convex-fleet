// Hetzner Cloud adapter tests, against recorded replies through a stub
// `fetch` that asserts every request (method, path, query, body, the bearer
// token) and serves the next fixture. No test touches the network.
//
// Fixtures (test/fixtures/hetzner/*.json) are all "Documented": built from
// the Hetzner Cloud API reference, https://docs.hetzner.cloud/ (its OpenAPI
// spec, https://docs.hetzner.cloud/cloud.spec.json, read 2026-12-10). Where
// the spec gives the operation's own example it is used (createServer,
// poweronServer, shutdownServer, rebootServer, createServerImage,
// createPrimaryIp, unassignPrimaryIp, setFirewallRules,
// applyFirewallToResources, removeFirewallFromResources, updateSshKey,
// updateImage); everywhere else the response sample the reference renders
// from the schema's own field examples (get*, list*, update{Server,
// PrimaryIp,Firewall}, createFirewall, createSshKey, deleteServer,
// listLocations, listServerTypes, getPricing). Adapted only in: labels (the
// fleet's carrier, or another fleet's for the `.foreign` cases), names
// (carrying the carrier where the adapter puts it there), ids, statuses,
// `meta.pagination` (the reference's own ListMeta shape), the Primary IP
// made IPv4 in 198.51.100.0/24, and a second server type (`cax11`) and the
// `nbg1` location entry copied from the create_server example's
// server_type. Error bodies follow the reference's "Errors" section shape
// (`{ error: { code, message } }`), with its documented codes; the
// uniqueness_error body is its documented example. createServer's
// `root_password` is null, as Hetzner returns it for a create with SSH
// keys (the example shows a placeholder password). The generator script is
// not committed; the adaptations above are all it did.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ProviderCallError } from "../../shared/classify.js";
import { LABEL_FLEET, LABEL_TOKEN } from "../../shared/tokens.js";
import { FleetError } from "../../shared/types.js";
import { deleteOwned } from "../guard.js";
import type { AdapterContext, CreateServerInput } from "../types.js";
import { locationExtras } from "./catalog.js";
import { HETZNER_CAPABILITIES, hetznerAdapter as hz } from "./index.js";

const FIXTURES = import.meta.glob<unknown>(
  "../../../test/fixtures/hetzner/*.json",
  { eager: true, import: "default" },
);

// biome-ignore lint/suspicious/noExplicitAny: fixtures are free-form JSON, adapted per case
function fx(name: string): any {
  const found = FIXTURES[`../../../test/fixtures/hetzner/${name}.json`];
  if (found === undefined) throw new Error(`no fixture ${name}`);
  return structuredClone(found);
}

const API_TOKEN = "hz-test-token-0123456789abcdef";
const FLEET = "testfleet";
const TOKEN = "abcdefghijklmnop";
const NOW = Date.parse("2026-12-10T12:00:00Z");
const ENDPOINT = "https://api.hetzner.test/v1";
const CARRIER = { [LABEL_FLEET]: FLEET, [LABEL_TOKEN]: TOKEN };
const BY_TOKEN = {
  label_selector: `convex-fleet/token==${TOKEN}`,
  page: "1",
  per_page: "50",
};

type Expected = {
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  status?: number;
  reply?: unknown;
  /** A reply body sent as it is, not as JSON. */
  rawReply?: string;
};

/**
 * Every request the stub could not match, recorded here as well as thrown:
 * `providerFetch` turns a throw inside `fetch` into a status-0 error, which
 * a rejection test could otherwise mistake for the error it expects. Every
 * test ends asserting this is empty.
 */
let mismatches: string[] = [];
beforeEach(() => {
  mismatches = [];
});
afterEach(() => {
  expect(mismatches).toEqual([]);
});

function stub(expected: Expected[]) {
  const queue = [...expected];
  const warn = vi.fn();
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    try {
      const next = queue.shift();
      if (next === undefined) {
        throw new Error(`unexpected request ${req.method} ${req.url}`);
      }
      const url = new URL(req.url);
      expect(`${req.method} ${url.pathname}`).toBe(
        `${next.method} /v1${next.path}`,
      );
      expect(Object.fromEntries(url.searchParams)).toEqual(next.query ?? {});
      expect(req.headers.get("authorization")).toBe(`Bearer ${API_TOKEN}`);
      const text = await req.text();
      if (next.body === undefined) expect(text).toBe("");
      else {
        expect(req.headers.get("content-type")).toBe("application/json");
        expect(JSON.parse(text)).toEqual(next.body);
      }
      const status = next.status ?? 200;
      const body =
        next.rawReply ??
        (next.reply === undefined ? null : JSON.stringify(next.reply));
      return new Response(body, {
        status,
        headers: { "content-type": "application/json" },
      });
    } catch (e) {
      mismatches.push(e instanceof Error ? e.message : String(e));
      throw e;
    }
  };
  const ctx: AdapterContext = {
    credentials: { token: API_TOKEN },
    fetch: fetch as typeof globalThis.fetch,
    now: NOW,
    endpoint: ENDPOINT,
    warn,
  };
  return { ctx, warn, left: () => queue.length };
}

const errorBody = (code: string, message: string) => ({
  error: { code, message, details: {} },
});

async function thrown(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

const serverInput = (over: Partial<CreateServerInput> = {}) =>
  ({
    name: "web",
    location: "fsn1",
    serverType: "cpx22",
    image: "ubuntu-24.04",
    firewallIds: ["38"],
    sshKeys: { providerIds: ["2323"], inline: [] },
    fleetId: FLEET,
    token: TOKEN,
    ...over,
  }) satisfies CreateServerInput;

const servers = hz.servers;
const ips = hz.reservedIps as NonNullable<typeof hz.reservedIps>;
const firewalls = hz.firewalls as NonNullable<typeof hz.firewalls>;
const keys = hz.sshKeys as NonNullable<typeof hz.sshKeys>;
const images = hz.images as NonNullable<typeof hz.images>;

// ---------------------------------------------------------------------------

describe("capabilities", () => {
  test("declared as the audit establishes", () => {
    expect(hz.provider).toBe("hetzner");
    expect(hz.capabilities).toBe(HETZNER_CAPABILITIES);
    expect(hz.capabilities).toEqual({
      reservedIps: { attach: "atCreate", pinsLocation: true },
      scope: { firewall: "account", sshKey: "account" },
      firewalls: {
        attach: "atCreate",
        outbound: true,
        denyAllOutbound: false,
      },
      sshKeys: "object",
      images: { regional: false, copy: false, snapshotReboots: false },
      power: true,
      stock: true,
      quotas: false,
      prices: "complete",
      bootScript: { encoding: "plain", maxBytes: 32768, gate: "none" },
      carriers: {
        server: "labels",
        reservedIp: "labels",
        firewall: "labels",
        sshKey: "labels",
        image: "labels",
      },
      failover: { capacity: true, quota: true },
    });
  });

  test("what it does not declare is absent, not stubbed", () => {
    expect(hz.catalog.quotas).toBeUndefined();
    expect(images.copy).toBeUndefined();
    expect(ips.attach).toBeUndefined();
    expect(ips.detach).toBeUndefined();
  });
});

describe("classify", () => {
  const cases: [number, string | undefined, string][] = [
    [412, "resource_unavailable", "capacity"],
    [422, "placement_error", "capacity"],
    [403, "resource_limit_exceeded", "quota"],
    [401, "unauthorized", "credentials"],
    [403, "forbidden", "credentials"],
    [403, "maintenance", "transient"],
    [423, "locked", "busy"],
    [409, "conflict", "busy"],
    [422, "resource_in_use", "busy"],
    [409, "uniqueness_error", "validation"],
    [423, "protected", "validation"],
    [429, "rate_limit_exceeded", "rateLimited"],
    [404, "not_found", "notFound"],
    [422, "invalid_input", "validation"],
    [422, "must_be_unassigned", "busy"],
    [503, "unavailable", "transient"],
    [0, undefined, "transient"],
    [422, "constructor", "validation"],
    [403, "toString", "credentials"],
  ];
  test.each(cases)("%i %s is %s", (status, code, cls) => {
    expect(
      hz.classify({
        status,
        message: "m",
        ...(code === undefined ? {} : { code }),
      }),
    ).toBe(cls);
  });
});

describe("credentials", () => {
  test("anything but an API token is refused before any request", async () => {
    const { ctx } = stub([]);
    ctx.credentials = { accessKeyId: "a", secretAccessKey: "b" };
    const e = await thrown(servers.get(ctx, "42"));
    expect(e).toBeInstanceOf(FleetError);
    expect((e as FleetError).data.code).toBe("CREDENTIALS");
  });

  test("a non-numeric id is refused before any request", async () => {
    const { ctx } = stub([]);
    const e = await thrown(servers.get(ctx, "../ssh_keys"));
    expect((e as FleetError).data.code).toBe("VALIDATION");
  });

  test("an id past 2^53-1 is refused before any request; 2^53-1 is sent", async () => {
    const { ctx, left } = stub([
      {
        method: "GET",
        path: "/servers/9007199254740991",
        status: 404,
        reply: errorBody("not_found", "not found"),
      },
    ]);
    const e = await thrown(servers.get(ctx, "9007199254740992"));
    expect((e as FleetError).data.code).toBe("VALIDATION");
    expect(await servers.get(ctx, "9007199254740991")).toBeNull();
    expect(left()).toBe(0);
  });

  test("a 2xx reply that is not JSON leaves the outcome unknown (status 0)", async () => {
    const { ctx, left } = stub([
      {
        method: "POST",
        path: "/servers",
        body: expect.anything(),
        status: 201,
        rawReply: "<html>gateway hiccup</html>",
      },
    ]);
    const e = (await thrown(
      servers.create(ctx, serverInput()),
    )) as ProviderCallError;
    expect(left()).toBe(0);
    expect(e).toBeInstanceOf(ProviderCallError);
    expect(e.status).toBe(0);
    expect(hz.classify(e)).toBe("transient");
  });
});

// ---------------------------------------------------------------------------

describe("servers", () => {
  test("create carries the carrier in labels and name, binds the IP, sends the script plain", async () => {
    const script = "#cloud-config\nruncmd: [echo hi]\n";
    const { ctx, left } = stub([
      {
        method: "POST",
        path: "/servers",
        body: {
          name: `web-cf-${FLEET}-${TOKEN}`,
          location: "fsn1",
          server_type: "cpx22",
          image: "ubuntu-24.04",
          start_after_create: true,
          labels: CARRIER,
          ssh_keys: [2323],
          firewalls: [{ firewall: 38 }],
          user_data: script,
          public_net: { enable_ipv4: true, enable_ipv6: true, ipv4: 4711 },
        },
        status: 201,
        reply: fx("createServer"),
      },
    ]);
    const server = await servers.create(
      ctx,
      serverInput({
        bootScript: script,
        reservedIp: {
          providerId: "4711",
          ip: "198.51.100.7",
          location: "fsn1",
          carrier: { fleetId: FLEET, token: "qqqqqqqqqqqqqqqq" },
        },
      }),
    );
    expect(left()).toBe(0);
    expect(server).toEqual({
      providerId: "42",
      name: `web-cf-${FLEET}-${TOKEN}`,
      location: "fsn1",
      serverType: "cpx22",
      state: "pending",
      ipv4: "1.2.3.4",
      ipv6: "2001:db8::/64",
      carrier: { fleetId: FLEET, token: TOKEN },
      labels: CARRIER,
      createdAt: Date.parse("2016-01-30T23:50:00Z"),
    });
  });

  test("create without an IP or a script sends neither", async () => {
    const { ctx, left } = stub([
      {
        method: "POST",
        path: "/servers",
        body: {
          name: `web-cf-${FLEET}-${TOKEN}`,
          location: "fsn1",
          server_type: "cpx22",
          image: "ubuntu-24.04",
          start_after_create: true,
          labels: CARRIER,
          ssh_keys: [],
          firewalls: [],
        },
        status: 201,
        reply: fx("createServer"),
      },
    ]);
    await servers.create(
      ctx,
      serverInput({
        firewallIds: [],
        sshKeys: { providerIds: [], inline: [] },
      }),
    );
    expect(left()).toBe(0);
  });

  test("a boot script of exactly 32 KiB is sent; one byte more is refused before any request", async () => {
    const fits = "x".repeat(32768);
    const { ctx, left } = stub([
      {
        method: "POST",
        path: "/servers",
        body: {
          name: `web-cf-${FLEET}-${TOKEN}`,
          location: "fsn1",
          server_type: "cpx22",
          image: "ubuntu-24.04",
          start_after_create: true,
          labels: CARRIER,
          ssh_keys: [2323],
          firewalls: [{ firewall: 38 }],
          user_data: fits,
        },
        status: 201,
        reply: fx("createServer"),
      },
    ]);
    await servers.create(ctx, serverInput({ bootScript: fits }));
    expect(left()).toBe(0);

    const none = stub([]);
    const e = await thrown(
      servers.create(none.ctx, serverInput({ bootScript: `${fits}x` })),
    );
    expect(e).toBeInstanceOf(FleetError);
    expect((e as FleetError).data.code).toBe("BOOT_SCRIPT_TOO_LARGE");
  });

  test("inline keys are refused before any request", async () => {
    const { ctx } = stub([]);
    const e = await thrown(
      servers.create(
        ctx,
        serverInput({
          sshKeys: { providerIds: [], inline: ["ssh-ed25519 A"] },
        }),
      ),
    );
    expect((e as FleetError).data.code).toBe("CAPABILITY");
    expect((e as FleetError).data.capability).toBe("sshKeys");
  });

  test("a 409 uniqueness_error on create returns the server found by token", async () => {
    const { ctx, left } = stub([
      {
        method: "POST",
        path: "/servers",
        body: expect.anything(),
        status: 409,
        reply: errorBody("uniqueness_error", "server name is already used"),
      },
      {
        method: "GET",
        path: "/servers",
        query: BY_TOKEN,
        reply: fx("listServers.byToken"),
      },
    ]);
    const server = await servers.create(ctx, serverInput());
    expect(left()).toBe(0);
    expect(server.providerId).toBe("42");
    expect(server.carrier).toEqual({ fleetId: FLEET, token: TOKEN });
  });

  test("a 409 uniqueness_error with nothing carrying the token is thrown", async () => {
    const { ctx, left } = stub([
      {
        method: "POST",
        path: "/servers",
        body: expect.anything(),
        status: 409,
        reply: errorBody("uniqueness_error", "server name is already used"),
      },
      {
        method: "GET",
        path: "/servers",
        query: BY_TOKEN,
        reply: fx("listServers.empty"),
      },
    ]);
    const e = await thrown(servers.create(ctx, serverInput()));
    expect(left()).toBe(0);
    expect(e).toBeInstanceOf(ProviderCallError);
    expect(hz.classify(e as ProviderCallError)).toBe("validation");
  });

  test("a 412 on create is capacity, with the API token scrubbed from the message", async () => {
    const { ctx } = stub([
      {
        method: "POST",
        path: "/servers",
        body: expect.anything(),
        status: 412,
        reply: errorBody(
          "resource_unavailable",
          `error during placement (token ${API_TOKEN})`,
        ),
      },
    ]);
    const e = (await thrown(
      servers.create(ctx, serverInput()),
    )) as ProviderCallError;
    expect(e).toBeInstanceOf(ProviderCallError);
    expect(e.status).toBe(412);
    expect(e.code).toBe("resource_unavailable");
    expect(e.message).not.toContain(API_TOKEN);
    expect(hz.classify(e)).toBe("capacity");
  });

  test("findByToken lists by label selector", async () => {
    const { ctx, left } = stub([
      {
        method: "GET",
        path: "/servers",
        query: BY_TOKEN,
        reply: fx("listServers.byToken"),
      },
    ]);
    const found = await servers.findByToken(ctx, TOKEN);
    expect(left()).toBe(0);
    expect(found?.providerId).toBe("42");
    expect(found?.carrier).toEqual({ fleetId: FLEET, token: TOKEN });
  });

  test("findByToken in another location finds nothing", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "/servers",
        query: BY_TOKEN,
        reply: fx("listServers.byToken"),
      },
    ]);
    expect(await servers.findByToken(ctx, TOKEN, "nbg1")).toBeNull();
  });

  test("get maps the server; 404 and another location are null", async () => {
    const { ctx, left } = stub([
      { method: "GET", path: "/servers/42", reply: fx("getServer") },
      {
        method: "GET",
        path: "/servers/43",
        status: 404,
        reply: errorBody("not_found", "server with ID '43' not found"),
      },
      { method: "GET", path: "/servers/42", reply: fx("getServer") },
    ]);
    const server = await servers.get(ctx, "42");
    expect(server).toMatchObject({
      providerId: "42",
      location: "fsn1",
      serverType: "cpx22",
      state: "running",
      ipv4: "1.2.3.4",
      carrier: { fleetId: FLEET, token: TOKEN },
      createdAt: Date.parse("2016-01-30T23:55:00Z"),
    });
    expect(await servers.get(ctx, "43")).toBeNull();
    expect(await servers.get(ctx, "42", "nbg1")).toBeNull();
    expect(left()).toBe(0);
  });

  test("list pages by page number; the last page has no cursor; location filters", async () => {
    const { ctx, left } = stub([
      {
        method: "GET",
        path: "/servers",
        query: { page: "1", per_page: "50" },
        reply: fx("listServers"),
      },
      {
        method: "GET",
        path: "/servers",
        query: { page: "2", per_page: "50" },
        reply: fx("listServers.lastPage"),
      },
      {
        method: "GET",
        path: "/servers",
        query: { page: "2", per_page: "50" },
        reply: fx("listServers.lastPage"),
      },
    ]);
    const first = await servers.list(ctx, {});
    expect(first.cursor).toBe("2");
    expect(first.items.map((s) => s.providerId)).toEqual(["42"]);
    expect(first.items[0]?.carrier).toBeNull();
    expect(first.items[0]?.labels).toEqual({ environment: "prod" });
    const second = await servers.list(ctx, { cursor: "2" });
    expect(second.cursor).toBeUndefined();
    expect(second.items.map((s) => s.providerId)).toEqual(["43"]);
    const filtered = await servers.list(ctx, { cursor: "2", location: "fsn1" });
    expect(filtered.items).toEqual([]);
    expect(left()).toBe(0);
  });

  test("a full page with no pagination metadata is the last, with a warning", async () => {
    const page = fx("listServers");
    const one = page.servers[0];
    page.servers = Array.from({ length: 50 }, (_, i) => ({
      ...one,
      id: i + 1,
    }));
    page.meta = null;
    const { ctx, warn } = stub([
      {
        method: "GET",
        path: "/servers",
        query: { page: "1", per_page: "50" },
        reply: page,
      },
    ]);
    const listed = await servers.list(ctx, {});
    expect(listed.items).toHaveLength(50);
    expect(listed.cursor).toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
  });

  test("delete is a DELETE answered with an action", async () => {
    const { ctx, left } = stub([
      {
        method: "DELETE",
        path: "/servers/42",
        reply: fx("deleteServer"),
      },
    ]);
    await servers.delete(ctx, "42");
    expect(left()).toBe(0);
  });

  test("deleteOwned refuses FOREIGN for another fleet's server and sends no DELETE", async () => {
    const { ctx, left } = stub([
      { method: "GET", path: "/servers/42", reply: fx("getServer.foreign") },
    ]);
    const e = await thrown(
      deleteOwned(hz, "server", ctx, { id: "42", fleetId: FLEET }),
    );
    expect((e as FleetError).data.code).toBe("FOREIGN");
    expect(left()).toBe(0);
  });

  test("deleteOwned deletes this fleet's server", async () => {
    const { ctx, left } = stub([
      { method: "GET", path: "/servers/42", reply: fx("getServer") },
      { method: "DELETE", path: "/servers/42", reply: fx("deleteServer") },
    ]);
    expect(
      await deleteOwned(hz, "server", ctx, { id: "42", fleetId: FLEET }),
    ).toBe("deleted");
    expect(left()).toBe(0);
  });

  test("power on, off (graceful shutdown) and reboot", async () => {
    const { ctx, left } = stub([
      {
        method: "POST",
        path: "/servers/42/actions/poweron",
        status: 201,
        reply: fx("poweronServer"),
      },
      {
        method: "POST",
        path: "/servers/42/actions/shutdown",
        status: 201,
        reply: fx("shutdownServer"),
      },
      {
        method: "POST",
        path: "/servers/42/actions/reboot",
        status: 201,
        reply: fx("rebootServer"),
      },
    ]);
    await servers.power?.(ctx, "42", "on");
    await servers.power?.(ctx, "42", "off");
    await servers.power?.(ctx, "42", "reboot");
    expect(left()).toBe(0);
  });

  test("setCarrier merges the carrier into the existing labels (PUT replaces all)", async () => {
    const existing = fx("getServer");
    existing.server.labels = { environment: "prod" };
    const { ctx, left } = stub([
      { method: "GET", path: "/servers/42", reply: existing },
      {
        method: "PUT",
        path: "/servers/42",
        body: { labels: { environment: "prod", ...CARRIER } },
        reply: fx("updateServer"),
      },
    ]);
    await servers.setCarrier?.(ctx, "42", FLEET, TOKEN);
    expect(left()).toBe(0);
  });
});

// ---------------------------------------------------------------------------

describe("reserved IPs (Primary IPs)", () => {
  test("create: an unassigned IPv4 that outlives its server, carrier in labels and name", async () => {
    const { ctx, left } = stub([
      {
        method: "POST",
        path: "/primary_ips",
        body: {
          name: `ip-cf-${FLEET}-${TOKEN}`,
          type: "ipv4",
          location: "fsn1",
          auto_delete: false,
          labels: CARRIER,
        },
        status: 201,
        reply: fx("createPrimaryIp"),
      },
    ]);
    const ip = await ips.create(ctx, {
      name: "ip",
      location: "fsn1",
      fleetId: FLEET,
      token: TOKEN,
    });
    expect(left()).toBe(0);
    expect(ip).toEqual({
      providerId: "42",
      ip: "198.51.100.7",
      location: "fsn1",
      carrier: { fleetId: FLEET, token: TOKEN },
      labels: CARRIER,
      createdAt: Date.parse("2016-01-30T23:50:00Z"),
    });
  });

  test("a 409 uniqueness_error on create returns the IP found by token", async () => {
    const { ctx, left } = stub([
      {
        method: "POST",
        path: "/primary_ips",
        body: expect.anything(),
        status: 409,
        reply: errorBody("uniqueness_error", "name is already used"),
      },
      {
        method: "GET",
        path: "/primary_ips",
        query: BY_TOKEN,
        reply: fx("listPrimaryIps.byToken"),
      },
    ]);
    const ip = await ips.create(ctx, {
      name: "ip",
      location: "fsn1",
      fleetId: FLEET,
      token: TOKEN,
    });
    expect(left()).toBe(0);
    expect(ip.providerId).toBe("42");
    expect(ip.serverId).toBe("17");
  });

  test("findByToken lists by label selector", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "/primary_ips",
        query: BY_TOKEN,
        reply: fx("listPrimaryIps.byToken"),
      },
    ]);
    const found = await ips.findByToken(ctx, TOKEN);
    expect(found?.carrier).toEqual({ fleetId: FLEET, token: TOKEN });
  });

  test("delete of an unassigned IP is a plain DELETE", async () => {
    const { ctx, left } = stub([
      {
        method: "GET",
        path: "/primary_ips/42",
        reply: fx("getPrimaryIp.unassigned"),
      },
      { method: "DELETE", path: "/primary_ips/42", status: 204 },
    ]);
    await ips.delete(ctx, "42");
    expect(left()).toBe(0);
  });

  test("delete unassigns first when its server is off", async () => {
    const { ctx, left } = stub([
      { method: "GET", path: "/primary_ips/42", reply: fx("getPrimaryIp") },
      { method: "GET", path: "/servers/17", reply: fx("getServer.off") },
      {
        method: "POST",
        path: "/primary_ips/42/actions/unassign",
        status: 201,
        reply: fx("unassignPrimaryIp"),
      },
      { method: "DELETE", path: "/primary_ips/42", status: 204 },
    ]);
    await ips.delete(ctx, "42");
    expect(left()).toBe(0);
  });

  test("delete unassigns first when its server is gone", async () => {
    const { ctx, left } = stub([
      { method: "GET", path: "/primary_ips/42", reply: fx("getPrimaryIp") },
      {
        method: "GET",
        path: "/servers/17",
        status: 404,
        reply: errorBody("not_found", "server with ID '17' not found"),
      },
      {
        method: "POST",
        path: "/primary_ips/42/actions/unassign",
        status: 201,
        reply: fx("unassignPrimaryIp"),
      },
      { method: "DELETE", path: "/primary_ips/42", status: 204 },
    ]);
    await ips.delete(ctx, "42");
    expect(left()).toBe(0);
  });

  test("delete while the server is still deleting: must_be_unassigned is busy (retried)", async () => {
    const deleting = fx("getServer");
    deleting.server.status = "deleting";
    const { ctx, left } = stub([
      { method: "GET", path: "/primary_ips/42", reply: fx("getPrimaryIp") },
      { method: "GET", path: "/servers/17", reply: deleting },
      {
        method: "DELETE",
        path: "/primary_ips/42",
        status: 422,
        reply: errorBody(
          "must_be_unassigned",
          "Error when IP is still assigned to a Resource",
        ),
      },
    ]);
    const e = (await thrown(ips.delete(ctx, "42"))) as ProviderCallError;
    expect(left()).toBe(0);
    expect(e.code).toBe("must_be_unassigned");
    expect(hz.classify(e)).toBe("busy");
  });

  test("delete right after its own unassign: must_be_unassigned is busy (retried)", async () => {
    const { ctx, left } = stub([
      { method: "GET", path: "/primary_ips/42", reply: fx("getPrimaryIp") },
      { method: "GET", path: "/servers/17", reply: fx("getServer.off") },
      {
        method: "POST",
        path: "/primary_ips/42/actions/unassign",
        status: 201,
        reply: fx("unassignPrimaryIp"),
      },
      {
        method: "DELETE",
        path: "/primary_ips/42",
        status: 422,
        reply: errorBody(
          "must_be_unassigned",
          "Error when IP is still assigned to a Resource",
        ),
      },
    ]);
    const e = (await thrown(ips.delete(ctx, "42"))) as ProviderCallError;
    expect(left()).toBe(0);
    expect(hz.classify(e)).toBe("busy");
  });

  test("delete leaves an IP on a running server assigned; the refusal is busy, so it ends deleteStuck, not failed", async () => {
    const { ctx, left } = stub([
      { method: "GET", path: "/primary_ips/42", reply: fx("getPrimaryIp") },
      { method: "GET", path: "/servers/17", reply: fx("getServer") },
      {
        method: "DELETE",
        path: "/primary_ips/42",
        status: 422,
        reply: errorBody(
          "must_be_unassigned",
          "Error when IP is still assigned to a Resource",
        ),
      },
    ]);
    const e = (await thrown(ips.delete(ctx, "42"))) as ProviderCallError;
    expect(left()).toBe(0);
    expect(hz.classify(e)).toBe("busy");
  });

  test("deleteOwned refuses FOREIGN for another fleet's IP and sends no DELETE", async () => {
    const { ctx, left } = stub([
      {
        method: "GET",
        path: "/primary_ips/42",
        reply: fx("getPrimaryIp.foreign"),
      },
    ]);
    const e = await thrown(
      deleteOwned(hz, "reservedIp", ctx, { id: "42", fleetId: FLEET }),
    );
    expect((e as FleetError).data.code).toBe("FOREIGN");
    expect(left()).toBe(0);
  });

  test("setCarrier merges into the existing labels", async () => {
    const existing = fx("getPrimaryIp");
    existing.primary_ip.labels = { environment: "prod" };
    const { ctx, left } = stub([
      { method: "GET", path: "/primary_ips/42", reply: existing },
      {
        method: "PUT",
        path: "/primary_ips/42",
        body: { labels: { environment: "prod", ...CARRIER } },
        reply: fx("updatePrimaryIp"),
      },
    ]);
    await ips.setCarrier?.(ctx, "42", FLEET, TOKEN);
    expect(left()).toBe(0);
  });
});

// ---------------------------------------------------------------------------

describe("firewalls", () => {
  test("create maps the rules and carries the carrier in labels and name", async () => {
    const { ctx, left } = stub([
      {
        method: "POST",
        path: "/firewalls",
        body: {
          name: `web-cf-${FLEET}-${TOKEN}`,
          labels: CARRIER,
          rules: [
            {
              direction: "in",
              protocol: "tcp",
              port: "22",
              source_ips: ["192.0.2.0/24"],
            },
            {
              direction: "in",
              protocol: "udp",
              port: "1-65535",
              source_ips: ["0.0.0.0/0", "::/0"],
            },
            {
              direction: "in",
              protocol: "icmp",
              source_ips: ["0.0.0.0/0"],
            },
            {
              direction: "out",
              protocol: "tcp",
              port: "8000-8100",
              destination_ips: ["198.51.100.0/24"],
            },
          ],
        },
        status: 201,
        reply: fx("createFirewall"),
      },
    ]);
    const fw = await firewalls.create(ctx, {
      name: "web",
      inbound: [
        { protocol: "tcp", ports: "22", sources: ["192.0.2.0/24"] },
        { protocol: "udp", sources: ["0.0.0.0/0", "::/0"] },
        { protocol: "icmp", sources: ["0.0.0.0/0"] },
      ],
      outbound: [
        { protocol: "tcp", ports: "8000-8100", sources: ["198.51.100.0/24"] },
      ],
      fleetId: FLEET,
      token: TOKEN,
    });
    expect(left()).toBe(0);
    expect(fw).toEqual({
      providerId: "42",
      name: `web-cf-${FLEET}-${TOKEN}`,
      carrier: { fleetId: FLEET, token: TOKEN },
      labels: CARRIER,
      createdAt: Date.parse("2016-01-30T23:55:00Z"),
    });
  });

  test("a 409 uniqueness_error on create returns the firewall found by token", async () => {
    const { ctx, left } = stub([
      {
        method: "POST",
        path: "/firewalls",
        body: expect.anything(),
        status: 409,
        reply: errorBody("uniqueness_error", "name is already used"),
      },
      {
        method: "GET",
        path: "/firewalls",
        query: BY_TOKEN,
        reply: fx("listFirewalls.byToken"),
      },
    ]);
    const fw = await firewalls.create(ctx, {
      name: "web",
      inbound: [],
      fleetId: FLEET,
      token: TOKEN,
    });
    expect(left()).toBe(0);
    expect(fw.providerId).toBe("42");
  });

  test("an icmp rule with ports is refused before any request", async () => {
    const { ctx } = stub([]);
    const e = await thrown(
      firewalls.create(ctx, {
        name: "web",
        inbound: [{ protocol: "icmp", ports: "8", sources: ["0.0.0.0/0"] }],
        fleetId: FLEET,
        token: TOKEN,
      }),
    );
    expect((e as FleetError).data.code).toBe("VALIDATION");
  });

  test("update sets the rules; attach and detach apply and remove a server", async () => {
    const server = [{ type: "server", server: { id: 42 } }];
    const { ctx, left } = stub([
      {
        method: "POST",
        path: "/firewalls/38/actions/set_rules",
        body: {
          rules: [
            {
              direction: "in",
              protocol: "tcp",
              port: "443",
              source_ips: ["0.0.0.0/0"],
            },
          ],
        },
        status: 201,
        reply: fx("setFirewallRules"),
      },
      {
        method: "POST",
        path: "/firewalls/38/actions/apply_to_resources",
        body: { apply_to: server },
        status: 201,
        reply: fx("applyFirewallToResources"),
      },
      {
        method: "POST",
        path: "/firewalls/38/actions/remove_from_resources",
        body: { remove_from: server },
        status: 201,
        reply: fx("removeFirewallFromResources"),
      },
    ]);
    await firewalls.update(ctx, "38", {
      inbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
    });
    await firewalls.attach(ctx, "38", "42");
    await firewalls.detach(ctx, "38", "42");
    expect(left()).toBe(0);
  });

  test("attach takes the documented firewall_already_applied as done; any other refusal throws", async () => {
    // Hetzner Cloud API reference, Firewall Actions, "Apply to Resources",
    // operation specific errors: 422 `firewall_already_applied`, "Firewall
    // is already applied to resource". Unverified live.
    const apply = {
      method: "POST",
      path: "/firewalls/38/actions/apply_to_resources",
      body: { apply_to: [{ type: "server", server: { id: 42 } }] },
      status: 422,
    };
    const { ctx, left } = stub([
      {
        ...apply,
        reply: errorBody(
          "firewall_already_applied",
          "Firewall is already applied to resource",
        ),
      },
      {
        ...apply,
        reply: errorBody(
          "incompatible_network_type",
          "The network type of the resource is not supported by Firewalls",
        ),
      },
    ]);
    await firewalls.attach(ctx, "38", "42");
    const e = await thrown(firewalls.attach(ctx, "38", "42"));
    expect(e).toBeInstanceOf(ProviderCallError);
    expect((e as ProviderCallError).code).toBe("incompatible_network_type");
    expect(left()).toBe(0);
  });

  test("findByToken, delete, and FOREIGN", async () => {
    const { ctx, left } = stub([
      {
        method: "GET",
        path: "/firewalls",
        query: BY_TOKEN,
        reply: fx("listFirewalls.byToken"),
      },
      { method: "GET", path: "/firewalls/42", reply: fx("getFirewall") },
      { method: "DELETE", path: "/firewalls/42", status: 204 },
      {
        method: "GET",
        path: "/firewalls/42",
        reply: fx("getFirewall.foreign"),
      },
    ]);
    expect((await firewalls.findByToken(ctx, TOKEN))?.providerId).toBe("42");
    expect(
      await deleteOwned(hz, "firewall", ctx, { id: "42", fleetId: FLEET }),
    ).toBe("deleted");
    const e = await thrown(
      deleteOwned(hz, "firewall", ctx, { id: "42", fleetId: FLEET }),
    );
    expect((e as FleetError).data.code).toBe("FOREIGN");
    expect(left()).toBe(0);
  });

  test("setCarrier merges into the existing labels", async () => {
    const existing = fx("getFirewall");
    existing.firewall.labels = { team: "a" };
    const { ctx, left } = stub([
      { method: "GET", path: "/firewalls/42", reply: existing },
      {
        method: "PUT",
        path: "/firewalls/42",
        body: { labels: { team: "a", ...CARRIER } },
        reply: fx("updateFirewall"),
      },
    ]);
    await firewalls.setCarrier?.(ctx, "42", FLEET, TOKEN);
    expect(left()).toBe(0);
  });
});

// ---------------------------------------------------------------------------

describe("firewalls: outbound omitted vs empty", () => {
  const input = {
    name: "web",
    inbound: [
      { protocol: "tcp" as const, ports: "22", sources: ["0.0.0.0/0"] },
    ],
    fleetId: FLEET,
    token: TOKEN,
  };
  const inRule = {
    direction: "in",
    protocol: "tcp",
    port: "22",
    source_ips: ["0.0.0.0/0"],
  };

  test("omitted: no out rules, which Hetzner reads as all outbound allowed", async () => {
    const { ctx, left } = stub([
      {
        method: "POST",
        path: "/firewalls",
        body: {
          name: `web-cf-${FLEET}-${TOKEN}`,
          labels: CARRIER,
          rules: [inRule],
        },
        status: 201,
        reply: fx("createFirewall"),
      },
      {
        method: "POST",
        path: "/firewalls/38/actions/set_rules",
        body: { rules: [inRule] },
        status: 201,
        reply: fx("setFirewallRules"),
      },
    ]);
    await firewalls.create(ctx, input);
    await firewalls.update(ctx, "38", { inbound: input.inbound });
    expect(left()).toBe(0);
  });

  test("[] (deny all) can't be expressed: CAPABILITY before any request", async () => {
    const { ctx } = stub([]);
    for (const p of [
      firewalls.create(ctx, { ...input, outbound: [] }),
      firewalls.update(ctx, "38", { inbound: input.inbound, outbound: [] }),
    ]) {
      expect(await thrown(p)).toMatchObject({
        data: { code: "CAPABILITY", capability: "firewalls.outbound" },
      });
    }
  });
});

describe("SSH keys", () => {
  test("create carries the carrier in labels and name", async () => {
    const { ctx, left } = stub([
      {
        method: "POST",
        path: "/ssh_keys",
        body: {
          name: `deploy-cf-${FLEET}-${TOKEN}`,
          public_key: "ssh-rsa AAAjjk76kgf...Xt",
          labels: CARRIER,
        },
        status: 201,
        reply: fx("createSshKey"),
      },
    ]);
    const key = await keys.create(ctx, {
      name: "deploy",
      publicKey: "ssh-rsa AAAjjk76kgf...Xt",
      fleetId: FLEET,
      token: TOKEN,
    });
    expect(left()).toBe(0);
    expect(key).toEqual({
      providerId: "42",
      name: `deploy-cf-${FLEET}-${TOKEN}`,
      fingerprint: "b7:2f:30:a0:2f:6c:58:6c:21:04:58:61:ba:06:3b:2f",
      carrier: { fleetId: FLEET, token: TOKEN },
      labels: CARRIER,
      createdAt: Date.parse("2016-01-30T23:55:00Z"),
    });
  });

  const duplicateKey = {
    method: "POST",
    path: "/ssh_keys",
    body: expect.anything(),
    status: 409,
    // The reference's documented uniqueness_error example.
    reply: {
      error: {
        code: "uniqueness_error",
        message: "SSH key with the same fingerprint already exists",
        details: { fields: [{ name: "public_key" }] },
      },
    },
  } satisfies Expected;
  const keyInput = {
    name: "deploy",
    publicKey: "ssh-rsa AAAjjk76kgf...Xt",
    fleetId: FLEET,
    token: TOKEN,
  };

  test("a 409 answered by our token returns the key (a retried create)", async () => {
    const { ctx, left } = stub([
      duplicateKey,
      {
        method: "GET",
        path: "/ssh_keys",
        query: BY_TOKEN,
        reply: fx("listSshKeys.byToken"),
      },
    ]);
    expect((await keys.create(ctx, keyInput)).providerId).toBe("42");
    expect(left()).toBe(0);
  });

  test("a public key already in the project under no token of ours is VALIDATION, naming no ids or tokens", async () => {
    const { ctx, left } = stub([
      duplicateKey,
      {
        method: "GET",
        path: "/ssh_keys",
        query: BY_TOKEN,
        reply: { ...fx("listSshKeys.byToken"), ssh_keys: [] },
      },
    ]);
    const e = (await thrown(keys.create(ctx, keyInput))) as FleetError;
    expect(left()).toBe(0);
    expect(e).toBeInstanceOf(FleetError);
    expect(e.data.code).toBe("VALIDATION");
    expect(e.message).toMatch(/already exists in this project/);
    expect(e.message).toMatch(/another fleet/);
    for (const secret of [TOKEN, FLEET, API_TOKEN, "42", "AAAjjk76kgf"]) {
      expect(e.message).not.toContain(secret);
    }
  });

  test("findByToken, get, and FOREIGN", async () => {
    const { ctx, left } = stub([
      {
        method: "GET",
        path: "/ssh_keys",
        query: BY_TOKEN,
        reply: fx("listSshKeys.byToken"),
      },
      { method: "GET", path: "/ssh_keys/42", reply: fx("getSshKey.foreign") },
    ]);
    expect((await keys.findByToken(ctx, TOKEN))?.fingerprint).toBe(
      "b7:2f:30:a0:2f:6c:58:6c:21:04:58:61:ba:06:3b:2f",
    );
    const e = await thrown(
      deleteOwned(hz, "sshKey", ctx, { id: "42", fleetId: FLEET }),
    );
    expect((e as FleetError).data.code).toBe("FOREIGN");
    expect(left()).toBe(0);
  });

  test("setCarrier merges into the existing labels", async () => {
    const { ctx, left } = stub([
      { method: "GET", path: "/ssh_keys/2323", reply: fx("updateSshKey") },
      {
        method: "PUT",
        path: "/ssh_keys/2323",
        body: { labels: { key: "value", ...CARRIER } },
        reply: fx("updateSshKey"),
      },
    ]);
    await keys.setCarrier?.(ctx, "2323", FLEET, TOKEN);
    expect(left()).toBe(0);
  });
});

// ---------------------------------------------------------------------------

describe("images", () => {
  test("snapshot: create_image with the carrier in labels", async () => {
    const { ctx, left } = stub([
      {
        method: "POST",
        path: "/servers/42/actions/create_image",
        body: { type: "snapshot", description: "golden", labels: CARRIER },
        status: 201,
        reply: fx("createServerImage"),
      },
    ]);
    const image = await images.snapshot(ctx, {
      serverId: "42",
      name: "golden",
      location: "fsn1",
      fleetId: FLEET,
      token: TOKEN,
    });
    expect(left()).toBe(0);
    expect(image).toEqual({
      providerId: "4711",
      name: "golden",
      state: "pending",
      carrier: { fleetId: FLEET, token: TOKEN },
      labels: CARRIER,
      createdAt: Date.parse("2016-01-30T23:50:00Z"),
    });
  });

  test("findByToken lists snapshots by label selector; FOREIGN refused", async () => {
    const { ctx, left } = stub([
      {
        method: "GET",
        path: "/images",
        query: { ...BY_TOKEN, type: "snapshot" },
        reply: fx("listImages.byToken"),
      },
      { method: "GET", path: "/images/42", reply: fx("getImage") },
      { method: "DELETE", path: "/images/42", status: 204 },
      { method: "GET", path: "/images/42", reply: fx("getImage.foreign") },
    ]);
    const found = await images.findByToken(ctx, TOKEN);
    expect(found).toMatchObject({ providerId: "42", state: "available" });
    expect(
      await deleteOwned(hz, "image", ctx, { id: "42", fleetId: FLEET }),
    ).toBe("deleted");
    const e = await thrown(
      deleteOwned(hz, "image", ctx, { id: "42", fleetId: FLEET }),
    );
    expect((e as FleetError).data.code).toBe("FOREIGN");
    expect(left()).toBe(0);
  });

  test("list reads snapshots only", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "/images",
        query: { type: "snapshot", page: "1", per_page: "50" },
        reply: fx("listImages.byToken"),
      },
    ]);
    const listed = await images.list(ctx, {});
    expect(listed.items.map((i) => i.providerId)).toEqual(["42"]);
  });

  test("setCarrier merges into the existing labels", async () => {
    const { ctx, left } = stub([
      { method: "GET", path: "/images/4711", reply: fx("updateImage") },
      {
        method: "PUT",
        path: "/images/4711",
        body: { labels: { key: "value", ...CARRIER } },
        reply: fx("updateImage"),
      },
    ]);
    await images.setCarrier?.(ctx, "4711", FLEET, TOKEN);
    expect(left()).toBe(0);
  });

  test("resolveBase gives the system image's name, which resolves per architecture", async () => {
    const { ctx, left } = stub([
      {
        method: "GET",
        path: "/images",
        query: {
          type: "system",
          name: "ubuntu-24.04",
          page: "1",
          per_page: "50",
        },
        reply: fx("listImages.system"),
      },
      {
        method: "GET",
        path: "/images",
        query: { type: "system", name: "nope-1", page: "1", per_page: "50" },
        reply: fx("listImages.empty"),
      },
    ]);
    expect(await images.resolveBase(ctx, "ubuntu-24.04", "fsn1")).toBe(
      "ubuntu-24.04",
    );
    const e = await thrown(images.resolveBase(ctx, "nope-1", "fsn1"));
    expect((e as FleetError).data.code).toBe("NOT_FOUND");
    expect(left()).toBe(0);
  });
});

// ---------------------------------------------------------------------------

describe("catalog", () => {
  test("locations: city, country, coordinates; every location takes a boot script", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "/locations",
        query: { page: "1", per_page: "50" },
        reply: fx("listLocations"),
      },
    ]);
    expect(await hz.catalog.locations(ctx)).toEqual([
      {
        code: "fsn1",
        city: "Falkenstein",
        country: "DE",
        lat: 50.47612,
        lon: 12.370071,
        bootScript: true,
      },
    ]);
  });

  const typeRequests = (types: unknown): Expected[] => [
    {
      method: "GET",
      path: "/server_types",
      query: { page: "1", per_page: "50" },
      reply: types,
    },
    { method: "GET", path: "/pricing", reply: fx("getPricing") },
  ];

  test("types: net prices per location, raw stock, the account's currency", async () => {
    const { ctx, left } = stub(typeRequests(fx("listServerTypes")));
    const types = await hz.catalog.types(ctx, {});
    expect(left()).toBe(0);
    expect(types).toEqual([
      {
        type: "cpx22",
        cpus: 2,
        memoryMb: 4096,
        diskGb: 80,
        arch: "x86",
        family: "Shared vCPU",
        locations: [
          {
            code: "fsn1",
            available: true,
            hourly: "1.0000",
            monthly: "1.0000",
            gross: { hourly: "1.1900", monthly: "1.1900" },
          },
          {
            code: "nbg1",
            available: false,
            hourly: "1.0000",
            monthly: "1.0000",
            gross: { hourly: "1.1900", monthly: "1.1900" },
            deprecation: {
              announced: Date.parse("2018-02-28T00:00:00Z"),
              unavailableAfter: Date.parse("2018-05-31T00:00:00Z"),
            },
          },
        ],
        currency: "EUR",
        pricesComplete: true,
      },
      {
        type: "cax11",
        cpus: 2,
        memoryMb: 4096,
        diskGb: 40,
        arch: "arm",
        family: "Shared vCPU",
        locations: [
          {
            code: "fsn1",
            available: false,
            hourly: "1.0000",
            monthly: "1.0000",
            gross: { hourly: "1.1900", monthly: "1.1900" },
          },
        ],
        currency: "EUR",
        pricesComplete: true,
      },
    ]);
  });

  test("types: the filter narrows types (with *) and locations", async () => {
    const { ctx } = stub(typeRequests(fx("listServerTypes")));
    const types = await hz.catalog.types(ctx, {
      types: ["cp*"],
      locations: ["nbg1"],
    });
    expect(types.map((t) => [t.type, t.locations.map((l) => l.code)])).toEqual([
      ["cpx22", ["nbg1"]],
    ]);
  });

  test("types: past a location's unavailable_after the type is not available there", async () => {
    const list = fx("listServerTypes");
    list.server_types[0].locations[0].deprecation = {
      announced: "2026-06-01T00:00:00Z",
      unavailable_after: "2026-12-01T00:00:00Z",
    };
    const { ctx } = stub(typeRequests(list));
    const [cpx] = await hz.catalog.types(ctx, {});
    expect(cpx?.locations[0]).toMatchObject({ code: "fsn1", available: false });
  });

  test("types: a type deprecated in every location is deprecated, by its last dates", async () => {
    const list = fx("listServerTypes");
    list.server_types[0].locations[0].deprecation = {
      announced: "2026-06-01T00:00:00Z",
      unavailable_after: "2027-03-01T00:00:00Z",
    };
    const { ctx } = stub(typeRequests(list));
    const [cpx, cax] = await hz.catalog.types(ctx, {});
    expect(cpx?.deprecation).toEqual({
      announced: Date.parse("2026-06-01T00:00:00Z"),
      unavailableAfter: Date.parse("2027-03-01T00:00:00Z"),
    });
    expect(cpx?.locations[0]?.available).toBe(true);
    expect(cax?.deprecation).toBeUndefined();
  });

  test("types: a location with no price makes the prices incomplete", async () => {
    const list = fx("listServerTypes");
    list.server_types[0].prices = list.server_types[0].prices.slice(0, 1);
    const { ctx } = stub(typeRequests(list));
    const [cpx] = await hz.catalog.types(ctx, {});
    expect(cpx?.pricesComplete).toBe(false);
    expect(cpx?.locations[1]).toMatchObject({ code: "nbg1", available: false });
    expect(cpx?.locations[1]?.hourly).toBeUndefined();
  });

  test("types: pricesComplete is judged on the locations asked for", async () => {
    const list = fx("listServerTypes");
    list.server_types[0].prices = list.server_types[0].prices.slice(0, 1);
    const { ctx } = stub(typeRequests(list));
    const [cpx] = await hz.catalog.types(ctx, { locations: ["fsn1"] });
    expect(cpx?.locations.map((l) => l.code)).toEqual(["fsn1"]);
    expect(cpx?.pricesComplete).toBe(true);
  });

  test("locationExtras: the gross prices and the location's own deprecation, raw", () => {
    const [cpx] = fx("listServerTypes").server_types;
    expect(locationExtras(cpx, "fsn1")).toEqual({
      gross: { hourly: "1.1900", monthly: "1.1900" },
    });
    expect(locationExtras(cpx, "nbg1")).toEqual({
      gross: { hourly: "1.1900", monthly: "1.1900" },
      deprecation: {
        announced: Date.parse("2018-02-28T00:00:00Z"),
        unavailableAfter: Date.parse("2018-05-31T00:00:00Z"),
      },
    });
    expect(locationExtras(cpx, "hel1")).toEqual({});
  });

  test("types: each location carries its gross price and its own deprecation beside the net one", async () => {
    const { ctx } = stub(typeRequests(fx("listServerTypes")));
    const [cpx] = await hz.catalog.types(ctx, {});
    expect(cpx?.locations).toEqual([
      {
        code: "fsn1",
        available: true,
        hourly: "1.0000",
        monthly: "1.0000",
        gross: { hourly: "1.1900", monthly: "1.1900" },
      },
      {
        code: "nbg1",
        available: false,
        hourly: "1.0000",
        monthly: "1.0000",
        gross: { hourly: "1.1900", monthly: "1.1900" },
        deprecation: {
          announced: Date.parse("2018-02-28T00:00:00Z"),
          unavailableAfter: Date.parse("2018-05-31T00:00:00Z"),
        },
      },
    ]);
  });

  test("types: a pricing reply with no currency is refused, not priced in nothing", async () => {
    const pricing = fx("getPricing");
    delete pricing.pricing.currency;
    const { ctx } = stub([
      ...typeRequests(fx("listServerTypes")).slice(0, 1),
      { method: "GET", path: "/pricing", reply: pricing },
    ]);
    const e = (await thrown(hz.catalog.types(ctx, {}))) as ProviderCallError;
    expect(e).toBeInstanceOf(ProviderCallError);
    expect(e.message).toBe("the pricing reply held no currency");
    expect(hz.classify(e)).toBe("transient");
  });

  test("types: a listing cut at its page cap throws a transient incomplete_listing error", async () => {
    const pages: Expected[] = [];
    for (let page = 1; page <= 20; page++) {
      const reply = fx("listServerTypes");
      reply.meta.pagination = {
        ...reply.meta.pagination,
        page,
        next_page: page + 1,
      };
      pages.push({
        method: "GET",
        path: "/server_types",
        query: { page: String(page), per_page: "50" },
        reply,
      });
    }
    const { ctx, warn, left } = stub(pages);
    // A cut catalog would read as withdrawn types: it is an error, retried.
    const e = (await thrown(hz.catalog.types(ctx, {}))) as ProviderCallError;
    expect(e).toBeInstanceOf(ProviderCallError);
    expect(e).toMatchObject({ status: 0, code: "incomplete_listing" });
    expect(hz.classify(e)).toBe("transient");
    expect(left()).toBe(0);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toMatch(/20-page cap/);
  });
});

describe("listings that are cut or malformed", () => {
  const lookups: [
    string,
    string,
    string,
    Record<string, string>,
    (ctx: AdapterContext) => Promise<unknown>,
  ][] = [
    [
      "servers",
      "/servers",
      "servers",
      {},
      (ctx) => servers.findByToken(ctx, TOKEN),
    ],
    [
      "reserved IPs",
      "/primary_ips",
      "primary_ips",
      {},
      (ctx) => ips.findByToken(ctx, TOKEN),
    ],
    [
      "firewalls",
      "/firewalls",
      "firewalls",
      {},
      (ctx) => firewalls.findByToken(ctx, TOKEN),
    ],
    [
      "SSH keys",
      "/ssh_keys",
      "ssh_keys",
      {},
      (ctx) => keys.findByToken(ctx, TOKEN),
    ],
    [
      "images",
      "/images",
      "images",
      { type: "snapshot" },
      (ctx) => images.findByToken(ctx, TOKEN),
    ],
  ];

  test.each(lookups)(
    "%s: a token lookup whose page says more follow, with no match, throws a transient incomplete_listing error",
    async (_kind, path, key, query, find) => {
      const { ctx, left } = stub([
        {
          method: "GET",
          path,
          query: { ...query, ...BY_TOKEN },
          reply: {
            [key]: [],
            meta: { pagination: { page: 1, per_page: 50, next_page: 2 } },
          },
        },
      ]);
      const e = (await thrown(find(ctx))) as ProviderCallError;
      expect(e).toBeInstanceOf(ProviderCallError);
      expect(e).toMatchObject({ status: 0, code: "incomplete_listing" });
      expect(hz.classify(e)).toBe("transient");
      expect(left()).toBe(0);
    },
  );

  test.each(lookups)(
    "%s: a 2xx listing without its items throws a transient malformed_reply error",
    async (_kind, path, _key, query, find) => {
      const { ctx, left } = stub([
        {
          method: "GET",
          path,
          query: { ...query, ...BY_TOKEN },
          reply: { meta: { pagination: { page: 1, next_page: null } } },
        },
      ]);
      const e = (await thrown(find(ctx))) as ProviderCallError;
      expect(e).toBeInstanceOf(ProviderCallError);
      expect(e).toMatchObject({ status: 0, code: "malformed_reply" });
      expect(hz.classify(e)).toBe("transient");
      expect(left()).toBe(0);
    },
  );

  test("a catalog listing whose reply has no items is malformed, not empty", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "/locations",
        query: { page: "1", per_page: "50" },
        reply: { meta: { pagination: { page: 1, next_page: null } } },
      },
    ]);
    const e = await thrown(hz.catalog.locations(ctx));
    expect(e).toMatchObject({ status: 0, code: "malformed_reply" });
  });
});
