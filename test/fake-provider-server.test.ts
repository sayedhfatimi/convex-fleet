import { describe, expect, test } from "vitest";
import { hetznerAdapter } from "../src/providers/hetzner/index.js";
import type { AdapterContext } from "../src/providers/types.js";
import { fakeHetzner, labelSelector } from "./fake-provider-server.js";
import { asRequest } from "./requests.js";

/**
 * The fake the backend probes run against, driven through the real Hetzner
 * adapter: what it answers is what the adapter reads.
 */

const TOKEN = "fake-hetzner-token";
const ORIGIN = "http://fl-fake:4010";
const FLEET = "ci";
const ROW = "abcdefghijklmnop";

type Sent = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
};

function setup() {
  const sent: Sent[] = [];
  const fake = fakeHetzner({
    token: TOKEN,
    firstId: 100,
    fetch: async (url, init) => {
      sent.push({
        url,
        method: String(init.method),
        headers: { ...(init.headers as Record<string, string> | undefined) },
        ...(typeof init.body === "string" ? { body: init.body } : {}),
      });
      return new Response(null, { status: 204 });
    },
  });
  const ctx = (token = TOKEN): AdapterContext => ({
    credentials: { token },
    fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
      fake.handle(asRequest(input, init))) as typeof fetch,
    now: Date.parse("2026-12-10T00:00:00Z"),
    endpoint: `${ORIGIN}/v1`,
    warn: () => {},
  });
  const local = (method: string, path: string, body?: unknown) =>
    fake.handle(
      new Request(`${ORIGIN}${path}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  return { fake, ctx, local, sent };
}

const createInput = (bootScript?: string) => ({
  name: "web",
  fleetId: FLEET,
  token: ROW,
  location: "fsn1",
  serverType: "cx22",
  image: "ubuntu-24.04",
  sshKeys: { providerIds: [], inline: [] },
  firewallIds: [],
  ...(bootScript === undefined ? {} : { bootScript }),
});

describe("fake Hetzner", () => {
  test("a create records the carrier, and get, findByToken and delete see it", async () => {
    const { ctx, local } = setup();
    const made = await hetznerAdapter.servers.create(ctx(), createInput());
    expect(made).toMatchObject({
      name: `web-cf-${FLEET}-${ROW}`,
      location: "fsn1",
      serverType: "cx22",
      state: "running",
      carrier: { fleetId: FLEET, token: ROW },
    });
    expect(made.ipv4).toMatch(/^203\.0\.113\.\d+$/);
    expect(
      await hetznerAdapter.servers.get(ctx(), made.providerId),
    ).toMatchObject({ providerId: made.providerId });
    expect(await hetznerAdapter.servers.findByToken(ctx(), ROW)).toMatchObject({
      providerId: made.providerId,
    });
    expect(
      await hetznerAdapter.servers.findByToken(ctx(), "zzzzzzzzzzzzzzzz"),
    ).toBeNull();

    // The same name again is Hetzner's 409, which the adapter answers by token.
    const again = await hetznerAdapter.servers.create(ctx(), createInput());
    expect(again.providerId).toBe(made.providerId);

    await hetznerAdapter.servers.delete(ctx(), made.providerId);
    expect(await hetznerAdapter.servers.get(ctx(), made.providerId)).toBeNull();
    const { servers } = (await (
      await local("GET", "/_fake/servers")
    ).json()) as {
      servers: unknown[];
    };
    expect(servers).toEqual([]);
  });

  test("a wrong token gets Hetzner's 401, and every request is logged without it", async () => {
    const { ctx, local } = setup();
    await expect(
      hetznerAdapter.servers.list(ctx("wrong"), {}),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });
    await hetznerAdapter.servers.list(ctx(), {});
    const res = await local("GET", "/_fake/requests");
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      requests: [
        { method: "GET", path: "/servers", authorized: false },
        { method: "GET", path: "/servers", authorized: true },
      ],
    });
    expect(text).not.toContain("wrong");
    expect(text).not.toContain(TOKEN);
  });

  test("reset plants an orphan of this fleet and another fleet's server, both old", async () => {
    const { ctx, local } = setup();
    await hetznerAdapter.servers.create(ctx(), createInput());
    const planted = (await (
      await local("POST", "/_fake/reset", { fleetId: FLEET })
    ).json()) as { orphan: number; foreign: number };
    const page = await hetznerAdapter.servers.list(ctx(), {});
    expect(page.cursor).toBeUndefined();
    const byId = new Map(page.items.map((s) => [s.providerId, s]));
    expect(byId.size).toBe(2);
    const orphan = byId.get(String(planted.orphan));
    const foreign = byId.get(String(planted.foreign));
    expect(orphan?.carrier?.fleetId).toBe(FLEET);
    expect(foreign?.carrier?.fleetId).not.toBe(FLEET);
    expect(foreign?.carrier).not.toBeNull();
    for (const s of [orphan, foreign]) {
      expect(s?.createdAt).toBe(Date.parse("2020-01-01T00:00:00Z"));
    }
    expect((await local("POST", "/_fake/reset", {})).status).toBe(400);
  });

  test("the boot route POSTs the token from the user_data the create sent to its booted URL", async () => {
    const { ctx, local, sent } = setup();
    const url = "http://fl-convex:3211/fleet/booted";
    const token = "a".repeat(43);
    // The example's cloud-init: the JSON body is a YAML-quoted string.
    const script = `#cloud-config\nruncmd:\n  - [curl, -fsS, -X, POST, -H, "content-type: application/json", -d, ${JSON.stringify(JSON.stringify({ token }))}, ${JSON.stringify(url)}]\n`;
    const made = await hetznerAdapter.servers.create(
      ctx(),
      createInput(script),
    );
    const boot = async (via = "") =>
      (
        await local("POST", `/_fake/servers/${made.providerId}/boot${via}`)
      ).json();
    expect(await boot()).toEqual({ status: 204, token });
    expect(await boot("?via=bearer")).toEqual({ status: 204, token });
    expect(await boot("?via=query")).toEqual({ status: 204, token });
    expect(sent).toEqual([
      {
        url,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      },
      { url, method: "POST", headers: { authorization: `Bearer ${token}` } },
      { url: `${url}?t=${token}`, method: "POST", headers: {} },
    ]);

    const listed = (await (await local("GET", "/_fake/servers")).json()) as {
      servers: { hasUserData: boolean }[];
    };
    expect(listed.servers).toEqual([
      expect.objectContaining({ hasUserData: true }),
    ]);
    // The API itself never shows user_data, as Hetzner's doesn't.
    const raw = await (
      await fetchVia(ctx(), `/servers/${made.providerId}`)
    ).text();
    expect(raw).not.toContain("fleet/booted");

    const plain = await hetznerAdapter.servers.create(ctx(), {
      ...createInput(),
      name: "plain",
      token: "bbbbbbbbbbbbbbbb",
    });
    expect(
      (await local("POST", `/_fake/servers/${plain.providerId}/boot`)).status,
    ).toBe(404);
  });

  test("firewalls and keys are made and found by token; empty kinds list empty", async () => {
    const { ctx } = setup();
    const fw = await hetznerAdapter.firewalls?.create(ctx(), {
      name: "web",
      fleetId: FLEET,
      token: ROW,
      inbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
    });
    expect(fw?.carrier).toEqual({ fleetId: FLEET, token: ROW });
    await hetznerAdapter.firewalls?.update(ctx(), fw?.providerId ?? "", {
      inbound: [],
    });
    expect(
      await hetznerAdapter.firewalls?.findByToken(ctx(), ROW),
    ).toMatchObject({ providerId: fw?.providerId });
    const key = await hetznerAdapter.sshKeys?.create(ctx(), {
      name: "ops",
      fleetId: FLEET,
      token: "cccccccccccccccc",
      publicKey: "ssh-ed25519 AAAA ops@example.com",
    });
    expect(key?.carrier?.token).toBe("cccccccccccccccc");
    for (const kind of [
      hetznerAdapter.reservedIps,
      hetznerAdapter.images,
    ] as const) {
      expect(await kind?.list(ctx(), {})).toEqual({ items: [] });
    }
  });

  test("the catalog: locations, a server type with net prices, the currency, a system image", async () => {
    const { ctx } = setup();
    const locations = await hetznerAdapter.catalog.locations(ctx());
    expect(locations.map((l) => l.code)).toEqual(["fsn1", "nbg1"]);
    const types = await hetznerAdapter.catalog.types(ctx(), {
      locations: ["fsn1", "nbg1"],
    });
    expect(types).toEqual([
      expect.objectContaining({
        type: "cx22",
        cpus: 2,
        memoryMb: 4096,
        currency: "EUR",
        pricesComplete: true,
        locations: [
          expect.objectContaining({
            code: "fsn1",
            available: true,
            hourly: "0.0060000000",
            monthly: "3.7900000000",
          }),
          expect.objectContaining({ code: "nbg1", available: false }),
        ],
      }),
    ]);
    expect(
      await hetznerAdapter.images?.resolveBase?.(ctx(), "ubuntu-24.04", "fsn1"),
    ).toBe("ubuntu-24.04");
    await expect(
      hetznerAdapter.images?.resolveBase?.(ctx(), "debian-99", "fsn1"),
    ).rejects.toMatchObject({ data: { code: "NOT_FOUND" } });
  });

  test("label selectors", () => {
    const l = { a: "1", b: "2" };
    expect(labelSelector("a==1")?.(l)).toBe(true);
    expect(labelSelector("a=1,b==2")?.(l)).toBe(true);
    expect(labelSelector("a==2")?.(l)).toBe(false);
    expect(labelSelector("a!=2")?.(l)).toBe(true);
    expect(labelSelector("b")?.(l)).toBe(true);
    expect(labelSelector("!c")?.(l)).toBe(true);
    expect(labelSelector("!a")?.(l)).toBe(false);
    expect(labelSelector("a in (1,2)")).toBeNull();
  });
});

/** A raw authorised GET through the adapter context's fetch. */
function fetchVia(ctx: AdapterContext, path: string): Promise<Response> {
  return ctx.fetch(
    new Request(`${ctx.endpoint}${path}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    }),
  );
}
