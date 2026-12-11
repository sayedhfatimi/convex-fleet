/**
 * The DigitalOcean adapter over a stub `fetch` that serves recorded replies
 * and asserts each request (method, path, query, body, bearer token).
 *
 * Fixtures (`test/fixtures/digitalocean/`) are documented examples from the
 * `digitalocean/openapi` repo at main `f2177fe` (2026-12-09), files under
 * `specification/`:
 * - `createDroplet`, `getDroplet[.foreign]`, `listDroplets[.page1]`:
 *   `resources/droplets/responses/examples.yml` (`droplet_create_response`,
 *   `droplet_single`, `droplets_tagged`); the name and `tags` carry the test
 *   run's carrier (`.foreign`: another fleet's); `.page1` has a `links.pages`
 *   object in the shape the regions and sizes examples document.
 * - `dropletAction[.snapshot]`: `resources/actions/models/action.yml`, the
 *   schema's per-field examples (the reply documents none); `.snapshot` sets
 *   the documented `type`/`status` values `snapshot`/`in-progress`.
 * - `imageAction`: `resources/images/responses/post_image_action_response.yml`
 *   (the documented `transfer` action reply, restored from c94b5fe^).
 * - `getFirewall[.foreign|.noSelector]`, `createFirewall`, `listFirewalls`,
 *   `updateFirewall`: `resources/firewalls/responses/*` examples; the name
 *   carries the carrier and `tags` the selector tag (`.noSelector`: as
 *   documented).
 * - `createTag`: `resources/tags/responses/tags_new.yml`.
 * - `createReservedIp`, `getReservedIp[.assigned]`:
 *   `resources/reserved_ips/responses/examples.yml` (`reserved_ip_reserving`,
 *   `reserved_ip_reserved`, `reserved_ip_assigned`); `listReservedIps`,
 *   `reservedIpAction`: `reserved_ip_list.yml`, `reserved_ip_action.yml`.
 * - `createSshKey`, `getSshKey[.foreign]`: `resources/ssh_keys/models/sshKeys.yml`
 *   and its attributes' per-field examples (the replies document none);
 *   `listSshKeys`: `responses/sshKeys_all.yml`. Names carry the carrier.
 * - `getImage`: `resources/images/responses/existing_image.yml`;
 *   `listImages`, `getImage.snapshot|.foreign`: `examples.yml`
 *   `images_snapshots` (the first snapshot's name carries the carrier).
 * - `listRegions`, `listSizes`: `resources/regions|sizes/responses/all_*.yml`
 *   (page 1 of a `per_page=1` listing, kept as documented).
 * - `getAccount`: `resources/account/models/account.yml` per-field examples,
 *   e-mail and name redacted.
 * - `error.*`: `shared/responses/{unauthorized,forbidden,not_found,
 *   too_many_requests,unprocessable_entity}.yml`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import {
  isProviderCallError,
  type ProviderHttpError,
} from "../../shared/classify.js";
import { FleetError } from "../../shared/types.js";
import { deleteOwned } from "../guard.js";
import type { AdapterContext } from "../types.js";
import { digitaloceanAdapter as adapter } from "./index.js";
import { ATTACH_POLL } from "./ips.js";
import { TAG_POLL } from "./tags.js";

const fixtures = import.meta.glob<unknown>(
  "../../../test/fixtures/digitalocean/*.json",
  { eager: true, import: "default" },
);
function fx(name: string): unknown {
  const f = fixtures[`../../../test/fixtures/digitalocean/${name}.json`];
  if (f === undefined) throw new Error(`no fixture ${name}`);
  return structuredClone(f);
}

const API_TOKEN = "dop_v1_testtoken0123456789";
const BASE = "https://api.digitalocean.com/v2";
const FLEET = "fleeta";
const OTHER = "fleetb";
const T_SRV = "srvtokenabcdefgh";
const T_FW = "fwtokenabcdefgh2";
const T_KEY = "keytokenabcdefgh";
const T_IMG = "imgtokenabcdefgh";
const FINGERPRINT = "3b:16:bf:e4:8b:00:8b:b8:59:8c:a9:d3:f0:19:45:fa";
const FW_ID = "bb4b2611-3d72-467b-8602-280330ecd65c";

type Expected = {
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: unknown;
  status?: number;
  /** A fixture name, or a reply object; absent with 204. */
  reply?: string | object;
  headers?: Record<string, string>;
};
type Seen = { method: string; path: string; query: Record<string, string> };

/** Every stub made by the current test; each is checked when it ends. */
const live: { done(): void }[] = [];
afterEach(() => {
  const stubs = live.splice(0);
  for (const s of stubs) s.done();
});

/** A context whose `fetch` serves `script` in order and asserts each request. */
function stub(script: Expected[], opts: { endpoint?: string } = {}) {
  const queue = [...script];
  const seen: Seen[] = [];
  const warnings: string[] = [];
  // providerFetch turns anything `fetch` throws into a status-0 error, so a
  // failed assertion is also recorded here and re-checked by `done`.
  const failures: unknown[] = [];
  const base = opts.endpoint ?? BASE;
  const doFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      return await serve(input, init);
    } catch (e) {
      failures.push(e);
      throw e;
    }
  };
  const serve = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const path = url.href.slice(base.length).split("?")[0] as string;
    expect(url.href.startsWith(base)).toBe(true);
    const query = Object.fromEntries(url.searchParams);
    seen.push({ method: req.method, path, query });
    const next = queue.shift();
    if (next === undefined) {
      throw new Error(`unexpected request ${req.method} ${path}`);
    }
    expect(req.headers.get("authorization")).toBe(`Bearer ${API_TOKEN}`);
    expect(`${req.method} ${path}`).toBe(`${next.method} ${next.path}`);
    expect(query).toEqual(next.query ?? {});
    const text = await req.text();
    if (next.body === undefined) {
      expect(text).toBe("");
    } else {
      expect(req.headers.get("content-type")).toBe("application/json");
      expect(JSON.parse(text)).toEqual(next.body);
    }
    const status = next.status ?? (next.reply === undefined ? 204 : 200);
    const reply = typeof next.reply === "string" ? fx(next.reply) : next.reply;
    return new Response(reply === undefined ? null : JSON.stringify(reply), {
      status,
      headers: { "content-type": "application/json", ...next.headers },
    });
  };
  const ctx: AdapterContext = {
    credentials: { token: API_TOKEN },
    fetch: doFetch as typeof fetch,
    now: Date.parse("2026-12-10T12:00:00Z"),
    warn: (m) => warnings.push(m),
    ...(opts.endpoint === undefined ? {} : { endpoint: opts.endpoint }),
  };
  const made = {
    ctx,
    seen,
    warnings,
    /** Every request matched its script, and every scripted one was made. */
    done: () => {
      expect(failures).toEqual([]);
      expect(queue.map((e) => `${e.method} ${e.path}`)).toEqual([]);
    },
  };
  live.push(made);
  return made;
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
  if (e instanceof FleetError) return e.data.code;
  throw e;
}

const fleetTag = (f: string) => `convex-fleet-fleet:${f}`;
const tokenTag = (t: string) => `convex-fleet-token:${t}`;

const serverInput = {
  name: "web",
  location: "nyc3",
  serverType: "s-1vcpu-1gb",
  image: "63663980",
  firewallIds: [] as string[],
  sshKeys: { providerIds: [FINGERPRINT], inline: [] as string[] },
  fleetId: FLEET,
  token: T_SRV,
};

// ---------------------------------------------------------------------------

describe("capabilities", () => {
  test("are declared as the audit establishes", () => {
    expect(adapter.provider).toBe("digitalocean");
    expect(adapter.capabilities).toEqual({
      reservedIps: { attach: "afterReady", pinsLocation: true },
      scope: { firewall: "account", sshKey: "account" },
      firewalls: {
        attach: "selectorTag",
        outbound: true,
        denyAllOutbound: true,
      },
      sshKeys: "object",
      images: { regional: true, copy: "sameObject", snapshotReboots: false },
      power: true,
      stock: true,
      quotas: true,
      prices: "complete",
      bootScript: {
        encoding: "plain",
        maxBytes: 65_536,
        gate: "locationCapability",
      },
      carriers: {
        server: "tags",
        reservedIp: "none",
        firewall: "name",
        sshKey: "name",
        image: "name",
      },
      failover: { capacity: true, quota: false },
    });
  });

  test("a set of AWS keys is refused before any request", async () => {
    const s = stub([]);
    const ctx = {
      ...s.ctx,
      credentials: { accessKeyId: "a", secretAccessKey: "b" },
    };
    expect(await fleetCode(adapter.servers.get(ctx, "1"))).toBe("CREDENTIALS");
    expect(s.seen).toEqual([]);
  });

  test("ctx.endpoint overrides the API base", async () => {
    const s = stub(
      [{ method: "GET", path: "/droplets/3164444", reply: "getDroplet" }],
      { endpoint: "https://do.example.test/v2" },
    );
    const got = await adapter.servers.get(s.ctx, "3164444");
    expect(got?.providerId).toBe("3164444");
    s.done();
  });
});

describe("classify", () => {
  const e = (status: number, code?: string, message = "x") =>
    ({
      status,
      message,
      ...(code === undefined ? {} : { code }),
    }) as ProviderHttpError;

  test.each([
    [e(401, "unauthorized", "Unable to authenticate you."), "credentials"],
    [e(403, "forbidden", "You do not have permission"), "credentials"],
    [e(429, "too_many_requests", "API rate limit exceeded."), "rateLimited"],
    [e(404, "not_found", "The resource you requested"), "notFound"],
    [e(422, "unprocessable_entity", "Droplet is currently locked"), "busy"],
    [e(422, "unprocessable_entity", "LOCKED by another action"), "busy"],
    [
      e(422, "unprocessable_entity", "request payload validation"),
      "validation",
    ],
    // Capacity was recorded live (Task 19); quota was not, so it stays
    // unmatched.
    [
      e(422, "unprocessable_entity", "Size is not available in this region."),
      "capacity",
    ],
    [e(422, "unprocessable_entity", "droplet limit exceeded"), "validation"],
    [e(400, "bad_request", "the specified region is not valid"), "validation"],
    [e(409, "conflict"), "busy"],
    [e(500, "server_error"), "transient"],
    [e(0), "transient"],
    // A lock message on another status is not busy.
    [e(400, "bad_request", "locked"), "validation"],
    // Prototype keys are never codes.
    [e(422, "constructor"), "validation"],
    // Only the word "lock" or "locked" is busy, not "block", "unlock" or "clock".
    [e(422, "unprocessable_entity", "the droplet is lock pending"), "busy"],
    [
      e(422, "unprocessable_entity", "block storage volume invalid"),
      "validation",
    ],
    [
      e(422, "unprocessable_entity", "cannot unlock this resource"),
      "validation",
    ],
    [e(422, "unprocessable_entity", "clock skew detected"), "validation"],
  ])("%o is %s", (err, cls) => {
    expect(adapter.classify(err)).toBe(cls);
  });

  test.each([
    ["error.unauthorized", 401, "credentials"],
    ["error.forbidden", 403, "credentials"],
    ["error.notFound", 404, "notFound"],
    ["error.tooManyRequests", 429, "rateLimited"],
    ["error.unprocessableEntity", 422, "validation"],
  ])("the documented %s reply classifies as %s", async (name, status, cls) => {
    const s = stub([
      { method: "GET", path: "/droplets/3164444", reply: "getDroplet" },
      {
        method: "DELETE",
        path: "/droplets/3164444",
        status,
        reply: name,
        headers: { "retry-after": "7" },
      },
    ]);
    const err = await caught(adapter.servers.delete(s.ctx, "3164444"));
    expect(isProviderCallError(err)).toBe(true);
    if (!isProviderCallError(err)) return;
    expect(err.status).toBe(status);
    expect(err.code).toBe((fx(name) as { id: string }).id);
    expect(err.retryAfter).toBe(7);
    expect(adapter.classify(err)).toBe(cls);
  });

  // Field evidence (Task 19): a region's first droplet create on a new
  // account was refused "subnet status is not available", classed
  // notFound; the same create minutes later succeeded. A passing state of
  // DigitalOcean's network is transient, so a create it refuses goes
  // `unknown` (reconciliation settles it), never `failed`.
  // Recorded live (Task 19): a size offered elsewhere but not in this
  // region. Capacity: a region create moves to its next candidate.
  test("a size not available in the region is capacity", () => {
    const body = fx("createDroplet.sizeUnavailable") as {
      id: string;
      message: string;
    };
    expect(
      adapter.classify({ status: 422, code: body.id, message: body.message }),
    ).toBe("capacity");
  });

  test("subnet status is not available is transient", () => {
    const body = fx("createDroplet.subnetUnavailable") as {
      id: string;
      message: string;
    };
    expect(
      adapter.classify({ status: 404, code: body.id, message: body.message }),
    ).toBe("transient");
    // Only that message: any other not_found stays notFound.
    expect(
      adapter.classify({ status: 404, code: "not_found", message: "gone" }),
    ).toBe("notFound");
  });
});

// ---------------------------------------------------------------------------

describe("servers", () => {
  test("create sends the carrier tags, name, keys, image and plain user data", async () => {
    const script = "#!/bin/sh\necho booted\n";
    const s = stub([
      { method: "GET", path: `/firewalls/${FW_ID}`, reply: "getFirewall" },
      {
        method: "POST",
        path: "/droplets",
        status: 202,
        body: {
          name: `web-cf-${FLEET}-${T_SRV}`,
          region: "nyc3",
          size: "s-1vcpu-1gb",
          image: 63663980,
          ssh_keys: [FINGERPRINT],
          tags: [fleetTag(FLEET), tokenTag(T_SRV), `convex-fleet-fw-${T_FW}`],
          user_data: script,
        },
        reply: "createDroplet",
      },
    ]);
    const server = await adapter.servers.create(s.ctx, {
      ...serverInput,
      bootScript: script,
      firewallIds: [FW_ID],
    });
    s.done();
    expect(server).toMatchObject({
      providerId: "3164444",
      name: `web-cf-${FLEET}-${T_SRV}`,
      location: "nyc3",
      serverType: "s-1vcpu-1gb",
      state: "pending",
      carrier: { fleetId: FLEET, token: T_SRV },
      createdAt: Date.parse("2020-07-21T18:37:44Z"),
    });
    expect(server.tags).toContain(tokenTag(T_SRV));
    expect(server.ipv4).toBeUndefined();
  });

  test("a slug image and numeric key ids go as the API takes them", async () => {
    const s = stub([
      {
        method: "POST",
        path: "/droplets",
        status: 202,
        body: {
          name: `web-cf-${FLEET}-${T_SRV}`,
          region: "nyc3",
          size: "s-1vcpu-1gb",
          image: "ubuntu-20-04-x64",
          ssh_keys: [289794],
          tags: [fleetTag(FLEET), tokenTag(T_SRV)],
        },
        reply: "createDroplet",
      },
    ]);
    await adapter.servers.create(s.ctx, {
      ...serverInput,
      image: "ubuntu-20-04-x64",
      sshKeys: { providerIds: ["289794"], inline: [] },
    });
    s.done();
  });

  test("the boot script over 64 KiB is refused before any request", async () => {
    const s = stub([]);
    const big = "x".repeat(65_537);
    expect(
      await fleetCode(
        adapter.servers.create(s.ctx, { ...serverInput, bootScript: big }),
      ),
    ).toBe("BOOT_SCRIPT_TOO_LARGE");
    expect(s.seen).toEqual([]);
  });

  test("exactly 64 KiB of boot script is sent", async () => {
    const script = "y".repeat(65_536);
    const s = stub([
      {
        method: "POST",
        path: "/droplets",
        status: 202,
        body: {
          name: `web-cf-${FLEET}-${T_SRV}`,
          region: "nyc3",
          size: "s-1vcpu-1gb",
          image: 63663980,
          ssh_keys: [FINGERPRINT],
          tags: [fleetTag(FLEET), tokenTag(T_SRV)],
          user_data: script,
        },
        reply: "createDroplet",
      },
    ]);
    await adapter.servers.create(s.ctx, { ...serverInput, bootScript: script });
    s.done();
  });

  test("a reserved IP or inline keys at create are refused as CAPABILITY", async () => {
    const s = stub([]);
    const ip = {
      providerId: "45.55.96.47",
      ip: "45.55.96.47",
      location: "nyc3",
      carrier: null,
    };
    expect(
      await fleetCode(
        adapter.servers.create(s.ctx, { ...serverInput, reservedIp: ip }),
      ),
    ).toBe("CAPABILITY");
    expect(
      await fleetCode(
        adapter.servers.create(s.ctx, {
          ...serverInput,
          sshKeys: { providerIds: [], inline: ["ssh-ed25519 AAAA"] },
        }),
      ),
    ).toBe("CAPABILITY");
    expect(s.seen).toEqual([]);
  });

  test("a firewall that selects no fleet tag fails the create before the droplet POST", async () => {
    const s = stub([
      {
        method: "GET",
        path: `/firewalls/${FW_ID}`,
        reply: "getFirewall.noSelector",
      },
    ]);
    expect(
      await fleetCode(
        adapter.servers.create(s.ctx, { ...serverInput, firewallIds: [FW_ID] }),
      ),
    ).toBe("VALIDATION");
    s.done();
  });

  test("an invalid name is refused before any request", async () => {
    const s = stub([]);
    expect(
      await fleetCode(
        adapter.servers.create(s.ctx, { ...serverInput, name: "Web_1" }),
      ),
    ).toBe("VALIDATION");
    expect(s.seen).toEqual([]);
  });

  test("get parses the droplet; a 404 is null", async () => {
    const s = stub([
      { method: "GET", path: "/droplets/3164444", reply: "getDroplet" },
      {
        method: "GET",
        path: "/droplets/42",
        status: 404,
        reply: "error.notFound",
      },
    ]);
    expect(await adapter.servers.get(s.ctx, "3164444")).toEqual({
      providerId: "3164444",
      name: `web-cf-${FLEET}-${T_SRV}`,
      location: "nyc3",
      serverType: "s-1vcpu-1gb",
      state: "running",
      ipv4: "192.241.165.154",
      ipv6: "2604:a880:0:1010::18a:a001",
      carrier: { fleetId: FLEET, token: T_SRV },
      tags: ["web", "env:prod", fleetTag(FLEET), tokenTag(T_SRV)],
      createdAt: Date.parse("2020-07-21T18:37:44Z"),
    });
    expect(await adapter.servers.get(s.ctx, "42")).toBeNull();
    s.done();
  });

  test("a non-numeric droplet id is refused before any request", async () => {
    const s = stub([]);
    expect(await fleetCode(adapter.servers.get(s.ctx, "../account"))).toBe(
      "VALIDATION",
    );
    expect(s.seen).toEqual([]);
  });

  test("findByToken filters by the token tag", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/droplets",
        query: { tag_name: tokenTag(T_SRV), page: "1", per_page: "200" },
        reply: "listDroplets",
      },
    ]);
    const found = await adapter.servers.findByToken(s.ctx, T_SRV);
    expect(found?.providerId).toBe("3164444");
    expect(found?.carrier).toEqual({ fleetId: FLEET, token: T_SRV });
    s.done();
  });

  test("findByToken skips another location", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/droplets",
        query: { tag_name: tokenTag(T_SRV), page: "1", per_page: "200" },
        reply: "listDroplets",
      },
    ]);
    expect(await adapter.servers.findByToken(s.ctx, T_SRV, "ams3")).toBeNull();
    s.done();
  });

  test("list returns one page and the next page as its cursor", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/droplets",
        query: { page: "1", per_page: "200" },
        reply: "listDroplets.page1",
      },
      {
        method: "GET",
        path: "/droplets",
        query: { page: "2", per_page: "200" },
        reply: "listDroplets",
      },
    ]);
    const first = await adapter.servers.list(s.ctx, {});
    expect(first.items.map((d) => d.providerId)).toEqual([
      "3164444",
      "3164459",
    ]);
    expect(first.cursor).toBe("2");
    const second = await adapter.servers.list(s.ctx, { cursor: "2" });
    expect(second.cursor).toBeUndefined();
    expect(second.items[0]?.carrier).toEqual({ fleetId: FLEET, token: T_SRV });
    s.done();
  });

  test("list narrows to a location", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/droplets",
        query: { page: "1", per_page: "200" },
        reply: "listDroplets",
      },
    ]);
    expect(
      (await adapter.servers.list(s.ctx, { location: "ams3" })).items,
    ).toEqual([]);
    s.done();
  });

  const tagCount = (count: number) => ({
    method: "GET",
    path: "/tags/convex-fleet-token:srvtokenabcdefgh",
    reply: {
      tag: {
        name: "convex-fleet-token:srvtokenabcdefgh",
        resources: { count },
      },
    },
  });

  // Found live (Task 19): every create leaves a per-resource tag that
  // nothing deleted (11 were left in the test account). Once a droplet is
  // deleted, its token tag goes too, but only when DigitalOcean reports no
  // resource left on it (deleting a tag strips it from every resource);
  // the fleet tag and the app's own tags are never touched.
  test("deleting a droplet removes its token tag", async () => {
    const s = stub([
      { method: "GET", path: "/droplets/3164444", reply: "getDroplet" },
      { method: "DELETE", path: "/droplets/3164444" },
      tagCount(0),
      { method: "DELETE", path: "/tags/convex-fleet-token:srvtokenabcdefgh" },
    ]);
    await adapter.servers.delete(s.ctx, "3164444");
    s.done();
  });

  // A firewall is not a tagged resource, so its selector tag counts 0 once
  // its last droplet is deleted while the firewall still exists. That tag
  // belongs to the firewall and goes only with it (the sleep/wake pattern:
  // delete the only server, keep the firewall, create again later).
  const selector = `convex-fleet-fw-${T_FW}`;
  const withSelector = () => {
    const d = fx("getDroplet") as { droplet: { tags: string[] } };
    d.droplet.tags = [...d.droplet.tags, selector];
    return d;
  };

  test("deleting a droplet keeps its firewall's selector tag", async () => {
    const s = stub([
      { method: "GET", path: "/droplets/3164444", reply: withSelector() },
      { method: "DELETE", path: "/droplets/3164444" },
      tagCount(0),
      { method: "DELETE", path: "/tags/convex-fleet-token:srvtokenabcdefgh" },
    ]);
    await adapter.servers.delete(s.ctx, "3164444");
    s.done();
    expect(s.seen.map((r) => r.path)).not.toContain(`/tags/${selector}`);
  });

  test("a create after the only droplet's delete still gets the firewall's selector tag", async () => {
    const s = stub([
      { method: "GET", path: "/droplets/3164444", reply: withSelector() },
      { method: "DELETE", path: "/droplets/3164444" },
      tagCount(0),
      { method: "DELETE", path: "/tags/convex-fleet-token:srvtokenabcdefgh" },
      { method: "GET", path: `/firewalls/${FW_ID}`, reply: "getFirewall" },
      {
        method: "POST",
        path: "/droplets",
        status: 202,
        body: {
          name: `web-cf-${FLEET}-${T_SRV}`,
          region: "nyc3",
          size: "s-1vcpu-1gb",
          image: 63663980,
          ssh_keys: [FINGERPRINT],
          tags: [fleetTag(FLEET), tokenTag(T_SRV), selector],
        },
        reply: "createDroplet",
      },
    ]);
    await adapter.servers.delete(s.ctx, "3164444");
    await adapter.servers.create(s.ctx, {
      ...serverInput,
      firewallIds: [FW_ID],
    });
    s.done();
  });

  describe("tags, with no wait between reads", () => {
    const delay = TAG_POLL.delayMs;
    beforeAll(() => {
      TAG_POLL.delayMs = 0;
    });
    afterAll(() => {
      TAG_POLL.delayMs = delay;
    });

    test("a tag still on another resource is kept", async () => {
      const s = stub([
        { method: "GET", path: "/droplets/3164444", reply: "getDroplet" },
        { method: "DELETE", path: "/droplets/3164444" },
        ...Array.from({ length: TAG_POLL.attempts }, () => tagCount(1)),
      ]);
      await adapter.servers.delete(s.ctx, "3164444");
      s.done();
      expect(s.seen.filter((r) => r.method === "DELETE")).toHaveLength(1);
    });

    test("a droplet still being destroyed is waited for, then its tag goes", async () => {
      const s = stub([
        { method: "GET", path: "/droplets/3164444", reply: "getDroplet" },
        { method: "DELETE", path: "/droplets/3164444" },
        tagCount(1),
        tagCount(0),
        { method: "DELETE", path: "/tags/convex-fleet-token:srvtokenabcdefgh" },
      ]);
      await adapter.servers.delete(s.ctx, "3164444");
      s.done();
    });
  });

  test("a failed tag cleanup never fails the delete", async () => {
    const s = stub([
      { method: "GET", path: "/droplets/3164444", reply: "getDroplet" },
      { method: "DELETE", path: "/droplets/3164444" },
      {
        method: "GET",
        path: "/tags/convex-fleet-token:srvtokenabcdefgh",
        status: 403,
        reply: "error.forbidden",
      },
    ]);
    await adapter.servers.delete(s.ctx, "3164444");
    s.done();
    expect(s.warnings.join(" ")).toContain(
      "convex-fleet-token:srvtokenabcdefgh",
    );
  });

  test("deleteOwned deletes a droplet carrying our fleet id", async () => {
    const s = stub([
      { method: "GET", path: "/droplets/3164444", reply: "getDroplet" },
      { method: "GET", path: "/droplets/3164444", reply: "getDroplet" },
      { method: "DELETE", path: "/droplets/3164444" },
      tagCount(0),
      { method: "DELETE", path: "/tags/convex-fleet-token:srvtokenabcdefgh" },
    ]);
    expect(
      await deleteOwned(adapter, "server", s.ctx, {
        id: "3164444",
        fleetId: FLEET,
      }),
    ).toBe("deleted");
    s.done();
  });

  test("deleteOwned refuses another fleet's droplet and sends no DELETE", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/droplets/3164444",
        reply: "getDroplet.foreign",
      },
    ]);
    expect(
      await fleetCode(
        deleteOwned(adapter, "server", s.ctx, {
          id: "3164444",
          fleetId: FLEET,
        }),
      ),
    ).toBe("FOREIGN");
    s.done();
    expect(s.seen.map((r) => r.method)).not.toContain("DELETE");
  });

  test("a delete refused while the droplet is locked is busy", async () => {
    const s = stub([
      { method: "GET", path: "/droplets/3164444", reply: "getDroplet" },
      {
        method: "DELETE",
        path: "/droplets/3164444",
        status: 422,
        reply: {
          id: "unprocessable_entity",
          message: "Droplet is currently locked",
        },
      },
    ]);
    const err = await caught(adapter.servers.delete(s.ctx, "3164444"));
    expect(isProviderCallError(err) && adapter.classify(err)).toBe("busy");
  });

  test.each([
    ["on", "power_on"],
    ["off", "power_off"],
    ["reboot", "reboot"],
  ] as const)("power %s posts the %s action", async (action, type) => {
    const s = stub([
      {
        method: "POST",
        path: "/droplets/3164444/actions",
        status: 201,
        body: { type },
        reply: "dropletAction",
      },
    ]);
    await adapter.servers.power?.(s.ctx, "3164444", action);
    s.done();
  });

  test("setCarrier tags the droplet in place, replacing a stale carrier tag", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/droplets/3164444",
        reply: "getDroplet.foreign",
      },
      // The new tag goes on first, so the droplet always carries a carrier
      // tag (ambiguous, hence FOREIGN, for a moment; never none at all).
      {
        method: "POST",
        path: "/tags",
        status: 201,
        body: { name: fleetTag(FLEET) },
        reply: "createTag",
      },
      {
        method: "POST",
        path: `/tags/${fleetTag(FLEET)}/resources`,
        body: {
          resources: [{ resource_id: "3164444", resource_type: "droplet" }],
        },
      },
      {
        method: "DELETE",
        path: `/tags/${fleetTag(OTHER)}/resources`,
        body: {
          resources: [{ resource_id: "3164444", resource_type: "droplet" }],
        },
      },
    ]);
    // The foreign droplet already carries the token tag; only the fleet differs.
    await adapter.servers.setCarrier?.(s.ctx, "3164444", FLEET, T_SRV);
    s.done();
  });

  test("setCarrier on a droplet that already carries it writes nothing", async () => {
    const s = stub([
      { method: "GET", path: "/droplets/3164444", reply: "getDroplet" },
    ]);
    await adapter.servers.setCarrier?.(s.ctx, "3164444", FLEET, T_SRV);
    s.done();
  });
});

// ---------------------------------------------------------------------------

describe("reserved IPs (carrier none)", () => {
  const ips = adapter.reservedIps;
  if (ips === undefined) throw new Error("reservedIps declared");

  test("create reserves an IP to the region", async () => {
    const s = stub([
      {
        method: "POST",
        path: "/reserved_ips",
        status: 202,
        body: { region: "nyc3" },
        reply: "createReservedIp",
      },
    ]);
    const ip = await ips.create(s.ctx, {
      name: "edge",
      location: "nyc3",
      fleetId: FLEET,
      token: T_SRV,
    });
    expect(ip).toEqual({
      providerId: "45.55.96.47",
      ip: "45.55.96.47",
      location: "nyc3",
      carrier: null,
    });
    s.done();
  });

  test("get reads the droplet it is assigned to; a 404 is null", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/reserved_ips/45.55.96.47",
        reply: "getReservedIp.assigned",
      },
      {
        method: "GET",
        path: "/reserved_ips/192.0.2.1",
        status: 404,
        reply: "error.notFound",
      },
    ]);
    expect(await ips.get(s.ctx, "45.55.96.47")).toEqual({
      providerId: "45.55.96.47",
      ip: "45.55.96.47",
      location: "nyc3",
      serverId: "3164444",
      carrier: null,
    });
    expect(await ips.get(s.ctx, "192.0.2.1")).toBeNull();
    s.done();
  });

  test("list pages the account's IPs", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/reserved_ips",
        query: { page: "1", per_page: "200" },
        reply: "listReservedIps",
      },
    ]);
    const page = await ips.list(s.ctx, { location: "nyc3" });
    expect(page.items.map((i) => i.ip)).toEqual(["45.55.96.47"]);
    expect(page.cursor).toBeUndefined();
    s.done();
  });

  test("findByToken finds nothing without asking: nothing carries a token", async () => {
    const s = stub([]);
    expect(await ips.findByToken(s.ctx, T_SRV)).toBeNull();
    expect(s.seen).toEqual([]);
  });

  const droplet = (fixture: "createDroplet" | "getDroplet") => ({
    method: "GET" as const,
    path: "/droplets/3164444",
    reply: fixture,
  });
  const assign = (over: { status?: number; reply?: string } = {}) => ({
    method: "POST" as const,
    path: "/reserved_ips/45.55.96.47/actions",
    status: 201,
    body: { type: "assign", droplet_id: 3164444 },
    reply: "reservedIpAction",
    ...over,
  });

  test("attach assigns with an action after the droplet is ready", async () => {
    const s = stub([droplet("getDroplet"), assign()]);
    await ips.attach?.(s.ctx, "45.55.96.47", "3164444");
    s.done();
  });

  describe("with no wait between reads", () => {
    const delay = ATTACH_POLL.delayMs;
    beforeAll(() => {
      ATTACH_POLL.delayMs = 0;
    });
    afterAll(() => {
      ATTACH_POLL.delayMs = delay;
    });

    test("attach to a droplet still new waits for active", async () => {
      // `createDroplet`'s droplet is `new`, `getDroplet`'s `active`.
      const s = stub([
        droplet("createDroplet"),
        droplet("createDroplet"),
        droplet("getDroplet"),
        assign(),
      ]);
      await ips.attach?.(s.ctx, "45.55.96.47", "3164444");
      s.done();
    });

    test("attach gives up after the same bounded reads as AWS, busy, with no assign", async () => {
      const s = stub(
        Array.from({ length: ATTACH_POLL.attempts }, () =>
          droplet("createDroplet"),
        ),
      );
      const e = (await caught(
        ips.attach?.(s.ctx, "45.55.96.47", "3164444") ?? Promise.resolve(),
      )) as ProviderHttpError;
      s.done();
      expect(isProviderCallError(e)).toBe(true);
      expect(adapter.classify(e)).toBe("busy");
      expect(ATTACH_POLL).toEqual({ attempts: 12, delayMs: 0 });
    });
  });

  test("a 422 on the assign while the droplet is still new is busy", async () => {
    const s = stub([
      droplet("getDroplet"),
      assign({ status: 422, reply: "error.unprocessableEntity" }),
      droplet("createDroplet"),
    ]);
    const e = (await caught(
      ips.attach?.(s.ctx, "45.55.96.47", "3164444") ?? Promise.resolve(),
    )) as ProviderHttpError;
    s.done();
    expect(isProviderCallError(e)).toBe(true);
    expect(adapter.classify(e)).toBe("busy");
  });

  test("a 422 on the assign to an active droplet stays the refusal it was", async () => {
    const s = stub([
      droplet("getDroplet"),
      assign({ status: 422, reply: "error.unprocessableEntity" }),
      droplet("getDroplet"),
    ]);
    const e = (await caught(
      ips.attach?.(s.ctx, "45.55.96.47", "3164444") ?? Promise.resolve(),
    )) as ProviderHttpError;
    s.done();
    expect(e.status).toBe(422);
    expect(adapter.classify(e)).toBe("validation");
  });

  test("detach unassigns with an action", async () => {
    const s = stub([
      {
        method: "POST",
        path: "/reserved_ips/45.55.96.47/actions",
        status: 201,
        body: { type: "unassign" },
        reply: "reservedIpAction",
      },
    ]);
    await ips.detach?.(s.ctx, "45.55.96.47");
    s.done();
  });

  test("attach refuses a non-numeric droplet id before any request", async () => {
    const s = stub([]);
    expect(
      await fleetCode(
        ips.attach?.(s.ctx, "45.55.96.47", "x1") ?? Promise.resolve(),
      ),
    ).toBe("VALIDATION");
  });

  const IP = "/reserved_ips/45.55.96.47";
  const ipAction = (status: string) => ({
    action: { id: 72531856, status, type: "unassign_ip" },
  });
  const gone = {
    method: "GET",
    path: IP,
    status: 404,
    reply: "error.notFound",
  };

  describe("delete, with no wait between reads", () => {
    const delay = ATTACH_POLL.delayMs;
    beforeAll(() => {
      ATTACH_POLL.delayMs = 0;
    });
    afterAll(() => {
      ATTACH_POLL.delayMs = delay;
    });

    test("delete unassigns an assigned IP first, waits for it, and checks the IP is gone", async () => {
      const s = stub([
        { method: "GET", path: IP, reply: "getReservedIp.assigned" },
        {
          method: "POST",
          path: `${IP}/actions`,
          status: 201,
          body: { type: "unassign" },
          reply: ipAction("in-progress"),
        },
        {
          method: "GET",
          path: `${IP}/actions/72531856`,
          reply: ipAction("completed"),
        },
        { method: "DELETE", path: IP },
        gone,
      ]);
      await ips.delete(s.ctx, "45.55.96.47");
      s.done();
    });

    // Found live (Task 19): the IP's droplet had just been destroyed. The
    // unassign was accepted and its action later `errored`; the DELETE sent
    // while it ran answered 204, and the IP stayed (its row went `deleted`).
    test("an unassign still running is waited for before the DELETE", async () => {
      const s = stub([
        { method: "GET", path: IP, reply: "getReservedIp.assigned" },
        {
          method: "POST",
          path: `${IP}/actions`,
          status: 201,
          body: { type: "unassign" },
          reply: ipAction("in-progress"),
        },
        {
          method: "GET",
          path: `${IP}/actions/72531856`,
          reply: ipAction("in-progress"),
        },
        {
          method: "GET",
          path: `${IP}/actions/72531856`,
          reply: ipAction("completed"),
        },
        { method: "DELETE", path: IP },
        gone,
      ]);
      await ips.delete(s.ctx, "45.55.96.47");
      s.done();
    });

    test("an unassign that errors is busy, and no DELETE is sent", async () => {
      const s = stub([
        { method: "GET", path: IP, reply: "getReservedIp.assigned" },
        {
          method: "POST",
          path: `${IP}/actions`,
          status: 201,
          body: { type: "unassign" },
          reply: ipAction("in-progress"),
        },
        {
          method: "GET",
          path: `${IP}/actions/72531856`,
          reply: ipAction("errored"),
        },
      ]);
      const e = await caught(ips.delete(s.ctx, "45.55.96.47"));
      expect(isProviderCallError(e) && adapter.classify(e)).toBe("busy");
      expect(s.seen.map((r) => r.method)).not.toContain("DELETE");
      s.done();
    });

    test("a DELETE answered 204 while the IP is still listed is busy, never done", async () => {
      const s = stub([
        { method: "GET", path: IP, reply: "getReservedIp" },
        { method: "DELETE", path: IP },
        { method: "GET", path: IP, reply: "getReservedIp" },
      ]);
      const e = await caught(ips.delete(s.ctx, "45.55.96.47"));
      expect(isProviderCallError(e) && adapter.classify(e)).toBe("busy");
      s.done();
    });
  });

  test("deleteOwned deletes only when the row's stored fleet id is ours", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/reserved_ips/45.55.96.47",
        reply: "getReservedIp",
      },
      {
        method: "GET",
        path: "/reserved_ips/45.55.96.47",
        reply: "getReservedIp",
      },
      {
        method: "GET",
        path: "/reserved_ips/45.55.96.47",
        reply: "getReservedIp",
      },
      { method: "DELETE", path: "/reserved_ips/45.55.96.47" },
      gone,
    ]);
    expect(
      await fleetCode(
        deleteOwned(adapter, "reservedIp", s.ctx, {
          id: "45.55.96.47",
          fleetId: FLEET,
          rowFleetId: OTHER,
        }),
      ),
    ).toBe("FOREIGN");
    expect(s.seen.map((r) => r.method)).not.toContain("DELETE");
    expect(
      await deleteOwned(adapter, "reservedIp", s.ctx, {
        id: "45.55.96.47",
        fleetId: FLEET,
        rowFleetId: FLEET,
      }),
    ).toBe("deleted");
    s.done();
  });
});

// ---------------------------------------------------------------------------

describe("firewalls (carrier name, selector tag)", () => {
  const fws = adapter.firewalls;
  if (fws === undefined) throw new Error("firewalls declared");
  const selector = `convex-fleet-fw-${T_FW}`;
  const allOut = [
    {
      protocol: "tcp",
      ports: "0",
      destinations: { addresses: ["0.0.0.0/0", "::/0"] },
    },
    {
      protocol: "udp",
      ports: "0",
      destinations: { addresses: ["0.0.0.0/0", "::/0"] },
    },
    { protocol: "icmp", destinations: { addresses: ["0.0.0.0/0", "::/0"] } },
  ];

  test("create makes the selector tag, then the firewall named with the carrier", async () => {
    const s = stub([
      {
        method: "POST",
        path: "/tags",
        status: 201,
        body: { name: selector },
        reply: "createTag",
      },
      {
        method: "POST",
        path: "/firewalls",
        status: 202,
        body: {
          name: `web-cf-${FLEET}-${T_FW}`,
          inbound_rules: [
            {
              protocol: "tcp",
              ports: "22",
              sources: { addresses: ["203.0.113.0/24"] },
            },
            { protocol: "icmp", sources: { addresses: ["0.0.0.0/0"] } },
            {
              protocol: "udp",
              ports: "0",
              sources: { addresses: ["198.51.100.7"] },
            },
          ],
          outbound_rules: allOut,
          tags: [selector],
        },
        reply: "createFirewall",
      },
    ]);
    const fw = await fws.create(s.ctx, {
      name: "web",
      inbound: [
        { protocol: "tcp", ports: "22", sources: ["203.0.113.0/24"] },
        { protocol: "icmp", sources: ["0.0.0.0/0"] },
        { protocol: "udp", sources: ["198.51.100.7"] },
      ],
      fleetId: FLEET,
      token: T_FW,
    });
    expect(fw).toEqual({
      providerId: FW_ID,
      name: `web-cf-${FLEET}-${T_FW}`,
      carrier: { fleetId: FLEET, token: T_FW },
      tags: [selector],
      createdAt: Date.parse("2017-05-23T21:24:00Z"),
    });
    s.done();
  });

  test("declared outbound rules are sent as given", async () => {
    const s = stub([
      {
        method: "POST",
        path: "/tags",
        status: 201,
        body: { name: selector },
        reply: "createTag",
      },
      {
        method: "POST",
        path: "/firewalls",
        status: 202,
        body: {
          name: `web-cf-${FLEET}-${T_FW}`,
          inbound_rules: [],
          outbound_rules: [
            {
              protocol: "tcp",
              ports: "443",
              destinations: { addresses: ["0.0.0.0/0"] },
            },
          ],
          tags: [selector],
        },
        reply: "createFirewall",
      },
    ]);
    await fws.create(s.ctx, {
      name: "web",
      inbound: [],
      outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
      fleetId: FLEET,
      token: T_FW,
    });
    s.done();
  });

  test("outbound [] (deny all) is a firewall with no outbound rules; omitted allows all", async () => {
    const s = stub([
      {
        method: "POST",
        path: "/tags",
        status: 201,
        body: { name: selector },
        reply: "createTag",
      },
      {
        method: "POST",
        path: "/firewalls",
        status: 202,
        body: {
          name: `web-cf-${FLEET}-${T_FW}`,
          inbound_rules: [],
          outbound_rules: [],
          tags: [selector],
        },
        reply: "createFirewall",
      },
    ]);
    await fws.create(s.ctx, {
      name: "web",
      inbound: [],
      outbound: [],
      fleetId: FLEET,
      token: T_FW,
    });
    s.done();
    // Omitted: the allow-all outbound rules (the create test above).
    expect(allOut.length).toBeGreaterThan(0);
  });

  test("list returns the page of firewalls", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/firewalls",
        query: { page: "1", per_page: "200" },
        reply: "listFirewalls",
      },
    ]);
    const page = await fws.list(s.ctx, {});
    expect(page).toEqual({
      items: [
        {
          providerId: "fb6045f1-cf1d-4ca3-bfac-18832663025b",
          name: `web-cf-${FLEET}-${T_FW}`,
          carrier: { fleetId: FLEET, token: T_FW },
          tags: [selector],
          createdAt: Date.parse("2017-05-23T21:23:59Z"),
        },
      ],
    });
    s.done();
  });

  test("findByToken finds the firewall by its name's carrier", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/firewalls",
        query: { page: "1", per_page: "200" },
        reply: "listFirewalls",
      },
    ]);
    const found = await fws.findByToken(s.ctx, T_FW);
    expect(found?.providerId).toBe("fb6045f1-cf1d-4ca3-bfac-18832663025b");
    expect(found?.carrier).toEqual({ fleetId: FLEET, token: T_FW });
    s.done();
  });

  test("a catalog listing cut at its page cap throws a transient incomplete_listing error", async () => {
    const script: Expected[] = Array.from({ length: 5 }, (_, n) => ({
      method: "GET",
      path: "/regions",
      query: { page: String(n + 1), per_page: "200" },
      reply: {
        regions: [],
        links: {
          pages: {
            next: `https://api.digitalocean.com/v2/regions?page=${n + 2}&per_page=200`,
          },
        },
      },
    }));
    const s = stub(script);
    const e = await adapter.catalog.locations(s.ctx).then(
      () => null,
      (x: unknown) => x,
    );
    s.done();
    expect(e).toMatchObject({ status: 0, code: "incomplete_listing" });
    expect(adapter.classify(e as ProviderHttpError)).toBe("transient");
  });

  test("findByToken stops at its page cap with one warning, and throws", async () => {
    let page = 0;
    const script: Expected[] = Array.from({ length: 10 }, () => {
      page += 1;
      const reply = fx("listFirewalls") as Record<string, unknown>;
      for (const f of reply.firewalls as { name: string }[]) f.name = "other";
      reply.links = {
        pages: {
          next: `https://api.digitalocean.com/v2/firewalls?page=${page + 1}&per_page=200`,
        },
      };
      return {
        method: "GET",
        path: "/firewalls",
        query: { page: String(page), per_page: "200" },
        reply,
      };
    });
    const s = stub(script);
    // It throws rather than answer "not found" from part of the list.
    const e = await caught(fws.findByToken(s.ctx, T_FW));
    expect(e).toMatchObject({ status: 0, code: "incomplete_listing" });
    s.done();
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings[0]).toMatch(/cap/);
  });

  test("update keeps the name, droplets and tags, and replaces the rules", async () => {
    const fw = fx("getFirewall") as {
      firewall: { droplet_ids: number[]; tags: string[] };
    };
    const s = stub([
      { method: "GET", path: `/firewalls/${FW_ID}`, reply: "getFirewall" },
      {
        method: "PUT",
        path: `/firewalls/${FW_ID}`,
        body: {
          name: `web-cf-${FLEET}-${T_FW}`,
          inbound_rules: [
            {
              protocol: "tcp",
              ports: "443",
              sources: { addresses: ["0.0.0.0/0"] },
            },
          ],
          outbound_rules: allOut,
          droplet_ids: fw.firewall.droplet_ids,
          tags: fw.firewall.tags,
        },
        reply: "updateFirewall",
      },
    ]);
    await fws.update(s.ctx, FW_ID, {
      inbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
    });
    s.done();
  });

  test("attach and detach tag and untag the droplet with the firewall's selector", async () => {
    const resources = {
      resources: [{ resource_id: "3164444", resource_type: "droplet" }],
    };
    const s = stub([
      { method: "GET", path: `/firewalls/${FW_ID}`, reply: "getFirewall" },
      {
        method: "POST",
        path: `/tags/${selector}/resources`,
        body: resources,
      },
      { method: "GET", path: `/firewalls/${FW_ID}`, reply: "getFirewall" },
      {
        method: "DELETE",
        path: `/tags/${selector}/resources`,
        body: resources,
      },
    ]);
    await fws.attach(s.ctx, FW_ID, "3164444");
    await fws.detach(s.ctx, FW_ID, "3164444");
    s.done();
  });

  test("get parses the carrier; a 404 is null", async () => {
    const s = stub([
      { method: "GET", path: `/firewalls/${FW_ID}`, reply: "getFirewall" },
      {
        method: "GET",
        path: "/firewalls/nope",
        status: 404,
        reply: "error.notFound",
      },
    ]);
    expect((await fws.get(s.ctx, FW_ID))?.carrier).toEqual({
      fleetId: FLEET,
      token: T_FW,
    });
    expect(await fws.get(s.ctx, "nope")).toBeNull();
    s.done();
  });

  test("deleteOwned refuses another fleet's firewall and sends no DELETE", async () => {
    const s = stub([
      {
        method: "GET",
        path: `/firewalls/${FW_ID}`,
        reply: "getFirewall.foreign",
      },
    ]);
    expect(
      await fleetCode(
        deleteOwned(adapter, "firewall", s.ctx, { id: FW_ID, fleetId: FLEET }),
      ),
    ).toBe("FOREIGN");
    s.done();
    expect(s.seen.map((r) => r.method)).not.toContain("DELETE");
  });

  test("deleteOwned deletes our firewall, then its selector tag once nothing carries it", async () => {
    const SEL = "/tags/convex-fleet-fw-fwtokenabcdefgh2";
    const s = stub([
      { method: "GET", path: `/firewalls/${FW_ID}`, reply: "getFirewall" },
      { method: "GET", path: `/firewalls/${FW_ID}`, reply: "getFirewall" },
      { method: "DELETE", path: `/firewalls/${FW_ID}` },
      {
        method: "GET",
        path: SEL,
        reply: {
          tag: {
            name: "convex-fleet-fw-fwtokenabcdefgh2",
            resources: { count: 0 },
          },
        },
      },
      { method: "DELETE", path: SEL },
    ]);
    expect(
      await deleteOwned(adapter, "firewall", s.ctx, {
        id: FW_ID,
        fleetId: FLEET,
      }),
    ).toBe("deleted");
    s.done();
  });
});

// ---------------------------------------------------------------------------

describe("SSH keys (carrier name, fingerprint ids)", () => {
  const keys = adapter.sshKeys;
  if (keys === undefined) throw new Error("sshKeys declared");
  const publicKey =
    "ssh-rsa AEXAMPLEaC1yc2EAAAADAQABAAAAQQDDHr/jh2Jy4yALcK4JyWbVkPRaWmhck3IgCoeOO3z1e2dBowLh64QAM+Qb72pxekALga2oi4GvT+TlWNhzPH4V example";

  test("create names the key with the carrier; its id is the fingerprint", async () => {
    const s = stub([
      {
        method: "POST",
        path: "/account/keys",
        status: 201,
        body: { name: `deploy-cf-${FLEET}-${T_KEY}`, public_key: publicKey },
        reply: "createSshKey",
      },
    ]);
    const key = await keys.create(s.ctx, {
      name: "deploy",
      publicKey,
      fleetId: FLEET,
      token: T_KEY,
    });
    expect(key).toEqual({
      providerId: FINGERPRINT,
      name: `deploy-cf-${FLEET}-${T_KEY}`,
      fingerprint: FINGERPRINT,
      carrier: { fleetId: FLEET, token: T_KEY },
    });
    s.done();
  });

  test("get looks the key up by fingerprint, never by listing", async () => {
    const s = stub([
      {
        method: "GET",
        path: `/account/keys/${FINGERPRINT}`,
        reply: "getSshKey",
      },
    ]);
    expect((await keys.get(s.ctx, FINGERPRINT))?.carrier).toEqual({
      fleetId: FLEET,
      token: T_KEY,
    });
    s.done();
  });

  test("list returns the page of keys, ids as fingerprints", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/account/keys",
        query: { page: "2", per_page: "200" },
        reply: "listSshKeys",
      },
    ]);
    expect(await keys.list(s.ctx, { cursor: "2" })).toEqual({
      items: [
        {
          providerId: "3b:16:e4:bf:8b:00:8b:b8:59:8c:a9:d3:f0:19:fa:45",
          name: `deploy-cf-${FLEET}-${T_KEY}`,
          fingerprint: "3b:16:e4:bf:8b:00:8b:b8:59:8c:a9:d3:f0:19:fa:45",
          carrier: { fleetId: FLEET, token: T_KEY },
        },
      ],
    });
    s.done();
  });

  test("delete sends DELETE /account/keys/:fingerprint", async () => {
    const s = stub([
      { method: "DELETE", path: `/account/keys/${FINGERPRINT}` },
    ]);
    await keys.delete(s.ctx, FINGERPRINT);
    s.done();
  });

  test("findByToken pages the key list (rate-limited, so off the hot path)", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/account/keys",
        query: { page: "1", per_page: "200" },
        reply: "listSshKeys",
      },
    ]);
    const found = await keys.findByToken(s.ctx, T_KEY);
    expect(found?.providerId).toBe(
      "3b:16:e4:bf:8b:00:8b:b8:59:8c:a9:d3:f0:19:fa:45",
    );
    s.done();
  });

  test("deleteOwned refuses another fleet's key and sends no DELETE", async () => {
    const s = stub([
      {
        method: "GET",
        path: `/account/keys/${FINGERPRINT}`,
        reply: "getSshKey.foreign",
      },
    ]);
    expect(
      await fleetCode(
        deleteOwned(adapter, "sshKey", s.ctx, {
          id: FINGERPRINT,
          fleetId: FLEET,
        }),
      ),
    ).toBe("FOREIGN");
    s.done();
    expect(s.seen.map((r) => r.method)).not.toContain("DELETE");
  });

  test("deleteOwned deletes our key by fingerprint", async () => {
    const s = stub([
      {
        method: "GET",
        path: `/account/keys/${FINGERPRINT}`,
        reply: "getSshKey",
      },
      { method: "DELETE", path: `/account/keys/${FINGERPRINT}` },
    ]);
    expect(
      await deleteOwned(adapter, "sshKey", s.ctx, {
        id: FINGERPRINT,
        fleetId: FLEET,
      }),
    ).toBe("deleted");
    s.done();
  });
});

// ---------------------------------------------------------------------------

describe("images (snapshots, carrier name, regional)", () => {
  const images = adapter.images;
  if (images === undefined) throw new Error("images declared");

  test("snapshot posts the action named with the carrier, then reports the id unknown (find by token)", async () => {
    const s = stub([
      {
        method: "POST",
        path: "/droplets/3164444/actions",
        status: 201,
        body: { type: "snapshot", name: `base-cf-${FLEET}-${T_IMG}` },
        reply: "dropletAction.snapshot",
      },
    ]);
    const err = await caught(
      images.snapshot(s.ctx, {
        serverId: "3164444",
        name: "base",
        location: "nyc3",
        fleetId: FLEET,
        token: T_IMG,
      }),
    );
    s.done();
    expect(isProviderCallError(err)).toBe(true);
    if (!isProviderCallError(err)) return;
    expect(err.status).toBe(0);
    expect(err.code).toBe("snapshot_pending");
    // Ambiguous, never failed: the component reconciles the row by token.
    expect(adapter.classify(err)).toBe("transient");
  });

  test("copy runs the transfer action again and returns the same image with the region added", async () => {
    // The documented transfer action is for image 7938269 into nyc3; the
    // image reply is the documented snapshot, held in nyc2 only.
    const held = fx("getImage.snapshot") as {
      image: { id: number; regions: string[] };
    };
    held.image.id = 7938269;
    held.image.regions = ["nyc2"];
    const s = stub([
      { method: "GET", path: "/images/7938269", reply: held },
      {
        method: "POST",
        path: "/images/7938269/actions",
        status: 201,
        body: { type: "transfer", region: "nyc3" },
        reply: "imageAction",
      },
    ]);
    const copied = await images.copy?.(s.ctx, {
      imageId: "7938269",
      name: "base",
      from: "nyc2",
      to: "nyc3",
      fleetId: FLEET,
      token: T_IMG,
    });
    s.done();
    expect(copied).toEqual({
      providerId: "7938269",
      name: `base-cf-${FLEET}-${T_IMG}`,
      location: "nyc3",
      locations: ["nyc2", "nyc3"],
      // Usable in nyc3 only once the transfer completes.
      state: "pending",
      carrier: { fleetId: FLEET, token: T_IMG },
      tags: [],
      createdAt: Date.parse("2014-11-04T22:23:02Z"),
    });
  });

  test("copy of a region the image already holds reads it, makes no transfer, and returns it as it is", async () => {
    const s = stub([
      { method: "GET", path: "/images/7555620", reply: "getImage.snapshot" },
    ]);
    const copied = await images.copy?.(s.ctx, {
      imageId: "7555620",
      name: "base",
      from: "nyc2",
      to: "nyc3",
      fleetId: FLEET,
      token: T_IMG,
    });
    s.done();
    expect(copied?.locations).toEqual(["nyc2", "nyc3"]);
    expect(copied?.state).toBe("available");
  });

  /** The documented snapshot as image 7938269, held in `regions`. */
  const imageIn = (regions: string[]) => {
    const held = fx("getImage.snapshot") as {
      image: { id: number; regions: string[] };
    };
    held.image.id = 7938269;
    held.image.regions = regions;
    return held;
  };
  const refusedTransfer = {
    method: "POST" as const,
    path: "/images/7938269/actions",
    status: 422,
    body: { type: "transfer", region: "nyc3" },
    reply: "error.unprocessableEntity",
  };
  /** The image's actions: the documented transfer into nyc3, with `status`. */
  const actions = (status: string | null) => ({
    method: "GET" as const,
    path: "/images/7938269/actions",
    query: { page: "1", per_page: "200" },
    reply: {
      actions:
        status === null
          ? []
          : [
              {
                ...(fx("imageAction") as { action: object }).action,
                status,
              },
            ],
      links: {},
      meta: { total: status === null ? 0 : 1 },
    },
  });
  const copyToNyc3 = (s: ReturnType<typeof stub>) =>
    images.copy?.(s.ctx, {
      imageId: "7938269",
      name: "base",
      from: "nyc2",
      to: "nyc3",
      fleetId: FLEET,
      token: T_IMG,
    }) ?? Promise.reject(new Error("no copy"));

  test("a 422 on a retried transfer that already landed reads the image again: held", async () => {
    // The first POST was accepted, its reply lost (a 5xx); the retry's
    // 422 is DigitalOcean refusing a transfer the image now holds.
    const s = stub([
      { method: "GET", path: "/images/7938269", reply: imageIn(["nyc2"]) },
      refusedTransfer,
      {
        method: "GET",
        path: "/images/7938269",
        reply: imageIn(["nyc2", "nyc3"]),
      },
    ]);
    const copied = await copyToNyc3(s);
    s.done();
    expect(copied.state).toBe("available");
    expect(copied.locations).toEqual(["nyc2", "nyc3"]);
  });

  test("a 422 on a retried transfer still in progress keeps it pending", async () => {
    const s = stub([
      { method: "GET", path: "/images/7938269", reply: imageIn(["nyc2"]) },
      refusedTransfer,
      { method: "GET", path: "/images/7938269", reply: imageIn(["nyc2"]) },
      actions("in-progress"),
    ]);
    const copied = await copyToNyc3(s);
    s.done();
    expect(copied.state).toBe("pending");
    expect(copied.locations).toEqual(["nyc2", "nyc3"]);
  });

  test("a 422 with no transfer to the region in progress is the refusal it was", async () => {
    for (const status of [null, "errored", "completed"]) {
      const s = stub([
        { method: "GET", path: "/images/7938269", reply: imageIn(["nyc2"]) },
        refusedTransfer,
        { method: "GET", path: "/images/7938269", reply: imageIn(["nyc2"]) },
        actions(status),
      ]);
      const err = await caught(copyToNyc3(s));
      s.done();
      expect(isProviderCallError(err)).toBe(true);
      expect((err as ProviderHttpError).status).toBe(422);
    }
  });

  test("a copy that the provider refuses throws after reading the image", async () => {
    const held = fx("getImage.snapshot") as {
      image: { id: number; regions: string[] };
    };
    held.image.id = 7938269;
    held.image.regions = ["nyc2"];
    const s = stub([
      { method: "GET", path: "/images/7938269", reply: held },
      {
        method: "POST",
        path: "/images/7938269/actions",
        status: 422,
        body: { type: "transfer", region: "nyc3" },
        reply: "error.unprocessableEntity",
      },
      { method: "GET", path: "/images/7938269", reply: imageIn(["nyc2"]) },
      actions(null),
    ]);
    const err = await caught(
      images.copy?.(s.ctx, {
        imageId: "7938269",
        name: "base",
        from: "nyc2",
        to: "nyc3",
        fleetId: FLEET,
        token: T_IMG,
      }) ?? Promise.resolve(),
    );
    s.done();
    expect(isProviderCallError(err)).toBe(true);
  });

  test("get answers per region: a region the image is not in is null", async () => {
    const s = stub([
      { method: "GET", path: "/images/7555620", reply: "getImage.snapshot" },
      { method: "GET", path: "/images/7555620", reply: "getImage.snapshot" },
    ]);
    expect(await images.get(s.ctx, "7555620", "nyc3")).toEqual({
      providerId: "7555620",
      name: `base-cf-${FLEET}-${T_IMG}`,
      location: "nyc3",
      locations: ["nyc2", "nyc3"],
      state: "available",
      carrier: { fleetId: FLEET, token: T_IMG },
      tags: [],
      createdAt: Date.parse("2014-11-04T22:23:02Z"),
    });
    expect(await images.get(s.ctx, "7555620", "sfo3")).toBeNull();
    s.done();
  });

  test("list and findByToken read the account's private snapshots", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/images",
        query: { private: "true", page: "1", per_page: "200" },
        reply: "listImages",
      },
      {
        method: "GET",
        path: "/images",
        query: { private: "true", page: "1", per_page: "200" },
        reply: "listImages",
      },
    ]);
    const page = await images.list(s.ctx, { location: "nyc3" });
    // Only the first snapshot is held in nyc3.
    expect(page.items.map((i) => [i.providerId, i.location])).toEqual([
      ["7555620", "nyc3"],
    ]);
    const found = await images.findByToken(s.ctx, T_IMG, "nyc2");
    expect(found?.providerId).toBe("7555620");
    expect(found?.location).toBe("nyc2");
    s.done();
  });

  test("delete deletes the whole image where it is held in the row's region", async () => {
    // Held in nyc2 and nyc3: still one DELETE of the image, never a
    // region-only delete (which the original region refuses with a 422).
    const s = stub([
      { method: "GET", path: "/images/7555620", reply: "getImage.snapshot" },
      { method: "DELETE", path: "/images/7555620" },
      { method: "GET", path: "/images/7555620", reply: "getImage.snapshot" },
      { method: "DELETE", path: "/images/7555620" },
    ]);
    await images.delete(s.ctx, "7555620", "nyc3");
    await images.delete(s.ctx, "7555620");
    s.done();
  });

  test("deleting an image removes its token tag once nothing carries it", async () => {
    const held = fx("getImage.snapshot") as { image: object };
    const TOKEN_TAG = "/tags/convex-fleet-token:imgtokenabcdefgh";
    const s = stub([
      {
        method: "GET",
        path: "/images/7555620",
        reply: {
          image: {
            ...held.image,
            tags: [
              "convex-fleet-fleet:fleeta",
              "convex-fleet-token:imgtokenabcdefgh",
            ],
          },
        },
      },
      { method: "DELETE", path: "/images/7555620" },
      {
        method: "GET",
        path: TOKEN_TAG,
        reply: {
          tag: {
            name: "convex-fleet-token:imgtokenabcdefgh",
            resources: { count: 0 },
          },
        },
      },
      { method: "DELETE", path: TOKEN_TAG },
    ]);
    await images.delete(s.ctx, "7555620");
    s.done();
  });

  test("delete in a region the image is not held in deletes nothing", async () => {
    const s = stub([
      { method: "GET", path: "/images/7555620", reply: "getImage.snapshot" },
    ]);
    await images.delete(s.ctx, "7555620", "sfo3");
    s.done();
  });

  test("delete of an image already gone answers not-found", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/images/7555620",
        status: 404,
        reply: "error.notFound",
      },
      {
        method: "DELETE",
        path: "/images/7555620",
        status: 404,
        reply: "error.notFound",
      },
    ]);
    const err = await caught(images.delete(s.ctx, "7555620", "nyc3"));
    expect(isProviderCallError(err) && adapter.classify(err)).toBe("notFound");
  });

  test("a full last page of non-snapshot images still warns (filtered after paging)", async () => {
    const one = (fx("listImages") as { images: { type: string }[] }).images[0];
    const backups = Array.from({ length: 200 }, (_, n) => ({
      ...one,
      id: 9_000_000 + n,
      name: "nightly",
      type: "backup",
    }));
    const s = stub([
      {
        method: "GET",
        path: "/images",
        query: { private: "true", page: "1", per_page: "200" },
        reply: { images: backups, links: {}, meta: { total: 200 } },
      },
    ]);
    expect(await images.findByToken(s.ctx, T_IMG)).toBeNull();
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings[0]).toMatch(/full page/);
  });

  test("deleteOwned refuses another fleet's snapshot and sends no DELETE", async () => {
    const s = stub([
      { method: "GET", path: "/images/7555620", reply: "getImage.foreign" },
    ]);
    expect(
      await fleetCode(
        deleteOwned(adapter, "image", s.ctx, { id: "7555620", fleetId: FLEET }),
      ),
    ).toBe("FOREIGN");
    s.done();
    expect(s.seen.map((r) => r.method)).not.toContain("DELETE");
  });

  test("resolveBase gives the public image's id where it is offered", async () => {
    const s = stub([
      { method: "GET", path: "/images/ubuntu-16-04-x64", reply: "getImage" },
      { method: "GET", path: "/images/ubuntu-16-04-x64", reply: "getImage" },
    ]);
    expect(await images.resolveBase(s.ctx, "ubuntu-16-04-x64", "nyc3")).toBe(
      "6918990",
    );
    expect(
      await fleetCode(images.resolveBase(s.ctx, "ubuntu-16-04-x64", "fra1")),
    ).toBe("VALIDATION");
    s.done();
  });
});

// ---------------------------------------------------------------------------

describe("catalog", () => {
  const lastPage = (key: string) => ({
    [key]: [],
    links: {},
    meta: { total: 0 },
  });

  test("locations gate the boot script on the region's metadata feature", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/regions",
        query: { page: "1", per_page: "200" },
        reply: "listRegions",
      },
      {
        method: "GET",
        path: "/regions",
        query: { page: "2", per_page: "200" },
        reply: lastPage("regions"),
      },
    ]);
    expect(await adapter.catalog.locations(s.ctx)).toEqual([
      { code: "nyc3", city: "New York", bootScript: true },
    ]);
    s.done();
  });

  test("a region without the metadata feature takes no boot script", async () => {
    const regions = fx("listRegions") as {
      regions: { features: string[] }[];
      links: unknown;
    };
    for (const r of regions.regions) r.features = ["backups", "ipv6"];
    regions.links = {};
    const s = stub([
      {
        method: "GET",
        path: "/regions",
        query: { page: "1", per_page: "200" },
        reply: regions,
      },
    ]);
    expect((await adapter.catalog.locations(s.ctx))[0]?.bootScript).toBe(false);
  });

  test("types carry USD prices and stock per region, narrowed by the filter", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/regions",
        query: { page: "1", per_page: "200" },
        reply: "listRegions",
      },
      {
        method: "GET",
        path: "/regions",
        query: { page: "2", per_page: "200" },
        reply: lastPage("regions"),
      },
      {
        method: "GET",
        path: "/sizes",
        query: { page: "1", per_page: "200" },
        reply: "listSizes",
      },
      {
        method: "GET",
        path: "/sizes",
        query: { page: "2", per_page: "200" },
        reply: lastPage("sizes"),
      },
    ]);
    const types = await adapter.catalog.types(s.ctx, {
      types: ["s-1vcpu-*"],
      locations: ["nyc3", "ams3"],
    });
    expect(types).toEqual([
      {
        type: "s-1vcpu-1gb",
        cpus: 1,
        memoryMb: 1024,
        diskGb: 25,
        arch: "x86",
        family: "Basic",
        locations: [
          { code: "ams3", available: true, hourly: "0.00744", monthly: "5.00" },
          { code: "nyc3", available: true, hourly: "0.00744", monthly: "5.00" },
        ],
        currency: "USD",
        pricesComplete: true,
      },
    ]);
    s.done();
  });

  test("a filter matching no type gives none", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/regions",
        query: { page: "1", per_page: "200" },
        reply: { ...(fx("listRegions") as object), links: {} },
      },
      {
        method: "GET",
        path: "/sizes",
        query: { page: "1", per_page: "200" },
        reply: { ...(fx("listSizes") as object), links: {} },
      },
    ]);
    expect(await adapter.catalog.types(s.ctx, { types: ["c-*"] })).toEqual([]);
  });

  test("quotas come from the account's limits", async () => {
    const s = stub([{ method: "GET", path: "/account", reply: "getAccount" }]);
    expect(await adapter.catalog.quotas?.(s.ctx)).toEqual([
      { name: "droplets", limit: 25 },
      { name: "reservedIps", limit: 5 },
    ]);
    s.done();
  });
});

describe("listings that are cut or malformed", () => {
  const group = <T>(g: T | undefined): T => {
    if (g === undefined) throw new Error("group missing");
    return g;
  };
  // kind, path, items key, extra query, page cap, the lookup
  const lookups: [
    string,
    string,
    string,
    Record<string, string>,
    number,
    (ctx: AdapterContext) => Promise<unknown>,
  ][] = [
    [
      "servers",
      "/droplets",
      "droplets",
      { tag_name: tokenTag(T_SRV) },
      3,
      (ctx) => adapter.servers.findByToken(ctx, T_SRV),
    ],
    [
      "firewalls",
      "/firewalls",
      "firewalls",
      {},
      10,
      (ctx) => group(adapter.firewalls).findByToken(ctx, T_FW),
    ],
    [
      "SSH keys",
      "/account/keys",
      "ssh_keys",
      {},
      5,
      (ctx) => group(adapter.sshKeys).findByToken(ctx, T_KEY),
    ],
    [
      "images",
      "/images",
      "images",
      { private: "true" },
      10,
      (ctx) => group(adapter.images).findByToken(ctx, T_IMG),
    ],
  ];

  test.each(lookups)(
    "%s: a token lookup over a cut listing throws a transient incomplete_listing error",
    async (_kind, path, key, query, cap, find) => {
      const script: Expected[] = Array.from({ length: cap }, (_, n) => ({
        method: "GET",
        path,
        query: { ...query, page: String(n + 1), per_page: "200" },
        reply: {
          [key]: [],
          links: {
            pages: { next: `${BASE}${path}?page=${n + 2}&per_page=200` },
          },
        },
      }));
      const s = stub(script);
      const e = await caught(find(s.ctx));
      s.done();
      expect(isProviderCallError(e)).toBe(true);
      expect(e).toMatchObject({ status: 0, code: "incomplete_listing" });
      expect(adapter.classify(e as ProviderHttpError)).toBe("transient");
    },
  );

  test.each(lookups)(
    "%s: a 2xx listing without its items throws a transient malformed_reply error",
    async (_kind, path, _key, query, _cap, find) => {
      const s = stub([
        {
          method: "GET",
          path,
          query: { ...query, page: "1", per_page: "200" },
          reply: { links: {}, meta: { total: 0 } },
        },
      ]);
      const e = await caught(find(s.ctx));
      s.done();
      expect(isProviderCallError(e)).toBe(true);
      expect(e).toMatchObject({ status: 0, code: "malformed_reply" });
      expect(adapter.classify(e as ProviderHttpError)).toBe("transient");
    },
  );

  test("a catalog listing whose reply has no items is malformed, not empty", async () => {
    const s = stub([
      {
        method: "GET",
        path: "/regions",
        query: { page: "1", per_page: "200" },
        reply: {},
      },
    ]);
    const e = await caught(adapter.catalog.locations(s.ctx));
    s.done();
    expect(e).toMatchObject({ status: 0, code: "malformed_reply" });
  });
});
