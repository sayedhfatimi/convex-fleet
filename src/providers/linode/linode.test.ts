/**
 * The Linode adapter against recorded replies, through a stub `fetch` that
 * records every request (method, path, query, X-Filter, body, auth header)
 * and answers from a queue. No network.
 *
 * Fixtures (`test/fixtures/linode/`), all documented: each is the example
 * reply of the named operation in `linode-api-openapi` 4.229.1
 * (github.com/linode/linode-api-openapi, `openapi.json`), adapted as noted.
 * "Carrier tags" means the example's `tags` replaced with this run's fleet
 * carrier (`convex-fleet-fleet:dev`, `convex-fleet-token:abcdefgh234567qz`;
 * `.foreign` files carry fleet `prod` instead).
 *
 * | File | Operation | Adaptation |
 * | --- | --- | --- |
 * | `postLinodeInstance.json` | post-linode-instance (`ex-legacy`) | carrier tags; `label` the carrier name; `status` `provisioning` (an enum value) |
 * | `getLinodeInstance[.foreign].json` | get-linode-instance (`ex-legacy`) | carrier tags |
 * | `getLinodeInstances.json` | get-linode-instances (`ex-legacy`) | carrier tags |
 * | `putLinodeInstance.json` | put-linode-instance (`ex-legacy`) | none |
 * | `getLinodeDisks.json` | get-linode-disks | a `swap` disk (a documented `filesystem` value) added before the example disk |
 * | `postReservedIp.json`, `getReservedIp.json` | post-reserved-ip, get-reserved-ip | carrier tags |
 * | `getReservedIps.json` | get-reserved-ips | carrier tags |
 * | `postFirewalls.json`, `getFirewall[.foreign].json`, `putFirewall.json` | get-firewall (post-firewalls publishes no example; it returns the same Firewall object) | carrier tags |
 * | `putFirewallRules.json` | the `rules` object of the get-firewall example (put-firewall-rules publishes none) | none |
 * | `getFirewalls.json` | get-firewalls (its example is one bare Firewall) | wrapped in the documented page envelope; carrier tags |
 * | `getFirewallDevices.json`, `postFirewallDevice.json` | get-firewall-devices, post-firewall-device | none |
 * | `postImage.json` | post-image | carrier tags; `status` `creating` (an enum value) |
 * | `getImage[.foreign].json`, `putImage.json` | get-image | carrier tags |
 * | `getImage.public.json` | get-image | a public image: `id` `linode/debian13`, `is_public` true, no tags or description |
 * | `getImages.json` | get-images | carrier tags |
 * | `getRegions.json` | get-regions | `Metadata` removed from `us-west`'s capabilities (a region without it) |
 * | `getRegionsAvailability.json` | get-regions-availability | two entries added for `g6-standard-2` (us-east available, us-southeast not) |
 * | `getLinodeTypes.json` | get-linode-types | the second `region_prices` id (`br-gru`) is `us-southeast`, a region of the regions example |
 * | `error.json` | the documented error body (`default` reply) | none |
 */
import { describe, expect, test, vi } from "vitest";
import errorBody from "../../../test/fixtures/linode/error.json";
import getFirewallForeign from "../../../test/fixtures/linode/getFirewall.foreign.json";
import getFirewall from "../../../test/fixtures/linode/getFirewall.json";
import getFirewallDevices from "../../../test/fixtures/linode/getFirewallDevices.json";
import getFirewalls from "../../../test/fixtures/linode/getFirewalls.json";
import getImageForeign from "../../../test/fixtures/linode/getImage.foreign.json";
import getImage from "../../../test/fixtures/linode/getImage.json";
import getImagePublic from "../../../test/fixtures/linode/getImage.public.json";
import getImages from "../../../test/fixtures/linode/getImages.json";
import getLinodeDisks from "../../../test/fixtures/linode/getLinodeDisks.json";
import getLinodeInstanceForeign from "../../../test/fixtures/linode/getLinodeInstance.foreign.json";
import getLinodeInstance from "../../../test/fixtures/linode/getLinodeInstance.json";
import getLinodeInstances from "../../../test/fixtures/linode/getLinodeInstances.json";
import getLinodeTypes from "../../../test/fixtures/linode/getLinodeTypes.json";
import getRegions from "../../../test/fixtures/linode/getRegions.json";
import getRegionsAvailability from "../../../test/fixtures/linode/getRegionsAvailability.json";
import getReservedIp from "../../../test/fixtures/linode/getReservedIp.json";
import getReservedIps from "../../../test/fixtures/linode/getReservedIps.json";
import postFirewallDevice from "../../../test/fixtures/linode/postFirewallDevice.json";
import postFirewalls from "../../../test/fixtures/linode/postFirewalls.json";
import postImage from "../../../test/fixtures/linode/postImage.json";
import postLinodeInstance from "../../../test/fixtures/linode/postLinodeInstance.json";
import regionRestricted from "../../../test/fixtures/linode/postLinodeInstance.regionRestricted.json";
import postReservedIp from "../../../test/fixtures/linode/postReservedIp.json";
import shutdownBusy from "../../../test/fixtures/linode/postShutdownLinodeInstance.busy.json";
import putFirewall from "../../../test/fixtures/linode/putFirewall.json";
import putFirewallRules from "../../../test/fixtures/linode/putFirewallRules.json";
import putImage from "../../../test/fixtures/linode/putImage.json";
import putLinodeInstance from "../../../test/fixtures/linode/putLinodeInstance.json";
import { asRequest } from "../../../test/requests.js";
import {
  isProviderCallError,
  type ProviderHttpError,
} from "../../shared/classify.js";
import { PROVIDER_REQUEST_TIMEOUT_MS } from "../../shared/http.js";
import { FleetError } from "../../shared/types.js";
import { deleteOwned } from "../guard.js";
import type { AdapterContext, CreateServerInput } from "../types.js";
import { LINODE_REQUEST_TIMEOUT_MS, PAGE_CAP } from "./http.js";
import { linodeAdapter } from "./index.js";

// ---------------------------------------------------------------------------
// The stub
// ---------------------------------------------------------------------------

const BASE = "https://linode.test/v4";
const TOKEN = "linode-test-token-0123456789";
const FLEET = "dev";
const ROW = "abcdefgh234567qz";
const OURS = ["convex-fleet-fleet:dev", "convex-fleet-token:abcdefgh234567qz"];

type Reply = {
  status?: number;
  json?: unknown;
  headers?: Record<string, string>;
};
type Call = {
  method: string;
  path: string;
  query: Record<string, string>;
  filter?: unknown;
  body?: unknown;
  auth: string | null;
};

function stub(replies: Reply[]) {
  const queue = [...replies];
  const calls: Call[] = [];
  const warnings: string[] = [];
  const fetchStub = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const text = await req.text();
    const filter = req.headers.get("x-filter");
    calls.push({
      method: req.method,
      path: `${url.origin}${url.pathname}`.slice(BASE.length),
      query: Object.fromEntries(url.searchParams),
      ...(filter === null ? {} : { filter: JSON.parse(filter) }),
      ...(text === "" ? {} : { body: JSON.parse(text) }),
      auth: req.headers.get("authorization"),
    });
    const reply = queue.shift();
    if (reply === undefined) {
      return new Response(
        JSON.stringify({ errors: [{ reason: "no reply" }] }),
        {
          status: 599,
        },
      );
    }
    return new Response(JSON.stringify(reply.json ?? {}), {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json", ...reply.headers },
    });
  };
  const ctx: AdapterContext = {
    credentials: { token: TOKEN },
    fetch: fetchStub as typeof fetch,
    now: Date.UTC(2026, 11, 10),
    endpoint: BASE,
    warn: (m) => warnings.push(m),
  };
  return {
    ctx,
    calls,
    warnings,
    /** Every request carried the bearer token, and every reply was used. */
    done() {
      for (const c of calls) expect(c.auth).toBe(`Bearer ${TOKEN}`);
      expect(queue).toEqual([]);
    },
  };
}

const page = { page: "1", page_size: "500" };

/** `GET /tags/{label}` for a tag no object carries. */
const emptyTag = { json: { data: [], page: 1, pages: 1, results: 0 } };

/** The tag requests a delete made. */
const tagCalls = (calls: Call[]) =>
  calls
    .filter((c) => c.path.startsWith("/tags/"))
    .map((c) => `${c.method} ${c.path}`);

/** A delete cleans up its token tag only; the shared fleet tag stays. */
const TOKEN_TAG_ONLY = [
  "GET /tags/convex-fleet-token:abcdefgh234567qz",
  "DELETE /tags/convex-fleet-token:abcdefgh234567qz",
];

/** The body of the `i`th request; throws if there was none. */
function bodyAt(calls: Call[], i: number): unknown {
  const c = calls[i];
  if (c === undefined) throw new Error(`no request ${i}`);
  return c.body;
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

async function fleetCode(p: Promise<unknown>): Promise<string> {
  const e = await rejection(p);
  if (e instanceof FleetError) return e.data.code;
  throw e;
}

function serverInput(over: Partial<CreateServerInput> = {}): CreateServerInput {
  return {
    name: "web",
    location: "us-east",
    serverType: "g6-standard-1",
    image: "linode/debian13",
    firewallIds: [],
    sshKeys: {
      providerIds: [],
      inline: ["ssh-ed25519 AAAAexample user@example.com"],
    },
    fleetId: FLEET,
    token: ROW,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

describe("capabilities", () => {
  test("are declared as the audit establishes", () => {
    expect(linodeAdapter.provider).toBe("linode");
    expect(linodeAdapter.capabilities).toEqual({
      reservedIps: { attach: "atCreate", pinsLocation: true },
      scope: { firewall: "account", sshKey: "account" },
      firewalls: { attach: "atCreate", outbound: true, denyAllOutbound: true },
      sshKeys: "inline",
      images: { regional: false, copy: false, snapshotReboots: false },
      power: true,
      stock: true,
      quotas: false,
      prices: "complete",
      bootScript: {
        encoding: "base64",
        maxBytes: 49_149,
        gate: "locationCapability",
      },
      carriers: {
        server: "tags",
        reservedIp: "none",
        firewall: "tags",
        sshKey: "none",
        image: "tags",
      },
      failover: { capacity: true, quota: false },
    });
  });

  test("has no group or method for what it does not declare", () => {
    expect(linodeAdapter.sshKeys).toBeUndefined();
    expect(linodeAdapter.catalog.quotas).toBeUndefined();
    expect(linodeAdapter.images?.copy).toBeUndefined();
    expect(linodeAdapter.reservedIps?.attach).toBeUndefined();
    expect(linodeAdapter.reservedIps?.detach).toBeUndefined();
    expect(linodeAdapter.reservedIps?.setCarrier).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

describe("classify", () => {
  const reason = "fieldname must be a valid value";
  test.each([
    [401, "credentials"],
    [403, "credentials"],
    [404, "notFound"],
    [429, "rateLimited"],
    [400, "validation"],
    [409, "busy"],
    [500, "transient"],
    [502, "transient"],
    [503, "transient"],
    [0, "transient"],
  ] as const)("%i is %s", (status, cls) => {
    expect(linodeAdapter.classify({ status, message: reason })).toBe(cls);
  });

  test("capacity and quota are never returned before Task 19 proves a matcher", () => {
    for (const message of [
      "No capacity in this region",
      "Plan is not available in this region",
      "Account limit reached",
    ]) {
      for (const status of [400, 403, 503]) {
        expect(["capacity", "quota"]).not.toContain(
          linodeAdapter.classify({ status, message }),
        );
      }
    }
  });

  test("a prototype key as a code does not misclassify", () => {
    expect(
      linodeAdapter.classify({
        status: 400,
        code: "constructor",
        message: "x",
      }),
    ).toBe("validation");
  });

  test("the documented error body becomes the message, scrubbed of the token", async () => {
    const s = stub([
      {
        status: 400,
        json: { errors: [{ reason: `bad token ${TOKEN}`, field: "label" }] },
      },
    ]);
    const e = await rejection(linodeAdapter.servers.get(s.ctx, "123"));
    expect(isProviderCallError(e)).toBe(true);
    if (!isProviderCallError(e)) return;
    expect(e.status).toBe(400);
    expect(e.message).toContain("bad token");
    expect(e.message).not.toContain(TOKEN);
    expect(linodeAdapter.classify(e)).toBe("validation");
  });

  // Linode was the slowest provider live (Task 19), so its requests get a
  // longer timeout than the shared default.
  test("every request carries Linode's own, longer timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const s = stub([{ status: 200, json: getLinodeInstance }]);
    await linodeAdapter.servers.get(s.ctx, "123");
    expect(timeout.mock.calls).toEqual([[LINODE_REQUEST_TIMEOUT_MS]]);
    expect(LINODE_REQUEST_TIMEOUT_MS).toBeGreaterThan(
      PROVIDER_REQUEST_TIMEOUT_MS,
    );
    timeout.mockRestore();
  });

  test("a 429 carries its Retry-After", async () => {
    const s = stub([
      { status: 429, json: errorBody, headers: { "retry-after": "7" } },
    ]);
    const e = await rejection(linodeAdapter.servers.get(s.ctx, "123"));
    expect(isProviderCallError(e) && e.retryAfter).toBe(7);
    expect(isProviderCallError(e) && linodeAdapter.classify(e)).toBe(
      "rateLimited",
    );
  });

  test("a request without a token is refused before any call", async () => {
    const s = stub([]);
    const ctx = {
      ...s.ctx,
      credentials: { accessKeyId: "a", secretAccessKey: "b" },
    };
    expect(await fleetCode(linodeAdapter.servers.get(ctx, "123"))).toBe(
      "CREDENTIALS",
    );
    expect(s.calls).toEqual([]);
  });

  test.each([
    "..",
    ".",
    "../account",
    "1/../2",
    "1?x=1",
    "1#x",
    "%2e%2e",
    "1%2F2",
    "",
    "1 ",
  ])(
    "an id that would bend the path (%j) is VALIDATION before any request",
    async (bad) => {
      const s = stub([]);
      const a = linodeAdapter;
      const ips = a.reservedIps as NonNullable<typeof a.reservedIps>;
      const fws = a.firewalls as NonNullable<typeof a.firewalls>;
      const imgs = a.images as NonNullable<typeof a.images>;
      const calls: (() => Promise<unknown>)[] = [
        // Numeric ids where the API takes numbers.
        () => a.servers.get(s.ctx, bad),
        () => a.servers.delete(s.ctx, bad),
        () =>
          (a.servers.power as NonNullable<typeof a.servers.power>)(
            s.ctx,
            bad,
            "reboot",
          ),
        () => fws.get(s.ctx, bad),
        () => fws.delete(s.ctx, bad),
        // An address, and an image's `private/15`: no dot segment, no
        // query, fragment or escape, and a slash only between an image's
        // two parts.
        () => ips.get(s.ctx, bad),
        () => ips.delete(s.ctx, bad),
        () => imgs.get(s.ctx, bad),
        () => imgs.delete(s.ctx, bad),
        () => imgs.get(s.ctx, `private/${bad}`),
        () => imgs.resolveBase(s.ctx, bad, "us-east"),
      ];
      for (const call of calls) {
        expect(await fleetCode(call())).toBe("VALIDATION");
      }
      expect(s.calls).toEqual([]);
    },
  );

  test("real ids still reach their paths", async () => {
    const s = stub([
      { json: { id: 123, label: "web", tags: [], region: "us-east" } },
      { json: { address: "192.0.2.1", region: "us-east", tags: [] } },
      { json: { id: "private/15", label: "img", tags: [] } },
      { json: { id: "linode/debian13" } },
    ]);
    const a = linodeAdapter;
    await a.servers.get(s.ctx, "123");
    await a.reservedIps?.get(s.ctx, "192.0.2.1");
    await a.images?.get(s.ctx, "private/15");
    await a.images?.resolveBase(s.ctx, "debian13", "us-east");
    expect(s.calls.map((c) => c.path)).toEqual([
      "/linode/instances/123",
      "/networking/reserved/ips/192.0.2.1",
      "/images/private/15",
      "/images/linode/debian13",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Servers
// ---------------------------------------------------------------------------

describe("servers", () => {
  test("create sends the carrier and token as tags, keys inline, firewall -1", async () => {
    const s = stub([{ json: postLinodeInstance }]);
    const server = await linodeAdapter.servers.create(s.ctx, serverInput());
    expect(s.calls).toEqual([
      {
        method: "POST",
        path: "/linode/instances",
        query: {},
        body: {
          region: "us-east",
          type: "g6-standard-1",
          image: "linode/debian13",
          label: "web-cf-dev-abcdefgh234567qz",
          tags: OURS,
          interface_generation: "legacy_config",
          firewall_id: -1,
          authorized_keys: ["ssh-ed25519 AAAAexample user@example.com"],
        },
        auth: `Bearer ${TOKEN}`,
      },
    ]);
    expect(server).toEqual({
      providerId: "123",
      name: "web-cf-dev-abcdefgh234567qz",
      location: "us-east",
      serverType: "g6-standard-1",
      state: "pending",
      ipv4: "203.0.113.1",
      ipv6: "2001:DB8::",
      carrier: { fleetId: FLEET, token: ROW },
      tags: OURS,
      createdAt: Date.UTC(2018, 0, 1, 0, 1, 1),
    });
    s.done();
  });

  test("create binds a reserved IP, a firewall and the boot script (base64 in metadata)", async () => {
    const s = stub([{ json: postLinodeInstance }]);
    const script = "#cloud-config\nruncmd: [echo héllo]\n";
    await linodeAdapter.servers.create(
      s.ctx,
      serverInput({
        bootScript: script,
        firewallIds: ["123"],
        reservedIp: {
          providerId: "192.0.2.141",
          ip: "192.0.2.141",
          location: "us-east",
          carrier: null,
        },
      }),
    );
    const body = bodyAt(s.calls, 0) as Record<string, unknown>;
    // Pinned together: the top-level firewall is authoritative only on
    // legacy-config interfaces, whatever the account's default.
    expect(body.interface_generation).toBe("legacy_config");
    expect(body.firewall_id).toBe(123);
    expect(body.ipv4).toEqual(["192.0.2.141"]);
    expect(body.metadata).toEqual({
      user_data: Buffer.from(script, "utf8").toString("base64"),
    });
    s.done();
  });

  test("with no inline key, create sets a random root password (never the same twice)", async () => {
    const s = stub([
      { json: postLinodeInstance },
      { json: postLinodeInstance },
    ]);
    const input = serverInput({ sshKeys: { providerIds: [], inline: [] } });
    await linodeAdapter.servers.create(s.ctx, input);
    await linodeAdapter.servers.create(s.ctx, input);
    const [a, b] = s.calls.map((c) => c.body as Record<string, unknown>);
    expect(a?.authorized_keys).toBeUndefined();
    expect(typeof a?.root_pass).toBe("string");
    expect(String(a?.root_pass).length).toBeGreaterThanOrEqual(32);
    expect(a?.root_pass).not.toBe(b?.root_pass);
    s.done();
  });

  test("a rejected create never echoes the root password or the boot script", async () => {
    const script = "#!/bin/sh\necho secret-boot-script\n";
    let sent = "";
    const s = stub([]);
    const ctx = {
      ...s.ctx,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        sent = await asRequest(input, init).text();
        return new Response(
          JSON.stringify({ errors: [{ reason: `echo: ${sent}` }] }),
          { status: 400 },
        );
      }) as typeof fetch,
    };
    const e = await rejection(
      linodeAdapter.servers.create(
        ctx,
        serverInput({
          bootScript: script,
          sshKeys: { providerIds: [], inline: [] },
        }),
      ),
    );
    const body = JSON.parse(sent) as {
      root_pass: string;
      metadata: { user_data: string };
    };
    expect(isProviderCallError(e)).toBe(true);
    const message = (e as Error).message;
    expect(message).not.toContain(body.root_pass);
    expect(message).not.toContain(body.metadata.user_data);
    expect(message).not.toContain("secret-boot-script");
  });

  test("a boot script above the limit is refused before any request", async () => {
    const s = stub([]);
    expect(
      await fleetCode(
        linodeAdapter.servers.create(
          s.ctx,
          serverInput({ bootScript: "x".repeat(49_150) }),
        ),
      ),
    ).toBe("BOOT_SCRIPT_TOO_LARGE");
    expect(s.calls).toEqual([]);
  });

  test("a boot script at the limit still fits Linode's 65535 encoded bytes", async () => {
    const s = stub([{ json: postLinodeInstance }]);
    await linodeAdapter.servers.create(
      s.ctx,
      serverInput({ bootScript: "x".repeat(49_149) }),
    );
    const body = bodyAt(s.calls, 0) as { metadata: { user_data: string } };
    expect(body.metadata.user_data.length).toBeLessThanOrEqual(65_535);
    s.done();
  });

  test.each([
    ["web--api", "two hyphens"],
    ["1web", "start with a letter"],
  ])(
    "a server name Linode's label rules refuse (%s) is VALIDATION before any request",
    async (name, rule) => {
      const s = stub([]);
      const e = await rejection(
        linodeAdapter.servers.create(s.ctx, serverInput({ name })),
      );
      expect(e).toBeInstanceOf(FleetError);
      expect((e as FleetError).data.code).toBe("VALIDATION");
      expect((e as FleetError).data.message).toContain(rule);
      expect((e as FleetError).data.message).not.toContain(ROW);
      expect(s.calls).toEqual([]);
    },
  );

  test("create refuses what Linode cannot take, before any request", async () => {
    const s = stub([]);
    expect(
      await fleetCode(
        linodeAdapter.servers.create(
          s.ctx,
          serverInput({ sshKeys: { providerIds: ["key-1"], inline: [] } }),
        ),
      ),
    ).toBe("CAPABILITY");
    expect(
      await fleetCode(
        linodeAdapter.servers.create(
          s.ctx,
          serverInput({ firewallIds: ["1", "2"] }),
        ),
      ),
    ).toBe("VALIDATION");
    expect(
      await fleetCode(
        linodeAdapter.servers.create(
          s.ctx,
          serverInput({
            reservedIp: {
              providerId: "192.0.2.141",
              ip: "192.0.2.141",
              location: "us-west",
              carrier: null,
            },
          }),
        ),
      ),
    ).toBe("VALIDATION");
    expect(
      await fleetCode(
        linodeAdapter.servers.create(s.ctx, serverInput({ fleetId: "Dev!" })),
      ),
    ).toBe("VALIDATION");
    expect(s.calls).toEqual([]);
  });

  test("get reads one instance; 404 is null; another location is null", async () => {
    const s = stub([
      { json: getLinodeInstance },
      { status: 404, json: { errors: [{ reason: "Not found" }] } },
      { json: getLinodeInstance },
    ]);
    const server = await linodeAdapter.servers.get(s.ctx, "123");
    expect(server).toMatchObject({
      providerId: "123",
      name: "linode123",
      state: "running",
      carrier: { fleetId: FLEET, token: ROW },
      createdAt: Date.UTC(2026, 0, 1, 0, 1, 1),
    });
    expect(await linodeAdapter.servers.get(s.ctx, "124")).toBeNull();
    expect(await linodeAdapter.servers.get(s.ctx, "123", "us-west")).toBeNull();
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /linode/instances/123",
      "GET /linode/instances/124",
      "GET /linode/instances/123",
    ]);
    s.done();
  });

  test("findByToken filters on the token tag and checks the carrier", async () => {
    const s = stub([{ json: getLinodeInstances }]);
    const found = await linodeAdapter.servers.findByToken(s.ctx, ROW);
    expect(found?.providerId).toBe("123");
    expect(found?.carrier).toEqual({ fleetId: FLEET, token: ROW });
    expect(s.calls).toEqual([
      {
        method: "GET",
        path: "/linode/instances",
        query: page,
        filter: { tags: "convex-fleet-token:abcdefgh234567qz" },
        auth: `Bearer ${TOKEN}`,
      },
    ]);
    s.done();
  });

  test("findByToken skips another location and another token", async () => {
    const s = stub([
      { json: getLinodeInstances },
      { json: getLinodeInstances },
    ]);
    expect(
      await linodeAdapter.servers.findByToken(s.ctx, ROW, "us-west"),
    ).toBeNull();
    expect(
      await linodeAdapter.servers.findByToken(s.ctx, "zzzzzzzzzzzzzzzz"),
    ).toBeNull();
    s.done();
  });

  test("findByToken stops at its page cap with a warning, and throws", async () => {
    const endless = { data: [], page: 1, pages: 1000, results: 0 };
    const s = stub(Array.from({ length: PAGE_CAP }, () => ({ json: endless })));
    // It throws rather than answer "not found" from part of the list.
    const e = await rejection(linodeAdapter.servers.findByToken(s.ctx, ROW));
    expect(e).toMatchObject({ status: 0, code: "incomplete_listing" });
    expect(s.calls).toHaveLength(PAGE_CAP);
    expect(s.calls.at(-1)?.query).toEqual({
      page: String(PAGE_CAP),
      page_size: "500",
    });
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings[0]).toContain(`${PAGE_CAP}-page cap`);
    s.done();
  });

  test("a catalog listing cut at its page cap throws a transient incomplete_listing error", async () => {
    const endless = { data: [], page: 1, pages: 1000, results: 0 };
    const s = stub(Array.from({ length: PAGE_CAP }, () => ({ json: endless })));
    const e = await linodeAdapter.catalog.locations(s.ctx).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toMatchObject({ status: 0, code: "incomplete_listing" });
    expect(linodeAdapter.classify(e as ProviderHttpError)).toBe("transient");
    expect(s.calls).toHaveLength(PAGE_CAP);
    s.done();
  });

  test("list pages by number, with a region filter for a location", async () => {
    const s = stub([
      { json: { ...getLinodeInstances, page: 1, pages: 2 } },
      { json: { ...getLinodeInstances, page: 2, pages: 2 } },
    ]);
    const first = await linodeAdapter.servers.list(s.ctx, {
      location: "us-east",
    });
    expect(first.items.map((i) => i.providerId)).toEqual(["123"]);
    expect(first.cursor).toBe("2");
    const second = await linodeAdapter.servers.list(s.ctx, {
      location: "us-east",
      cursor: "2",
    });
    expect(second.cursor).toBeUndefined();
    expect(s.calls.map((c) => [c.query, c.filter])).toEqual([
      [page, { region: "us-east" }],
      [{ page: "2", page_size: "500" }, { region: "us-east" }],
    ]);
    s.done();
  });

  test("a bad cursor is refused before any request", async () => {
    const s = stub([]);
    expect(
      await fleetCode(linodeAdapter.servers.list(s.ctx, { cursor: "x" })),
    ).toBe("VALIDATION");
    expect(s.calls).toEqual([]);
  });

  test("delete refuses (FOREIGN) a server carrying another fleet's id, sending no DELETE", async () => {
    const s = stub([{ json: getLinodeInstanceForeign }]);
    expect(
      await fleetCode(
        deleteOwned(linodeAdapter, "server", s.ctx, {
          id: "123",
          fleetId: FLEET,
        }),
      ),
    ).toBe("FOREIGN");
    expect(s.calls.map((c) => c.method)).toEqual(["GET"]);
    s.done();
  });

  // Found live (Task 19): every create left its tags behind as Linode
  // account objects (15 in the test account). After a delete, the
  // resource's token tag is deleted, but only once Linode lists no object
  // under it (deleting a tag strips it from every object still carrying
  // it). The fleet tag is shared by every resource of the fleet, so a
  // create landing between the read and the DELETE would lose its carrier:
  // it is never deleted. Any other tag is never touched.
  test("deleting a Linode removes its token tag, never the fleet tag", async () => {
    const s = stub([
      { json: getLinodeInstance },
      { json: getLinodeInstance },
      { json: {} },
      emptyTag,
      { json: {} },
    ]);
    expect(
      await deleteOwned(linodeAdapter, "server", s.ctx, {
        id: "123",
        fleetId: FLEET,
      }),
    ).toBe("deleted");
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /linode/instances/123",
      "GET /linode/instances/123",
      "DELETE /linode/instances/123",
      "GET /tags/convex-fleet-token:abcdefgh234567qz",
      "DELETE /tags/convex-fleet-token:abcdefgh234567qz",
    ]);
    s.done();
  });

  // A token tag belongs to one resource, so one still listing an object
  // after that resource's delete is unexpected: kept, and said so.
  test("a token tag still listing an object is kept, with a warning", async () => {
    const s = stub([
      { json: getLinodeInstance },
      { json: {} },
      {
        json: {
          data: [{ type: "linode", data: { id: 9 } }],
          page: 1,
          pages: 1,
          results: 1,
        },
      },
    ]);
    await linodeAdapter.servers.delete(s.ctx, "123");
    expect(
      s.calls.filter((c) => c.method === "DELETE").map((c) => c.path),
    ).toEqual(["/linode/instances/123"]);
    expect(s.warnings).toEqual([
      "the tag convex-fleet-token:abcdefgh234567qz still lists 1 object after the delete; it was kept",
    ]);
    s.done();
  });

  test("a non-convex-fleet- tag is never deleted", async () => {
    const tagged = { ...getLinodeInstance, tags: ["web", "env:prod"] };
    const s = stub([{ json: tagged }, { json: {} }]);
    await linodeAdapter.servers.delete(s.ctx, "123");
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /linode/instances/123",
      "DELETE /linode/instances/123",
    ]);
    s.done();
  });

  test("a token without the account scope leaves the tags, with a warning, and the delete stands", async () => {
    const s = stub([
      { json: getLinodeInstance },
      { json: {} },
      {
        status: 401,
        json: {
          errors: [
            {
              reason:
                "Your OAuth token is not authorized to use this endpoint.",
            },
          ],
        },
      },
    ]);
    await linodeAdapter.servers.delete(s.ctx, "123");
    expect(s.warnings.join(" ")).toContain("convex-fleet-");
    s.done();
  });

  test("power boots, shuts down and reboots", async () => {
    const s = stub([{ json: {} }, { json: {} }, { json: {} }]);
    await linodeAdapter.servers.power?.(s.ctx, "123", "on");
    await linodeAdapter.servers.power?.(s.ctx, "123", "off");
    await linodeAdapter.servers.power?.(s.ctx, "123", "reboot");
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /linode/instances/123/boot",
      "POST /linode/instances/123/shutdown",
      "POST /linode/instances/123/reboot",
    ]);
    s.done();
  });

  // Recorded live (Task 19): a shutdown sent while a reboot runs. Linode
  // answers 400 "Linode busy." for about 50 s after a reboot; it is
  // `busy`, so the power call is retried instead of failed as validation.
  // Recorded live (Task 19): a create in a region that takes no new
  // resources. Capacity: a region create moves to its next candidate.
  test("a region restricted for new resources is capacity", () => {
    const reason = regionRestricted.errors[0]?.reason ?? "";
    expect(linodeAdapter.classify({ status: 400, message: reason })).toBe(
      "capacity",
    );
  });

  test("400 Linode busy. is busy", async () => {
    const s = stub([{ status: 400, json: shutdownBusy }]);
    const e = await rejection(
      linodeAdapter.servers.power?.(s.ctx, "123", "off") ?? Promise.resolve(),
    );
    expect(isProviderCallError(e) && e.status).toBe(400);
    expect(isProviderCallError(e) && linodeAdapter.classify(e)).toBe("busy");
    s.done();
  });

  test("another 400 stays validation", async () => {
    expect(
      linodeAdapter.classify({
        status: 400,
        message: "Linode busy with backups.",
      }),
    ).toBe("validation");
  });

  test("setCarrier replaces the carrier tags and keeps the others", async () => {
    const s = stub([{ json: putLinodeInstance }, { json: putLinodeInstance }]);
    await linodeAdapter.servers.setCarrier?.(s.ctx, "123", FLEET, ROW);
    expect(s.calls[1]).toMatchObject({
      method: "PUT",
      path: "/linode/instances/123",
      body: { tags: ["example tag", "another example", ...OURS] },
    });
    s.done();
  });
});

// ---------------------------------------------------------------------------
// Reserved IPs
// ---------------------------------------------------------------------------

describe("reservedIps", () => {
  test("create reserves in a region and sends the carrier tags (carrier declared none until Task 19)", async () => {
    const s = stub([{ json: postReservedIp }]);
    const ip = await linodeAdapter.reservedIps?.create(s.ctx, {
      name: "edge",
      location: "us-east",
      fleetId: FLEET,
      token: ROW,
    });
    expect(s.calls).toEqual([
      {
        method: "POST",
        path: "/networking/reserved/ips",
        query: {},
        body: { region: "us-east", tags: OURS },
        auth: `Bearer ${TOKEN}`,
      },
    ]);
    expect(ip).toEqual({
      providerId: "192.0.2.141",
      ip: "192.0.2.141",
      location: "us-east",
      carrier: null,
      tags: OURS,
    });
    s.done();
  });

  test("findByToken filters on the token tag", async () => {
    const s = stub([{ json: getReservedIps }]);
    const found = await linodeAdapter.reservedIps?.findByToken(s.ctx, ROW);
    expect(found?.providerId).toBe("192.0.2.141");
    expect(s.calls[0]).toMatchObject({
      path: "/networking/reserved/ips",
      query: page,
      filter: { tags: "convex-fleet-token:abcdefgh234567qz" },
    });
    s.done();
  });

  test("get reads one address; list filters a region", async () => {
    const s = stub([{ json: getReservedIp }, { json: getReservedIps }]);
    expect(
      (await linodeAdapter.reservedIps?.get(s.ctx, "192.0.2.141"))?.location,
    ).toBe("us-east");
    const listed = await linodeAdapter.reservedIps?.list(s.ctx, {
      location: "us-east",
    });
    expect(listed?.items).toHaveLength(1);
    expect(s.calls.map((c) => [c.path, c.filter])).toEqual([
      ["/networking/reserved/ips/192.0.2.141", undefined],
      ["/networking/reserved/ips", { region: "us-east" }],
    ]);
    s.done();
  });

  test("delete needs the row's fleet id (carrier none): another row's is FOREIGN", async () => {
    const s = stub([{ json: getReservedIp }]);
    expect(
      await fleetCode(
        deleteOwned(linodeAdapter, "reservedIp", s.ctx, {
          id: "192.0.2.141",
          fleetId: FLEET,
          rowFleetId: "prod",
        }),
      ),
    ).toBe("FOREIGN");
    expect(s.calls.map((c) => c.method)).toEqual(["GET"]);
    s.done();
  });

  test("delete releases our own row's address", async () => {
    const s = stub([
      { json: getReservedIp },
      { json: getReservedIp },
      { json: {} },
      emptyTag,
      { json: {} },
    ]);
    expect(
      await deleteOwned(linodeAdapter, "reservedIp", s.ctx, {
        id: "192.0.2.141",
        fleetId: FLEET,
        rowFleetId: FLEET,
      }),
    ).toBe("deleted");
    expect(s.calls[2]).toMatchObject({
      method: "DELETE",
      path: "/networking/reserved/ips/192.0.2.141",
    });
    expect(tagCalls(s.calls)).toEqual(TOKEN_TAG_ONLY);
    s.done();
  });
});

// ---------------------------------------------------------------------------
// Firewalls
// ---------------------------------------------------------------------------

describe("firewalls", () => {
  const inbound = [
    { protocol: "tcp" as const, ports: "22", sources: ["0.0.0.0/0", "::/0"] },
    { protocol: "icmp" as const, ports: "1", sources: ["192.0.2.0/24"] },
  ];

  test("create sends the carrier tags, a unique label and drop-by-default rules", async () => {
    const s = stub([{ json: postFirewalls }]);
    const fw = await linodeAdapter.firewalls?.create(s.ctx, {
      name: "web-public-ingress",
      inbound,
      fleetId: FLEET,
      token: ROW,
    });
    expect(s.calls).toEqual([
      {
        method: "POST",
        path: "/networking/firewalls",
        query: {},
        body: {
          label: "web-public-ingr-abcdefgh234567qz",
          tags: OURS,
          rules: {
            inbound: [
              {
                action: "ACCEPT",
                protocol: "TCP",
                ports: "22",
                addresses: { ipv4: ["0.0.0.0/0"], ipv6: ["::/0"] },
              },
              {
                action: "ACCEPT",
                protocol: "ICMP",
                addresses: { ipv4: ["192.0.2.0/24"] },
              },
            ],
            inbound_policy: "DROP",
            outbound: [],
            outbound_policy: "ACCEPT",
          },
        },
        auth: `Bearer ${TOKEN}`,
      },
    ]);
    expect(fw).toEqual({
      providerId: "123",
      name: "firewall123",
      carrier: { fleetId: FLEET, token: ROW },
      tags: OURS,
      createdAt: Date.UTC(2025, 0, 1, 0, 1, 1),
    });
    s.done();
  });

  test("a label never ends in a hyphen and stays within 32 characters", async () => {
    const s = stub([{ json: postFirewalls }]);
    await linodeAdapter.firewalls?.create(s.ctx, {
      name: "abcdefghijklmn-pqrs",
      inbound,
      fleetId: FLEET,
      token: ROW,
    });
    const label = (bodyAt(s.calls, 0) as { label: string }).label;
    expect(label).toBe("abcdefghijklmn-abcdefgh234567qz");
    expect(label.length).toBeLessThanOrEqual(32);
    s.done();
  });

  test.each([
    ["web--edge", "two hyphens"],
    ["9fw", "start with a letter"],
    ["---", "start with a letter"],
    ["web_edge!", "only letters"],
  ])(
    "a firewall name Linode's label rules refuse (%s) is VALIDATION before any request",
    async (name, rule) => {
      const s = stub([]);
      const e = await rejection(
        linodeAdapter.firewalls?.create(s.ctx, {
          name,
          inbound,
          fleetId: FLEET,
          token: ROW,
        }) ?? Promise.resolve(),
      );
      expect(e).toBeInstanceOf(FleetError);
      expect((e as FleetError).data.code).toBe("VALIDATION");
      expect((e as FleetError).data.message).toContain(rule);
      expect((e as FleetError).data.message).not.toContain(ROW);
      expect(s.calls).toEqual([]);
    },
  );

  test("update replaces the rules; declared outbound rules drop the rest", async () => {
    const s = stub([{ json: putFirewallRules }]);
    await linodeAdapter.firewalls?.update(s.ctx, "123", {
      inbound: [],
      outbound: [{ protocol: "udp", ports: "53", sources: ["192.0.2.53/32"] }],
    });
    expect(s.calls).toEqual([
      {
        method: "PUT",
        path: "/networking/firewalls/123/rules",
        query: {},
        body: {
          inbound: [],
          inbound_policy: "DROP",
          outbound: [
            {
              action: "ACCEPT",
              protocol: "UDP",
              ports: "53",
              addresses: { ipv4: ["192.0.2.53/32"] },
            },
          ],
          outbound_policy: "DROP",
        },
        auth: `Bearer ${TOKEN}`,
      },
    ]);
    s.done();
  });

  test("outbound omitted allows all (ACCEPT); [] denies all (DROP, no rules)", async () => {
    const s = stub([{ json: putFirewallRules }, { json: putFirewallRules }]);
    await linodeAdapter.firewalls?.update(s.ctx, "123", { inbound: [] });
    await linodeAdapter.firewalls?.update(s.ctx, "123", {
      inbound: [],
      outbound: [],
    });
    const policy = (i: number) =>
      (bodyAt(s.calls, i) as { outbound: unknown; outbound_policy: string })
        .outbound_policy;
    expect(policy(0)).toBe("ACCEPT");
    expect(bodyAt(s.calls, 1)).toEqual({
      inbound: [],
      inbound_policy: "DROP",
      outbound: [],
      outbound_policy: "DROP",
    });
    s.done();
  });

  test("attach adds the Linode as a device; detach deletes its device", async () => {
    const s = stub([
      { json: postFirewallDevice },
      { json: getFirewallDevices },
      { json: {} },
    ]);
    await linodeAdapter.firewalls?.attach(s.ctx, "123", "123");
    await linodeAdapter.firewalls?.detach(s.ctx, "123", "123");
    expect(s.calls.map((c) => [`${c.method} ${c.path}`, c.body])).toEqual([
      ["POST /networking/firewalls/123/devices", { id: 123, type: "linode" }],
      ["GET /networking/firewalls/123/devices", undefined],
      ["DELETE /networking/firewalls/123/devices/456", undefined],
    ]);
    s.done();
  });

  test("detach of a Linode with no device sends no DELETE", async () => {
    const s = stub([{ json: getFirewallDevices }]);
    await linodeAdapter.firewalls?.detach(s.ctx, "123", "999");
    expect(s.calls.map((c) => c.method)).toEqual(["GET"]);
    s.done();
  });

  test("findByToken, list and setCarrier", async () => {
    const s = stub([
      { json: getFirewalls },
      { json: getFirewalls },
      { json: getFirewall },
      { json: putFirewall },
    ]);
    expect(
      (await linodeAdapter.firewalls?.findByToken(s.ctx, ROW))?.providerId,
    ).toBe("1");
    expect(
      (await linodeAdapter.firewalls?.list(s.ctx, {}))?.items.map(
        (f) => f.name,
      ),
    ).toEqual(["myfw"]);
    await linodeAdapter.firewalls?.setCarrier?.(s.ctx, "123", "prod", ROW);
    expect(
      s.calls.map((c) => [`${c.method} ${c.path}`, c.filter, c.body]),
    ).toEqual([
      [
        "GET /networking/firewalls",
        { tags: "convex-fleet-token:abcdefgh234567qz" },
        undefined,
      ],
      ["GET /networking/firewalls", undefined, undefined],
      ["GET /networking/firewalls/123", undefined, undefined],
      [
        "PUT /networking/firewalls/123",
        undefined,
        {
          tags: [
            "convex-fleet-fleet:prod",
            "convex-fleet-token:abcdefgh234567qz",
          ],
        },
      ],
    ]);
    s.done();
  });

  test("delete refuses (FOREIGN) another fleet's firewall, sending no DELETE", async () => {
    const s = stub([{ json: getFirewallForeign }]);
    expect(
      await fleetCode(
        deleteOwned(linodeAdapter, "firewall", s.ctx, {
          id: "123",
          fleetId: FLEET,
        }),
      ),
    ).toBe("FOREIGN");
    expect(s.calls.map((c) => c.method)).toEqual(["GET"]);
    s.done();
  });

  test("delete removes our own firewall", async () => {
    const s = stub([
      { json: getFirewall },
      { json: getFirewall },
      { json: {} },
      emptyTag,
      { json: {} },
    ]);
    expect(
      await deleteOwned(linodeAdapter, "firewall", s.ctx, {
        id: "123",
        fleetId: FLEET,
      }),
    ).toBe("deleted");
    expect(s.calls[2]).toMatchObject({
      method: "DELETE",
      path: "/networking/firewalls/123",
    });
    expect(tagCalls(s.calls)).toEqual(TOKEN_TAG_ONLY);
    s.done();
  });
});

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

describe("images", () => {
  test("snapshot captures the boot disk (not swap) with the carrier tags", async () => {
    const s = stub([{ json: getLinodeDisks }, { json: postImage }]);
    const image = await linodeAdapter.images?.snapshot(s.ctx, {
      serverId: "123",
      name: "web-golden",
      location: "us-east",
      fleetId: FLEET,
      token: ROW,
    });
    expect(
      s.calls.map((c) => [`${c.method} ${c.path}`, c.query, c.body]),
    ).toEqual([
      ["GET /linode/instances/123/disks", page, undefined],
      [
        "POST /images",
        {},
        { disk_id: 25674, label: "web-golden", tags: OURS, cloud_init: true },
      ],
    ]);
    expect(image).toEqual({
      providerId: "private/15",
      name: "Debian 13",
      state: "pending",
      carrier: { fleetId: FLEET, token: ROW },
      tags: OURS,
      createdAt: Date.UTC(2021, 7, 14, 22, 44, 2),
    });
    s.done();
  });

  test("a server with no capturable disk is refused after the disk list", async () => {
    const s = stub([
      {
        json: { ...getLinodeDisks, data: [getLinodeDisks.data[0]], results: 1 },
      },
    ]);
    expect(
      await fleetCode(
        linodeAdapter.images?.snapshot(s.ctx, {
          serverId: "123",
          name: "web-golden",
          location: "us-east",
          fleetId: FLEET,
          token: ROW,
        }) ?? Promise.resolve(),
      ),
    ).toBe("VALIDATION");
    expect(s.calls.map((c) => c.method)).toEqual(["GET"]);
    s.done();
  });

  test("get, list (private only) and findByToken", async () => {
    const s = stub([
      { json: getImage },
      { json: getImages },
      { json: getImages },
    ]);
    expect((await linodeAdapter.images?.get(s.ctx, "private/15"))?.state).toBe(
      "available",
    );
    expect((await linodeAdapter.images?.list(s.ctx, {}))?.items).toHaveLength(
      1,
    );
    expect(
      (await linodeAdapter.images?.findByToken(s.ctx, ROW))?.providerId,
    ).toBe("private/15");
    expect(s.calls.map((c) => [c.path, c.filter])).toEqual([
      ["/images/private/15", undefined],
      ["/images", { is_public: false }],
      ["/images", { tags: "convex-fleet-token:abcdefgh234567qz" }],
    ]);
    s.done();
  });

  test("a public image is never listed as the fleet's", async () => {
    const s = stub([
      { json: { data: [getImagePublic], page: 1, pages: 1, results: 1 } },
    ]);
    expect((await linodeAdapter.images?.list(s.ctx, {}))?.items).toEqual([]);
    s.done();
  });

  test("resolveBase confirms a public image id", async () => {
    const s = stub([{ json: getImagePublic }, { json: getImagePublic }]);
    expect(
      await linodeAdapter.images?.resolveBase(s.ctx, "debian13", "us-east"),
    ).toBe("linode/debian13");
    expect(
      await linodeAdapter.images?.resolveBase(
        s.ctx,
        "linode/debian13",
        "us-east",
      ),
    ).toBe("linode/debian13");
    expect(s.calls.map((c) => c.path)).toEqual([
      "/images/linode/debian13",
      "/images/linode/debian13",
    ]);
    s.done();
  });

  test("delete refuses (FOREIGN) another fleet's image, sending no DELETE", async () => {
    const s = stub([{ json: getImageForeign }]);
    expect(
      await fleetCode(
        deleteOwned(linodeAdapter, "image", s.ctx, {
          id: "private/15",
          fleetId: FLEET,
        }),
      ),
    ).toBe("FOREIGN");
    expect(s.calls.map((c) => c.method)).toEqual(["GET"]);
    s.done();
  });

  test("delete removes our own image; setCarrier puts the tags back", async () => {
    const s = stub([
      { json: getImage },
      { json: getImage },
      { json: {} },
      emptyTag,
      { json: {} },
      { json: getImage },
      { json: putImage },
    ]);
    expect(
      await deleteOwned(linodeAdapter, "image", s.ctx, {
        id: "private/15",
        fleetId: FLEET,
      }),
    ).toBe("deleted");
    await linodeAdapter.images?.setCarrier?.(s.ctx, "private/15", FLEET, ROW);
    expect(s.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /images/private/15",
      "GET /images/private/15",
      "DELETE /images/private/15",
      "GET /tags/convex-fleet-token:abcdefgh234567qz",
      "DELETE /tags/convex-fleet-token:abcdefgh234567qz",
      "GET /images/private/15",
      "PUT /images/private/15",
    ]);
    expect(s.calls[6]?.body).toEqual({ tags: OURS });
    s.done();
  });
});

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

describe("catalog", () => {
  test("locations: regions offering Linodes, boot script where Metadata is", async () => {
    const s = stub([{ json: getRegions }]);
    const locations = await linodeAdapter.catalog.locations(s.ctx);
    expect(locations).toEqual([
      { code: "us-east", city: "Newark", country: "US", bootScript: true },
      {
        code: "us-southeast",
        city: "Atlanta",
        country: "US",
        bootScript: true,
      },
      { code: "us-west", city: "Fremont", country: "US", bootScript: false },
    ]);
    expect(s.calls[0]).toMatchObject({ path: "/regions", query: page });
    s.done();
  });

  test("types: USD prices per region (region_prices over the default) and stock", async () => {
    const s = stub([
      { json: getLinodeTypes },
      { json: getRegions },
      { json: getRegionsAvailability },
    ]);
    const types = await linodeAdapter.catalog.types(s.ctx, {});
    expect(types).toEqual([
      {
        type: "g6-standard-2",
        cpus: 2,
        memoryMb: 4096,
        diskGb: 80,
        arch: "x86",
        family: "standard",
        locations: [
          { code: "us-east", available: true, hourly: "0.036", monthly: "24" },
          {
            code: "us-southeast",
            available: false,
            hourly: "0.05",
            monthly: "33.6",
          },
          { code: "us-west", available: null, hourly: "0.036", monthly: "24" },
        ],
        currency: "USD",
        pricesComplete: true,
      },
    ]);
    expect(s.calls.map((c) => c.path)).toEqual([
      "/linode/types",
      "/regions",
      "/regions/availability",
    ]);
    s.done();
  });

  test("a limited-region class is listed only where the region has its capability", async () => {
    // The fixture's type, re-classed: `gpu` needs `GPU Linodes` (us-east and
    // us-southeast have it, us-west not), `premium` needs `Premium Plans`
    // (no region of the fixture has it, so the type is not listed).
    const base = getLinodeTypes.data[0];
    const typesReply = {
      ...getLinodeTypes,
      data: [
        { ...base, id: "g1-gpu-rtx6000-1", class: "gpu" },
        { ...base, id: "g7-premium-2", class: "premium" },
      ],
      results: 2,
    };
    const s = stub([
      { json: typesReply },
      { json: getRegions },
      { json: getRegionsAvailability },
    ]);
    const types = await linodeAdapter.catalog.types(s.ctx, {});
    expect(types.map((t) => [t.type, t.locations.map((l) => l.code)])).toEqual([
      ["g1-gpu-rtx6000-1", ["us-east", "us-southeast"]],
    ]);
    // No request per type: still the same three listings.
    expect(s.calls).toHaveLength(3);
    s.done();
  });

  test("types honour the filter's type patterns and locations", async () => {
    const s = stub([
      { json: getLinodeTypes },
      { json: getRegions },
      { json: getRegionsAvailability },
      { json: getLinodeTypes },
      { json: getRegions },
      { json: getRegionsAvailability },
    ]);
    const narrowed = await linodeAdapter.catalog.types(s.ctx, {
      types: ["g6-*"],
      locations: ["us-west"],
    });
    expect(narrowed.map((t) => t.locations.map((l) => l.code))).toEqual([
      ["us-west"],
    ]);
    expect(
      await linodeAdapter.catalog.types(s.ctx, { types: ["g7-*"] }),
    ).toEqual([]);
    s.done();
  });
});

describe("listings that are cut or malformed", () => {
  const group = <T>(g: T | undefined): T => {
    if (g === undefined) throw new Error("group missing");
    return g;
  };
  const lookups: [string, (ctx: AdapterContext) => Promise<unknown>][] = [
    ["servers", (ctx) => linodeAdapter.servers.findByToken(ctx, ROW)],
    [
      "reserved IPs",
      (ctx) => group(linodeAdapter.reservedIps).findByToken(ctx, ROW),
    ],
    [
      "firewalls",
      (ctx) => group(linodeAdapter.firewalls).findByToken(ctx, ROW),
    ],
    ["images", (ctx) => group(linodeAdapter.images).findByToken(ctx, ROW)],
  ];

  test.each(lookups)(
    "%s: a token lookup over a cut listing throws a transient incomplete_listing error",
    async (_kind, find) => {
      const endless = { data: [], page: 1, pages: 1000, results: 0 };
      const s = stub(
        Array.from({ length: PAGE_CAP }, () => ({ json: endless })),
      );
      const e = await rejection(find(s.ctx));
      expect(isProviderCallError(e)).toBe(true);
      expect(e).toMatchObject({ status: 0, code: "incomplete_listing" });
      expect(linodeAdapter.classify(e as ProviderHttpError)).toBe("transient");
      expect(s.calls).toHaveLength(PAGE_CAP);
      s.done();
    },
  );

  test.each(lookups)(
    "%s: a 2xx listing without its items throws a transient malformed_reply error",
    async (_kind, find) => {
      const s = stub([{ json: { page: 1, pages: 1, results: 0 } }]);
      const e = await rejection(find(s.ctx));
      expect(isProviderCallError(e)).toBe(true);
      expect(e).toMatchObject({ status: 0, code: "malformed_reply" });
      expect(linodeAdapter.classify(e as ProviderHttpError)).toBe("transient");
      s.done();
    },
  );

  test("a catalog listing whose reply has no items is malformed, not empty", async () => {
    const s = stub([{ json: {} }]);
    const e = await rejection(linodeAdapter.catalog.locations(s.ctx));
    expect(e).toMatchObject({ status: 0, code: "malformed_reply" });
    s.done();
  });
});
