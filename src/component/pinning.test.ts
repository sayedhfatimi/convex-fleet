/// <reference types="vite/client" />
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { resetScript } from "../../test/app/script.js";
import { HOUR, MINUTE, NOW, setup } from "../../test/harness.js";
import {
  FAKE_CAPABILITIES,
  FAKE_ERRORS,
  type FakeCall,
} from "../providers/fake.js";
import { registerAdapter, resetAdapters } from "../providers/registry.js";
import type { FleetAdapter } from "../providers/types.js";
import { ProviderCallError } from "../shared/classify.js";
import type { FleetOptions } from "../shared/types.js";
import type { QueryCtx } from "./_generated/server.js";
import {
  candidateFit,
  candidateSupports,
  lacking,
  pinsFor,
  unsupported,
} from "./pinning.js";
import { failedByMiss } from "./resources.js";

vi.setConfig({ testTimeout: 30_000 });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  resetScript();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetAdapters();
});

const callsOf = (fake: { calls: FakeCall[] }, method: string) =>
  fake.calls.filter((c) => c.method === method);

type Setup = ReturnType<typeof setup>;

const TWO_ACCOUNTS: FleetOptions["accounts"] = [
  { id: "main", provider: "hetzner" },
  { id: "other", provider: "hetzner" },
];

const twoAccounts = (provider: "hetzner" | "aws" | "digitalocean") =>
  TWO_ACCOUNTS.map((a) => ({ ...a, provider }));

/** A created server in `main`/`loc-a`, snapshotted; returns the image's row id. */
async function snapshotted(s: Setup): Promise<string> {
  const server = await s.created();
  const id = await s.t.run((ctx) =>
    s.fleet.snapshot(ctx, { server, name: "golden" }),
  );
  await s.settle();
  return id;
}

const imageArg = (s: Setup, i: number) =>
  (
    callsOf(s.fake, "servers.create")[i]?.args[0] as
      | { image?: string }
      | undefined
  )?.image;

describe("reserved IP pinning", () => {
  test("create with an IP pins account and location", async () => {
    const s = setup({ options: { accounts: TWO_ACCOUNTS } });
    const ipId = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.settle();
    const before = await s.rows("resources");
    await expect(
      s.create({ reservedIp: ipId, location: "loc-b" }),
    ).rejects.toMatchObject({ data: { code: "PINNED" } });
    await expect(
      s.create({ reservedIp: ipId, account: "other" }),
    ).rejects.toMatchObject({ data: { code: "PINNED" } });
    expect(await s.rows("resources")).toEqual(before);
    const id = await s.created({ reservedIp: ipId });
    expect(await s.row(id)).toMatchObject({
      status: "created",
      account: "main",
      location: "loc-a",
    });
  });

  // A GCP-shaped provider *without* `reservedIps.regionOf` (0.2.0's pin, the
  // no-hook regression): a made address's row keeps the zone it was asked
  // for, so it pins that zone exactly; an adopted one's row takes the
  // region the provider lists, which no zone candidate equals, so it pins
  // every create out. The GCP adapter has the hook since 0.3.0 (below).
  test("a GCP-shaped IP pins its zone; an adopted one, listed by region, pins every zone out", async () => {
    const s = setup({
      provider: "gcp",
      capabilities: { reservedIps: { attach: "atCreate", pinsLocation: true } },
      options: {
        regions: [
          {
            name: "us",
            candidates: [
              { account: "main", location: "loc-b", serverType: "small" },
              { account: "main", location: "loc-a", serverType: "small" },
            ],
          },
        ],
      },
    });
    const made = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await s.settle();
    const id = await s.t.run((ctx) =>
      s.fleet.createServer(ctx, {
        region: "us",
        image: { base: "debian" },
        name: "web-1",
        reservedIp: made,
      }),
    );
    await s.settle();
    expect(await s.row(id)).toMatchObject({
      status: "created",
      location: "loc-a",
    });

    // Adopted: its location is the region the listing reports, and that
    // region's own zones are pinned out too.
    const zonal = setup({
      provider: "gcp",
      capabilities: { reservedIps: { attach: "atCreate", pinsLocation: true } },
      options: {
        regions: [
          {
            name: "us",
            candidates: [
              {
                account: "main",
                location: "us-central1-a",
                serverType: "small",
              },
              {
                account: "main",
                location: "us-central1-b",
                serverType: "small",
              },
            ],
          },
        ],
      },
    });
    const listed = zonal.fake.seed("reservedIp", { location: "us-central1" });
    const runId = await zonal.t.run((ctx) =>
      zonal.fleet.adopt(ctx, {
        account: "main",
        kind: "reservedIp",
        match: { ids: [listed.providerId] },
      }),
    );
    await zonal.settle();
    const report = await zonal.t.run((ctx) =>
      zonal.fleet.adoptReport(ctx, runId),
    );
    const adopted = report?.findings.find(
      (f) => f.providerId === listed.providerId,
    )?.id;
    if (adopted === undefined) throw new Error("not adopted");
    expect(await zonal.row(adopted)).toMatchObject({ location: "us-central1" });
    const before = await zonal.rows("resources");
    await expect(
      zonal.t.run((ctx) =>
        zonal.fleet.createServer(ctx, {
          region: "us",
          image: { base: "debian" },
          name: "web-2",
          reservedIp: adopted,
        }),
      ),
    ).rejects.toMatchObject({ data: { code: "PINNED" } });
    await expect(
      zonal.create({ reservedIp: adopted, location: "us-central1-a" }),
    ).rejects.toMatchObject({ data: { code: "PINNED" } });
    expect(await zonal.rows("resources")).toEqual(before);
  });

  describe("where the provider binds an IP anywhere in its region (regionOf)", () => {
    /** A GCP-shaped account whose adapter maps a location to its region. */
    const regional = (regionOf: (l: string) => string | null) => {
      const s = setup({
        provider: "gcp",
        capabilities: {
          reservedIps: { attach: "atCreate", pinsLocation: true },
        },
      });
      const ips = s.fake.reservedIps as NonNullable<
        FleetAdapter["reservedIps"]
      >;
      registerAdapter("gcp", {
        ...s.fake,
        reservedIps: { ...ips, regionOf },
      } as FleetAdapter);
      return s;
    };
    // The fake's locations: `loc-a` and `loc-b` in `r1`, `loc-c` in `r2`.
    const byZone = (l: string) =>
      ({ "loc-a": "r1", "loc-b": "r1", "loc-c": "r2", r1: "r1" })[l] ?? null;
    const ipAt = async (s: Setup, location: string) => {
      const id = await s.t.run((ctx) =>
        s.fleet.createReservedIp(ctx, { account: "main", location }),
      );
      await s.settle();
      return id;
    };
    const fitAt = (s: Setup, reservedIp: string, location: string) =>
      s.inComponent(async (ctx) =>
        candidateFit(
          await pinsFor(ctx as unknown as Pick<QueryCtx, "db">, {
            reservedIp,
          }),
          { account: "main", location },
        ),
      );

    test("an IP pins its region, not its location", async () => {
      const s = regional(byZone);
      const ip = await ipAt(s, "loc-a");
      expect(await fitAt(s, ip, "loc-a")).toBe("ok");
      expect(await fitAt(s, ip, "loc-b")).toBe("ok");
      expect(await fitAt(s, ip, "loc-c")).toBe("pinned");
    });

    test("an IP whose row holds the region pins each of its zones", async () => {
      const s = regional(byZone);
      const ip = await ipAt(s, "loc-a");
      await s.inComponent((ctx) => ctx.db.patch(ip, { location: "r1" }));
      expect(await fitAt(s, ip, "loc-a")).toBe("ok");
      expect(await fitAt(s, ip, "loc-b")).toBe("ok");
      expect(await fitAt(s, ip, "loc-c")).toBe("pinned");
    });

    test("a location the adapter doesn't recognise pins exactly", async () => {
      const s = regional(() => null);
      const ip = await ipAt(s, "loc-a");
      expect(await fitAt(s, ip, "loc-a")).toBe("ok");
      expect(await fitAt(s, ip, "loc-b")).toBe("pinned");
    });

    test("a direct create outside the region is refused, naming the region", async () => {
      const s = regional(byZone);
      const ip = await ipAt(s, "loc-a");
      await expect(
        s.create({ reservedIp: ip, location: "loc-c" }),
      ).rejects.toMatchObject({
        data: {
          code: "PINNED",
          message: `the reserved IP ${ip} pins this create to account main in region r1; main/loc-c is not one`,
        },
      });
    });
  });

  test("an IP that is not created yet is refused", async () => {
    const s = setup();
    const ipId = await s.t.run((ctx) =>
      s.fleet.createReservedIp(ctx, { account: "main", location: "loc-a" }),
    );
    await expect(s.create({ reservedIp: ipId })).rejects.toMatchObject({
      data: { code: "VALIDATION" },
    });
  });
});

describe("image pinning", () => {
  test("image pins account only on a non-regional provider", async () => {
    const s = setup({ options: { accounts: TWO_ACCOUNTS } });
    const imageId = await snapshotted(s);
    const image = await s.row(imageId);
    expect(image).toMatchObject({
      kind: "image",
      status: "created",
      account: "main",
      source: expect.any(String),
    });
    expect(image?.location).toBeUndefined();
    await expect(
      s.create({ image: imageId, account: "other" }),
    ).rejects.toMatchObject({ data: { code: "PINNED" } });
    const id = await s.created({
      image: imageId,
      location: "loc-b",
      name: "web-2",
    });
    expect(await s.row(id)).toMatchObject({ status: "created" });
    expect(imageArg(s, 1)).toBe(image?.providerId);
  });

  test("account and location on a regional one", async () => {
    const s = setup({
      provider: "aws",
      capabilities: {
        images: { regional: true, copy: "newObject", snapshotReboots: true },
      },
      options: { accounts: twoAccounts("aws") },
    });
    const imageId = await snapshotted(s);
    const image = await s.row(imageId);
    expect(image).toMatchObject({ location: "loc-a", group: imageId });
    await expect(
      s.create({ image: imageId, location: "loc-b" }),
    ).rejects.toMatchObject({ data: { code: "PINNED" } });
    await expect(
      s.create({ image: imageId, account: "other" }),
    ).rejects.toMatchObject({ data: { code: "PINNED" } });

    // A copy is its own row, joined by `group`; the original's id now
    // reaches the copy's location, with the copy's provider id.
    const copyId = await s.t.run((ctx) =>
      s.fleet.copy(ctx, { image: imageId, location: "loc-b" }),
    );
    await s.settle();
    expect(copyId).not.toBe(imageId);
    const copy = await s.row(copyId);
    expect(copy).toMatchObject({
      kind: "image",
      status: "created",
      location: "loc-b",
      group: imageId,
      source: imageId,
    });
    expect(copy?.providerId).not.toBe(image?.providerId);
    const id = await s.created({
      image: imageId,
      location: "loc-b",
      name: "web-2",
    });
    expect(await s.row(id)).toMatchObject({ status: "created" });
    expect(imageArg(s, 1)).toBe(copy?.providerId);
  });

  test("a snapshot of a server not listed yet waits, never fails", async () => {
    const s = setup();
    const server = await s.created();
    // As AWS just after a create: the server reads as missing once.
    const realGet = s.fake.servers.get;
    let misses = 1;
    s.fake.servers.get = async (ctx, id, location) =>
      misses-- > 0 ? null : realGet(ctx, id, location);
    const imageId = await s.t.run((ctx) =>
      s.fleet.snapshot(ctx, { server, name: "golden" }),
    );
    await s.settle();
    expect(await s.row(imageId)).toMatchObject({ status: "created" });
    expect(callsOf(s.fake, "images.snapshot")).toHaveLength(1);
  });

  test("a copy to a location the synced catalog lacks is VALIDATION before any write", async () => {
    const s = setup({
      provider: "aws",
      capabilities: {
        images: { regional: true, copy: "newObject", snapshotReboots: true },
      },
    });
    const imageId = await snapshotted(s);
    await s.inComponent((ctx) =>
      ctx.db.insert("catalogLocations", {
        account: "main",
        code: "loc-a",
        bootScript: true,
        syncedAt: NOW,
      }),
    );
    const before = await s.rows("resources");
    await expect(
      s.t.run((ctx) =>
        s.fleet.copy(ctx, { image: imageId, location: "evil.example/x?" }),
      ),
    ).rejects.toMatchObject({ data: { code: "VALIDATION" } });
    expect(await s.rows("resources")).toEqual(before);
    expect(callsOf(s.fake, "images.copy")).toEqual([]);
  });

  test("a pending image is not usable where it is pending, and pinned elsewhere", async () => {
    const s = setup({
      provider: "aws",
      capabilities: {
        images: { regional: true, copy: "newObject", snapshotReboots: true },
      },
    });
    const imageId = await snapshotted(s);
    // As AWS: CopyImage answers `pending`; the AMI is available later.
    const images = s.fake.images as NonNullable<FleetAdapter["images"]>;
    const realCopy = images.copy as NonNullable<typeof images.copy>;
    images.copy = async (ctx, i) => ({
      ...(await realCopy(ctx, i)),
      state: "pending",
    });
    const copyId = await s.t.run((ctx) =>
      s.fleet.copy(ctx, { image: imageId, location: "loc-b" }),
    );
    await s.settle();
    expect(await s.row(copyId)).toMatchObject({
      status: "created",
      observed: { state: "pending" },
    });
    const fitAt = (location: string) =>
      s.inComponent(async (ctx) =>
        candidateFit(
          await pinsFor(ctx as unknown as Pick<QueryCtx, "db">, {
            image: imageId,
          }),
          { account: "main", location },
        ),
      );
    expect(await fitAt("loc-a")).toBe("ok");
    expect(await fitAt("loc-b")).toBe("unusable");
    expect(await fitAt("loc-c")).toBe("pinned");
    await expect(
      s.create({ image: imageId, location: "loc-b" }),
    ).rejects.toMatchObject({ data: { code: "PINNED" } });

    // The poll reads it available: now it pins there.
    await s.advance(2 * 60_000);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect(await s.row(copyId)).toMatchObject({
      observed: { state: "available" },
    });
    expect(await fitAt("loc-b")).toBe("ok");
    const id = await s.created({
      image: imageId,
      location: "loc-b",
      name: "web-2",
    });
    expect(await s.row(id)).toMatchObject({ status: "created" });
  });

  test("a base image reference is resolved in the create's location", async () => {
    const s = setup({
      provider: "aws",
      capabilities: {
        images: { regional: true, copy: "newObject", snapshotReboots: true },
      },
    });
    const id = await s.created({
      image: { base: "debian-12" },
      location: "loc-b",
    });
    expect(await s.row(id)).toMatchObject({ status: "created" });
    expect(callsOf(s.fake, "images.resolveBase")[0]?.args).toEqual([
      "debian-12",
      "loc-b",
    ]);
    expect(imageArg(s, 0)).toBe("base-debian-12-loc-b");
    expect(await s.row(id)).toMatchObject({ image: "base-debian-12-loc-b" });
  });
});

describe("sameObject images", () => {
  const SAME = {
    provider: "digitalocean" as const,
    capabilities: {
      images: {
        regional: true,
        copy: "sameObject" as const,
        snapshotReboots: false,
      },
    },
  };

  test("a sameObject copy writes no second row", async () => {
    const s = setup(SAME);
    const imageId = await snapshotted(s);
    const copyId = await s.t.run((ctx) =>
      s.fleet.copy(ctx, { image: imageId, location: "loc-b" }),
    );
    await s.settle();
    expect(copyId).toBe(imageId);
    const images = (await s.rows("resources")).filter(
      (r) => r.kind === "image",
    );
    expect(images).toHaveLength(1);
    expect(images[0]).toMatchObject({
      imageLocations: ["loc-a", "loc-b"],
    });
    expect(images[0]?.pendingLocations ?? []).toEqual([]);
    expect(callsOf(s.fake, "images.copy")).toHaveLength(1);
    expect(s.fake.resources("image")).toHaveLength(1);
  });

  test("pinning to a sameObject image after a transfer accepts the new region", async () => {
    const s = setup(SAME);
    const imageId = await snapshotted(s);
    const image = await s.row(imageId);
    await expect(
      s.create({ image: imageId, location: "loc-b" }),
    ).rejects.toMatchObject({ data: { code: "PINNED" } });
    await s.t.run((ctx) =>
      s.fleet.copy(ctx, { image: imageId, location: "loc-b" }),
    );
    await s.settle();
    const id = await s.created({
      image: imageId,
      location: "loc-b",
      name: "web-2",
    });
    expect(await s.row(id)).toMatchObject({ status: "created" });
    expect(imageArg(s, 1)).toBe(image?.providerId);
  });

  test("deleting a transferred sameObject image calls delete once", async () => {
    const s = setup(SAME);
    const imageId = await snapshotted(s);
    await s.t.run((ctx) =>
      s.fleet.copy(ctx, { image: imageId, location: "loc-b" }),
    );
    await s.settle();
    await s.t.run((ctx) => s.fleet.delete(ctx, imageId));
    await s.settle();
    expect(await s.row(imageId)).toMatchObject({ status: "deleted" });
    expect(callsOf(s.fake, "images.delete")).toHaveLength(1);
    expect(s.fake.resources("image")).toEqual([]);
  });

  test("a copy whose retries run out releases the pending location and records why", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = setup(SAME);
    const imageId = await snapshotted(s);
    s.fake.fail("images.copy", 50, FAKE_ERRORS.busy);
    await s.t.run((ctx) =>
      s.fleet.copy(ctx, { image: imageId, location: "loc-b" }),
    );
    await s.advance(30 * MINUTE);
    const r = await s.row(imageId);
    expect(callsOf(s.fake, "images.copy").length).toBeGreaterThan(1);
    expect(r?.pendingLocations ?? []).toEqual([]);
    expect(r?.imageLocations).toEqual(["loc-a"]);
    expect(r?.failure).toMatch(/^copy to loc-b: /);
    // A new copy to the same location is taken again.
    await s.t.run((ctx) =>
      s.fleet.copy(ctx, { image: imageId, location: "loc-b" }),
    );
    expect((await s.row(imageId))?.pendingLocations).toEqual(["loc-b"]);
  });

  test("a copy's retries running out after the region took it records no failure", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const s = setup(SAME);
    const imageId = await snapshotted(s);
    s.fake.fail("images.copy", 50, FAKE_ERRORS.busy);
    await s.t.run((ctx) =>
      s.fleet.copy(ctx, { image: imageId, location: "loc-b" }),
    );
    // A refresh found the image held there while the copy kept failing.
    await s.inComponent(async (ctx) => {
      await ctx.db.patch(imageId, { imageLocations: ["loc-a", "loc-b"] });
    });
    await s.advance(30 * MINUTE);
    const r = await s.row(imageId);
    expect(r?.imageLocations).toEqual(["loc-a", "loc-b"]);
    expect(r?.pendingLocations ?? []).toEqual([]);
    expect(r?.failure).toBeUndefined();
  });

  test("a sameObject copy sets nextCheckAt, so tick revisits it", async () => {
    const s = setup(SAME);
    const imageId = await snapshotted(s);
    expect((await s.row(imageId))?.nextCheckAt).toBeUndefined();
    await s.t.run((ctx) =>
      s.fleet.copy(ctx, { image: imageId, location: "loc-b" }),
    );
    const r = await s.row(imageId);
    expect(r?.pendingLocations).toEqual(["loc-b"]);
    expect(r?.nextCheckAt).toBeGreaterThan(Date.now());
    expect(r?.nextCheckAt).toBeLessThanOrEqual(Date.now() + 2 * MINUTE);
  });

  test("a pending transfer is accepted once the region holds the image", async () => {
    const s = setup(SAME);
    const imageId = await snapshotted(s);
    // As DigitalOcean: the transfer is pending, and `get` in the new
    // region answers only once it lands.
    const images = s.fake.images as NonNullable<FleetAdapter["images"]>;
    const realGet = images.get;
    const realCopy = images.copy as NonNullable<typeof images.copy>;
    let landed = false;
    images.copy = async (ctx, i) => ({
      ...(await realCopy(ctx, i)),
      state: "pending",
    });
    images.get = async (ctx, id, location) =>
      location === "loc-b" && !landed ? null : realGet(ctx, id, location);
    registerAdapter("digitalocean", s.fake);

    await s.t.run((ctx) =>
      s.fleet.copy(ctx, { image: imageId, location: "loc-b" }),
    );
    await s.settle();
    expect(await s.row(imageId)).toMatchObject({
      imageLocations: ["loc-a"],
      pendingLocations: ["loc-b"],
    });
    await expect(
      s.create({ image: imageId, location: "loc-b" }),
    ).rejects.toMatchObject({ data: { code: "PINNED" } });

    await s.advance(2 * 60_000);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect(await s.row(imageId)).toMatchObject({
      imageLocations: ["loc-a"],
      pendingLocations: ["loc-b"],
    });

    landed = true;
    await s.advance(2 * 60_000);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    const r = await s.row(imageId);
    expect(r).toMatchObject({ imageLocations: ["loc-a", "loc-b"] });
    expect(r?.pendingLocations ?? []).toEqual([]);
    expect(r?.nextCheckAt).toBeUndefined();
    const id = await s.created({
      image: imageId,
      location: "loc-b",
      name: "web-2",
    });
    expect(await s.row(id)).toMatchObject({ status: "created" });
  });

  test("a transfer that never lands stops being polled, recording why", async () => {
    const s = setup(SAME);
    const imageId = await snapshotted(s);
    const images = s.fake.images as NonNullable<FleetAdapter["images"]>;
    const realGet = images.get;
    const realCopy = images.copy as NonNullable<typeof images.copy>;
    images.copy = async (ctx, i) => ({
      ...(await realCopy(ctx, i)),
      state: "pending",
    });
    images.get = async (ctx, id, location) =>
      location === "loc-b" ? null : realGet(ctx, id, location);
    await s.t.run((ctx) =>
      s.fleet.copy(ctx, { image: imageId, location: "loc-b" }),
    );
    await s.settle();
    for (let i = 0; i < 65; i++) {
      await s.advance(61_000);
      await s.t.run((ctx) => s.fleet.tick(ctx));
      await s.settle();
    }
    const gets = callsOf(s.fake, "images.get").length;
    const r = await s.row(imageId);
    expect(r?.pendingLocations ?? []).toEqual([]);
    expect(r?.imageLocations).toEqual(["loc-a"]);
    expect(r?.failure).toMatch(/^copy to loc-b: /);
    expect(r?.nextCheckAt).toBeUndefined();
    await s.advance(10 * 60_000);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect(callsOf(s.fake, "images.get")).toHaveLength(gets);
  }, 180_000);

  test("copy on a provider without it throws CAPABILITY", async () => {
    const s = setup({
      capabilities: {
        images: { regional: false, copy: false, snapshotReboots: false },
      },
    });
    const imageId = await snapshotted(s);
    await expect(
      s.t.run((ctx) =>
        s.fleet.copy(ctx, { image: imageId, location: "loc-b" }),
      ),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "images.copy" },
    });
  });
});

describe("candidateSupports", () => {
  const web = {
    name: "web",
    inbound: [{ protocol: "tcp" as const, sources: ["0.0.0.0/0"] }],
  };
  const egress = {
    ...web,
    outbound: [{ protocol: "tcp" as const, sources: ["0.0.0.0/0"] }],
  };

  test("names the capability a candidate's provider lacks", () => {
    const noOutbound = {
      ...FAKE_CAPABILITIES,
      firewalls: {
        attach: "atCreate" as const,
        outbound: false,
        denyAllOutbound: false,
      },
    };
    expect(candidateSupports(noOutbound, { firewalls: [web] })).toBe(true);
    expect(candidateSupports(noOutbound, { firewalls: [egress] })).toBe(false);
    expect(unsupported(noOutbound, { firewalls: [egress] })).toBe(
      "firewalls.outbound",
    );
    // An empty outbound list denies all outbound: an outbound rule too.
    expect(
      unsupported(noOutbound, { firewalls: [{ ...web, outbound: [] }] }),
    ).toBe("firewalls.outbound");
    const bare = {
      ...FAKE_CAPABILITIES,
      firewalls: false as const,
      sshKeys: false as const,
      reservedIps: false as const,
    };
    expect(unsupported(bare, { firewalls: [web] })).toBe("firewalls");
    expect(
      unsupported(bare, { keySets: [{ name: "ops", publicKeys: ["k"] }] }),
    ).toBe("sshKeys");
    expect(unsupported(bare, { reservedIp: true })).toBe("reservedIps");
    expect(unsupported(bare, {})).toBeNull();
  });

  test("outbound [] needs denyAllOutbound; outbound rules don't", () => {
    // Hetzner's shape: outbound rules, but no deny-all.
    const noDenyAll = {
      ...FAKE_CAPABILITIES,
      firewalls: {
        attach: "atCreate" as const,
        outbound: true,
        denyAllOutbound: false,
      },
    };
    const denyAll = { ...web, outbound: [] };
    expect(unsupported(noDenyAll, { firewalls: [denyAll] })).toBe(
      "firewalls.outbound",
    );
    expect(unsupported(noDenyAll, { firewalls: [web, denyAll] })).toBe(
      "firewalls.outbound",
    );
    expect(candidateSupports(noDenyAll, { firewalls: [denyAll] })).toBe(false);
    expect(unsupported(noDenyAll, { firewalls: [egress] })).toBeNull();
    expect(unsupported(noDenyAll, { firewalls: [web] })).toBeNull();
    expect(
      unsupported(
        {
          ...noDenyAll,
          firewalls: { ...noDenyAll.firewalls, denyAllOutbound: true },
        },
        { firewalls: [denyAll] },
      ),
    ).toBeNull();
  });

  test("says which part is missing, under the same capability name", () => {
    const noDenyAll = {
      ...FAKE_CAPABILITIES,
      firewalls: {
        attach: "atCreate" as const,
        outbound: true,
        denyAllOutbound: false,
      },
    };
    const noOutbound = {
      ...noDenyAll,
      firewalls: { ...noDenyAll.firewalls, outbound: false },
    };
    const denyAll = { ...web, outbound: [] };
    // Hetzner has outbound rules; what it lacks is deny-all.
    expect(lacking(noDenyAll, { firewalls: [denyAll] })).toEqual({
      capability: "firewalls.outbound",
      reason: "can't deny all outbound",
    });
    // Vultr has no outbound rules at all.
    expect(lacking(noOutbound, { firewalls: [denyAll] })).toEqual({
      capability: "firewalls.outbound",
      reason: "lacks firewalls.outbound",
    });
    expect(lacking(noOutbound, { firewalls: [egress] })).toEqual({
      capability: "firewalls.outbound",
      reason: "lacks firewalls.outbound",
    });
    expect(
      lacking(
        { ...FAKE_CAPABILITIES, reservedIps: false as const },
        { reservedIp: true },
      ),
    ).toEqual({ capability: "reservedIps", reason: "lacks reservedIps" });
    expect(lacking(noDenyAll, { firewalls: [egress] })).toBeNull();
  });
});

describe("slow snapshots", () => {
  const DO = {
    provider: "digitalocean" as const,
    capabilities: {
      images: {
        regional: true,
        copy: "sameObject" as const,
        snapshotReboots: false,
      },
    },
  };

  /**
   * As DigitalOcean: the snapshot action is accepted, the call throws a
   * transient `snapshot_pending`, and the image is listed only once it
   * completes (`appear`).
   */
  function slowSnapshots(s: Setup) {
    const images = s.fake.images as NonNullable<FleetAdapter["images"]>;
    const real = {
      snapshot: images.snapshot,
      findByToken: images.findByToken,
      get: images.get,
      list: images.list,
    };
    const hidden = new Set<string>();
    images.snapshot = async (ctx, i) => {
      const image = await real.snapshot(ctx, i);
      hidden.add(image.providerId);
      throw new ProviderCallError({
        status: 0,
        code: "snapshot_pending",
        message: "the snapshot was accepted; it is found by token",
      });
    };
    images.findByToken = async (ctx, token, location) => {
      const found = await real.findByToken(ctx, token, location);
      return found && hidden.has(found.providerId) ? null : found;
    };
    images.get = async (ctx, id, location) =>
      hidden.has(id) ? null : real.get(ctx, id, location);
    images.list = async (ctx, f) => {
      const page = await real.list(ctx, f);
      return {
        ...page,
        items: page.items.filter((i) => !hidden.has(i.providerId)),
      };
    };
    return { appear: () => hidden.clear() };
  }

  /** The app's cron, every `every`, for `total`. */
  async function ticks(s: Setup, total: number, every: number) {
    for (let at = 0; at < total; at += every) {
      await s.advance(every);
      await s.t.run((ctx) => s.fleet.tick(ctx));
      await s.settle();
    }
  }

  test("an unknown image is looked up less often as it ages", async () => {
    const s = setup(DO);
    slowSnapshots(s);
    const imageId = await snapshotted(s);
    const born = (await s.row(imageId))?.createdAt as number;
    /** The recheck `tick` sets on the row at an age. */
    const recheckAt = async (age: number) => {
      await s.until(born + age);
      const at = Date.now();
      await s.t.run((ctx) => s.fleet.tick(ctx));
      await s.settle();
      expect(await s.row(imageId)).toMatchObject({ status: "unknown" });
      const gap = ((await s.row(imageId))?.nextCheckAt as number) - at;
      // Rounded to the second: the mutation's clock may be a tick later.
      return Math.round(gap / 1000) * 1000;
    };
    // Every minute until 15 min old, every 5 until 2 h, then every 15.
    expect(await recheckAt(5 * MINUTE)).toBe(MINUTE);
    expect(await recheckAt(30 * MINUTE)).toBe(5 * MINUTE);
    expect(await recheckAt(3 * HOUR)).toBe(15 * MINUTE);
    // The deadline still holds: failed at the first look past 24 h.
    expect(await recheckAt(23 * HOUR + 50 * MINUTE)).toBe(15 * MINUTE);
    await s.until(born + 24 * HOUR + 16 * MINUTE);
    await s.t.run((ctx) => s.fleet.tick(ctx));
    await s.settle();
    expect(await s.row(imageId)).toMatchObject({
      status: "failed",
      failedBy: "miss",
    });
  });

  test("a snapshot listed after 3 h resolves to created and is not swept", async () => {
    const s = setup(DO);
    const slow = slowSnapshots(s);
    const imageId = await snapshotted(s);
    expect(await s.row(imageId)).toMatchObject({ status: "unknown" });
    await ticks(s, 3 * HOUR, 10 * MINUTE);
    expect(await s.row(imageId)).toMatchObject({ status: "unknown" });

    // Found at the next look: every 15 min at this age.
    slow.appear();
    await ticks(s, 15 * MINUTE, 5 * MINUTE);
    expect(await s.row(imageId)).toMatchObject({ status: "created" });
    await s.t.run((ctx) => s.fleet.sweep(ctx));
    await s.settle();
    expect(callsOf(s.fake, "images.delete")).toEqual([]);
    expect(s.fake.resources("image")).toHaveLength(1);
  }, 120_000);

  test("a snapshot never listed fails after the long window; listed later, the sweep keeps it", async () => {
    const s = setup(DO);
    const slow = slowSnapshots(s);
    const imageId = await snapshotted(s);
    await ticks(s, 23 * HOUR, HOUR);
    expect(await s.row(imageId)).toMatchObject({ status: "unknown" });
    await ticks(s, 2 * HOUR, HOUR);
    const r = await s.row(imageId);
    expect(r).toMatchObject({ status: "failed", failedBy: "miss" });
    expect(r?.failure).toMatch(/^not found at the provider by its token/);
    // The guard keys on the field, not the text: rewording can't undo it.
    await s.inComponent((ctx) =>
      ctx.db.patch(imageId, { failure: "reworded: never listed" }),
    );

    // It completes after all: ours, with only a failed row, but the row
    // failed by a miss, not a refusal, so the sweep reports it.
    slow.appear();
    await s.t.run((ctx) => s.fleet.sweep(ctx));
    await s.settle();
    expect(callsOf(s.fake, "images.delete")).toEqual([]);
    expect(s.fake.resources("image")).toHaveLength(1);
    const findings = await s.rows("sweepFindings");
    expect(findings).toContainEqual(
      expect.objectContaining({
        kind: "image",
        action: "reported",
        reason: expect.stringMatching(/^late: /),
      }),
    );
  }, 120_000);
});

describe("failedByMiss", () => {
  test("keys on failedBy, and on the text only for rows written before it", () => {
    expect(
      failedByMiss({ status: "failed", failedBy: "miss", failure: "x" }),
    ).toBe(true);
    expect(
      failedByMiss({
        status: "failed",
        failedBy: "refused",
        failure: "not found at the provider by its token within 1h",
      }),
    ).toBe(false);
    expect(
      failedByMiss({
        status: "failed",
        failure: "not found at the provider by its token within 1h",
      }),
    ).toBe(true);
    expect(failedByMiss({ status: "failed", failure: "capacity: none" })).toBe(
      false,
    );
    expect(failedByMiss({ status: "unknown", failedBy: "miss" })).toBe(false);
  });
});
