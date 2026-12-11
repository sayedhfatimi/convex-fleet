import { describe, expect, test } from "vitest";
import {
  isProviderCallError,
  type ProviderCallError,
} from "../shared/classify.js";
import { boundedPages } from "../shared/paging.js";
import {
  carrierToken,
  fleetTag,
  LABEL_FLEET,
  LABEL_TOKEN,
  tokenTag,
} from "../shared/tokens.js";
import {
  type FirewallRule,
  FleetError,
  type ResourceKind,
} from "../shared/types.js";
import {
  createFakeAdapter,
  FAKE_CAPABILITIES,
  FAKE_ERRORS,
  type FakeAdapter,
  type FakeCapabilities,
} from "./fake.js";
import type { AdapterContext, CreateServerInput } from "./types.js";

const ctx: AdapterContext = {
  credentials: { token: "t" },
  fetch: (() => {
    throw new Error("no fetch in the fake");
  }) as unknown as typeof fetch,
  now: 1_700_000_000_000,
  warn: () => {},
};
const TOKEN = "abcdefgh234567qz";

function serverInput(o: Partial<CreateServerInput> = {}): CreateServerInput {
  return {
    name: "web",
    location: "loc-a",
    serverType: "small",
    image: "base-os",
    firewallIds: [],
    sshKeys: { providerIds: [], inline: [] },
    fleetId: "dev",
    token: TOKEN,
    ...o,
  };
}

async function providerError(p: Promise<unknown>): Promise<ProviderCallError> {
  try {
    await p;
  } catch (e) {
    if (isProviderCallError(e)) return e;
    throw e;
  }
  throw new Error("did not throw");
}

async function fleetCode(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    if (e instanceof FleetError) return e.data.code;
    throw e;
  }
  return undefined;
}

function must<T>(v: T | undefined | null): T {
  if (v === undefined || v === null) throw new Error("absent");
  return v;
}

/** Creates one resource of `kind` with the given token, through the adapter. */
async function createOf(fake: FakeAdapter, kind: ResourceKind, token: string) {
  const ids = { fleetId: "dev", token };
  switch (kind) {
    case "server":
      return (await fake.servers.create(ctx, serverInput({ token })))
        .providerId;
    case "reservedIp":
      return (
        await must(fake.reservedIps).create(ctx, {
          name: "ip",
          location: "loc-a",
          ...ids,
        })
      ).providerId;
    case "firewall":
      return (
        await must(fake.firewalls).create(ctx, {
          name: "fw",
          inbound: [],
          ...ids,
        })
      ).providerId;
    case "sshKey":
      return (
        await must(fake.sshKeys).create(ctx, {
          name: "key",
          publicKey: `ssh-ed25519 AAAA${token}`,
          ...ids,
        })
      ).providerId;
    case "image": {
      const s = await fake.servers.create(
        ctx,
        serverInput({ token: "zzzzzzzzzzzzzzzz" }),
      );
      return (
        await must(fake.images).snapshot(ctx, {
          serverId: s.providerId,
          name: "img",
          location: "loc-a",
          ...ids,
        })
      ).providerId;
    }
  }
}

function findOf(fake: FakeAdapter, kind: ResourceKind, token: string) {
  switch (kind) {
    case "server":
      return fake.servers.findByToken(ctx, token);
    case "reservedIp":
      return must(fake.reservedIps).findByToken(ctx, token);
    case "firewall":
      return must(fake.firewalls).findByToken(ctx, token);
    case "sshKey":
      return must(fake.sshKeys).findByToken(ctx, token);
    case "image":
      return must(fake.images).findByToken(ctx, token);
  }
}

const KINDS: ResourceKind[] = [
  "server",
  "reservedIp",
  "firewall",
  "sshKey",
  "image",
];

describe("findByToken", () => {
  for (const carrier of ["labels", "tags", "name", "description"] as const) {
    for (const kind of KINDS) {
      test(`finds a ${kind} carried in ${carrier}`, async () => {
        const fake = createFakeAdapter({
          capabilities: { carriers: { [kind]: carrier } },
        });
        const id = await createOf(fake, kind, TOKEN);
        const found = await findOf(fake, kind, TOKEN);
        expect(found?.providerId).toBe(id);
        expect(found?.carrier).toEqual({ fleetId: "dev", token: TOKEN });
        expect(await findOf(fake, kind, "qqqqqqqqqqqqqqqq")).toBeNull();
      });
    }
  }

  test("the carrier sits where it is declared", async () => {
    const c = { fleetId: "dev", token: TOKEN };
    const labels = createFakeAdapter();
    const s1 = await labels.servers.create(ctx, serverInput());
    expect(s1.labels).toEqual({ [LABEL_FLEET]: "dev", [LABEL_TOKEN]: TOKEN });
    expect(s1.name).toBe("web");

    const tags = createFakeAdapter({
      capabilities: { carriers: { server: "tags" } },
    });
    const s2 = await tags.servers.create(ctx, serverInput());
    expect(s2.tags).toEqual([fleetTag("dev"), tokenTag(TOKEN)]);

    const name = createFakeAdapter({
      capabilities: { carriers: { server: "name" } },
    });
    const named = await name.servers.create(ctx, serverInput());
    expect(named.name).toBe(`web-${carrierToken(c.fleetId, c.token)}`);

    const desc = createFakeAdapter({
      capabilities: { carriers: { firewall: "description" } },
    });
    await must(desc.firewalls).create(ctx, {
      name: "fw",
      inbound: [],
      ...c,
    });
    expect(desc.resources("firewall")[0]?.description).toBe(
      carrierToken(c.fleetId, c.token),
    );
  });

  test("a kind whose carrier is none is never found, and has no carrier", async () => {
    const fake = createFakeAdapter({
      capabilities: { carriers: { reservedIp: "none" } },
    });
    const id = await createOf(fake, "reservedIp", TOKEN);
    expect(await findOf(fake, "reservedIp", TOKEN)).toBeNull();
    expect((await must(fake.reservedIps).get(ctx, id))?.carrier).toBeNull();
  });
});

describe("scripting", () => {
  test("loseResponse: the create happens, then a transient error; the server is findable by token", async () => {
    const fake = createFakeAdapter();
    fake.loseResponse("servers.create");
    const e = await providerError(fake.servers.create(ctx, serverInput()));
    expect(fake.classify(e)).toBe("transient");
    const found = await fake.servers.findByToken(ctx, TOKEN);
    expect(found?.carrier).toEqual({ fleetId: "dev", token: TOKEN });
    expect(fake.resources("server")).toHaveLength(1);
    // Only once.
    await fake.servers.create(ctx, serverInput({ token: "bbbbbbbbbbbbbbbb" }));
    expect(fake.resources("server")).toHaveLength(2);
  });

  test("fail: the next n calls throw the error, recorded, without effect", async () => {
    const fake = createFakeAdapter();
    fake.fail("servers.create", 2, FAKE_ERRORS.capacity);
    for (let i = 0; i < 2; i++) {
      const e = await providerError(fake.servers.create(ctx, serverInput()));
      expect([e.status, e.code]).toEqual([
        FAKE_ERRORS.capacity.status,
        FAKE_ERRORS.capacity.code,
      ]);
      expect(fake.classify(e)).toBe("capacity");
    }
    expect(fake.resources("server")).toEqual([]);
    await fake.servers.create(ctx, serverInput());
    expect(fake.resources("server")).toHaveLength(1);
    expect(fake.calls.map((c) => c.method)).toEqual([
      "servers.create",
      "servers.create",
      "servers.create",
    ]);
  });

  test("fail on delete leaves the resource; scripts are per method", async () => {
    const fake = createFakeAdapter();
    const s = await fake.servers.create(ctx, serverInput());
    fake.fail("servers.delete", 1, FAKE_ERRORS.busy);
    // Another method is untouched.
    expect(await fake.servers.get(ctx, s.providerId)).not.toBeNull();
    const e = await providerError(fake.servers.delete(ctx, s.providerId));
    expect(fake.classify(e)).toBe("busy");
    expect(fake.resources("server")).toHaveLength(1);
    await fake.servers.delete(ctx, s.providerId);
    expect(fake.resources("server")).toEqual([]);
  });

  test("a scripted error keeps its message as given (the caller scrubs)", async () => {
    const fake = createFakeAdapter();
    fake.fail("servers.create", 1, {
      status: 401,
      message: "bad token t-secret",
    });
    const e = await providerError(fake.servers.create(ctx, serverInput()));
    expect(e.message).toBe("bad token t-secret");
    expect(fake.classify(e)).toBe("credentials");
  });

  test("classify reads the fake's codes before the status", () => {
    const fake = createFakeAdapter();
    expect(fake.classify(FAKE_ERRORS.capacity)).toBe("capacity");
    expect(fake.classify(FAKE_ERRORS.quota)).toBe("quota");
    expect(fake.classify(FAKE_ERRORS.busy)).toBe("busy");
    expect(fake.classify(FAKE_ERRORS.notFound)).toBe("notFound");
    expect(fake.classify(FAKE_ERRORS.invalid)).toBe("validation");
    expect(fake.classify(FAKE_ERRORS.rateLimited)).toBe("rateLimited");
    expect(fake.classify(FAKE_ERRORS.transient)).toBe("transient");
    expect(fake.classify(FAKE_ERRORS.lost)).toBe("transient");
    expect(fake.classify(FAKE_ERRORS.credentials)).toBe("credentials");
  });

  test("a prototype key as a code does not misclassify", () => {
    const fake = createFakeAdapter();
    for (const code of ["constructor", "toString", "__proto__"]) {
      expect(fake.classify({ status: 500, code, message: "" }), code).toBe(
        "transient",
      );
    }
  });

  test("setStock: false refuses a create on capacity, null is unknown", async () => {
    const fake = createFakeAdapter();
    fake.setStock("loc-a", "small", false);
    const types = await fake.catalog.types(ctx, {});
    const small = types.find((t) => t.type === "small");
    expect(small?.locations.find((l) => l.code === "loc-a")?.available).toBe(
      false,
    );
    const e = await providerError(fake.servers.create(ctx, serverInput()));
    expect(fake.classify(e)).toBe("capacity");

    fake.setStock("loc-a", "small", null);
    const again = await fake.catalog.types(ctx, {});
    expect(
      again
        .find((t) => t.type === "small")
        ?.locations.find((l) => l.code === "loc-a")?.available,
    ).toBeNull();
    await fake.servers.create(ctx, serverInput());
  });

  test("setDeprecation marks a type, or one location of it, and null lifts it", async () => {
    const fake = createFakeAdapter();
    const at = { announced: 1, unavailableAfter: 2 };
    fake.setDeprecation("large", at);
    fake.setDeprecation("small", at, "loc-b");
    let types = await fake.catalog.types(ctx, {});
    expect(types.find((t) => t.type === "large")?.deprecation).toEqual(at);
    const small = types.find((t) => t.type === "small");
    expect(small?.deprecation).toBeUndefined();
    expect(
      small?.locations.find((l) => l.code === "loc-b")?.deprecation,
    ).toEqual(at);
    fake.setDeprecation("large", null);
    types = await fake.catalog.types(ctx, {});
    expect(types.find((t) => t.type === "large")?.deprecation).toBeUndefined();
  });

  test("withdraw stops offering a type at a location, or everywhere", async () => {
    const fake = createFakeAdapter();
    fake.withdraw("small", "loc-a");
    fake.withdraw("large");
    const types = await fake.catalog.types(ctx, {});
    expect(types.map((t) => t.type)).toEqual(["small", "arm-small"]);
    expect(
      types.find((t) => t.type === "small")?.locations.map((l) => l.code),
    ).toEqual(["loc-b", "loc-c"]);
    const e = await providerError(fake.servers.create(ctx, serverInput()));
    expect(fake.classify(e)).toBe("validation");
  });

  test("setPrice changes the catalog's price for one location", async () => {
    const fake = createFakeAdapter();
    fake.setPrice("loc-b", "small", { hourly: "0.0123", monthly: "7.89" });
    const small = (await fake.catalog.types(ctx, {})).find(
      (t) => t.type === "small",
    );
    expect(small?.locations.find((l) => l.code === "loc-b")).toMatchObject({
      hourly: "0.0123",
      monthly: "7.89",
    });
    expect(small?.locations.find((l) => l.code === "loc-a")?.hourly).not.toBe(
      "0.0123",
    );
  });

  test("setQuota: a create past the server limit is quota", async () => {
    const fake = createFakeAdapter();
    fake.setQuota("servers", 1);
    await fake.servers.create(ctx, serverInput());
    const e = await providerError(
      fake.servers.create(ctx, serverInput({ token: "bbbbbbbbbbbbbbbb" })),
    );
    expect(fake.classify(e)).toBe("quota");
    expect(await must(fake.catalog.quotas)(ctx)).toEqual([
      { name: "servers", limit: 1, used: 1 },
    ]);
  });

  test("onCall sees each call before it takes effect", async () => {
    const seen: number[] = [];
    const fake: FakeAdapter = createFakeAdapter({
      onCall: async (call) => {
        if (call.method === "servers.create") {
          seen.push(fake.resources("server").length);
        }
      },
    });
    await fake.servers.create(ctx, serverInput());
    expect(seen).toEqual([0]);
    expect(fake.calls[0]?.args[0]).toMatchObject({ name: "web", token: TOKEN });
  });

  test("two fakes share nothing", async () => {
    const a = createFakeAdapter();
    const b = createFakeAdapter();
    a.fail("servers.create", 1, FAKE_ERRORS.transient);
    await b.servers.create(ctx, serverInput());
    expect(a.resources("server")).toEqual([]);
    expect(a.calls).toEqual([]);
    expect(b.resources("server")).toHaveLength(1);
  });
});

describe("boot scripts", () => {
  test("encoded the declared way and kept on the server", async () => {
    const fake = createFakeAdapter();
    const s = await fake.servers.create(
      ctx,
      serverInput({ bootScript: "#!/bin/sh\necho hi\n" }),
    );
    const stored = fake
      .resources("server")
      .find((r) => r.providerId === s.providerId);
    expect(stored?.userData).toBe(btoa("#!/bin/sh\necho hi\n"));
  });

  test("too large is refused before any call", async () => {
    const fake = createFakeAdapter({
      capabilities: {
        bootScript: { encoding: "plain", maxBytes: 8, gate: "none" },
      },
    });
    expect(
      await fleetCode(
        fake.servers.create(ctx, serverInput({ bootScript: "123456789" })),
      ),
    ).toBe("BOOT_SCRIPT_TOO_LARGE");
    expect(fake.calls).toEqual([]);
  });

  test("a location without boot scripts refuses one, where gated", async () => {
    const fake = createFakeAdapter({
      capabilities: {
        bootScript: {
          encoding: "base64",
          maxBytes: 1000,
          gate: "locationCapability",
        },
      },
    });
    const e = await providerError(
      fake.servers.create(
        ctx,
        serverInput({ location: "loc-c", bootScript: "x" }),
      ),
    );
    expect(fake.classify(e)).toBe("validation");
  });
});

describe("locations and pinning", () => {
  test("an unknown location or a type not offered there is refused", async () => {
    const fake = createFakeAdapter();
    for (const input of [
      serverInput({ location: "nowhere" }),
      serverInput({ location: "loc-c", serverType: "large" }),
      serverInput({ serverType: "huge" }),
    ]) {
      const e = await providerError(fake.servers.create(ctx, input));
      expect(fake.classify(e)).toBe("validation");
    }
    expect(fake.resources("server")).toEqual([]);
  });

  test("a reserved IP in another location cannot be bound", async () => {
    const fake = createFakeAdapter({
      capabilities: {
        reservedIps: { attach: "atCreate", pinsLocation: true },
      },
    });
    const ip = await must(fake.reservedIps).create(ctx, {
      name: "ip",
      location: "loc-b",
      fleetId: "dev",
      token: "iiiiiiiiiiiiiiii",
    });
    const e = await providerError(
      fake.servers.create(ctx, serverInput({ reservedIp: ip })),
    );
    expect(fake.classify(e)).toBe("validation");
    const s = await fake.servers.create(
      ctx,
      serverInput({ location: "loc-b", reservedIp: ip }),
    );
    expect(
      (await must(fake.reservedIps).get(ctx, ip.providerId))?.serverId,
    ).toBe(s.providerId);
  });

  test("afterReady: attach checks the location, a server delete detaches", async () => {
    const fake = createFakeAdapter();
    const ips = must(fake.reservedIps);
    const ip = await ips.create(ctx, {
      name: "ip",
      location: "loc-a",
      fleetId: "dev",
      token: "iiiiiiiiiiiiiiii",
    });
    // atCreate binding is not declared.
    expect(
      await fleetCode(
        fake.servers.create(ctx, serverInput({ reservedIp: ip })),
      ),
    ).toBe("CAPABILITY");
    const far = await fake.servers.create(
      ctx,
      serverInput({ location: "loc-b", token: "ffffffffffffffff" }),
    );
    const e = await providerError(
      must(ips.attach)(ctx, ip.providerId, far.providerId),
    );
    expect(fake.classify(e)).toBe("validation");
    const s = await fake.servers.create(ctx, serverInput());
    await must(ips.attach)(ctx, ip.providerId, s.providerId);
    expect((await ips.get(ctx, ip.providerId))?.serverId).toBe(s.providerId);
    await fake.servers.delete(ctx, s.providerId);
    const kept = await ips.get(ctx, ip.providerId);
    expect(kept).not.toBeNull();
    expect(kept?.serverId).toBeUndefined();
  });

  test("regional images pin to their location; copy moves one", async () => {
    const fake = createFakeAdapter({
      capabilities: {
        images: { regional: true, copy: "newObject", snapshotReboots: true },
      },
    });
    const images = must(fake.images);
    const s = await fake.servers.create(ctx, serverInput());
    const img = await images.snapshot(ctx, {
      serverId: s.providerId,
      name: "snap",
      location: "loc-a",
      fleetId: "dev",
      token: "gggggggggggggggg",
    });
    expect(img.location).toBe("loc-a");
    const e = await providerError(
      fake.servers.create(
        ctx,
        serverInput({ location: "loc-b", image: img.providerId }),
      ),
    );
    expect(fake.classify(e)).toBe("validation");
    const copy = await must(images.copy)(ctx, {
      imageId: img.providerId,
      name: "snap",
      from: "loc-a",
      to: "loc-b",
      fleetId: "dev",
      token: "hhhhhhhhhhhhhhhh",
    });
    expect(copy.location).toBe("loc-b");
    await fake.servers.create(
      ctx,
      serverInput({ location: "loc-b", image: copy.providerId }),
    );
    expect(await images.resolveBase(ctx, "os", "loc-b")).not.toBe(
      await images.resolveBase(ctx, "os", "loc-a"),
    );
  });

  test("the fake declares account scope and outbound firewalls", () => {
    const { capabilities: c } = createFakeAdapter();
    expect(c.scope).toEqual({ firewall: "account", sshKey: "account" });
    expect(c.firewalls).toEqual({
      attach: "atCreate",
      outbound: true,
      denyAllOutbound: true,
    });
    expect(c.images).toMatchObject({ copy: "newObject" });
  });

  test("firewalls' denyAllOutbound, when not given, is the outbound given", () => {
    const caps = (firewalls: FakeCapabilities["firewalls"]) =>
      createFakeAdapter({ capabilities: { firewalls } }).capabilities.firewalls;
    expect(caps({ attach: "atCreate", outbound: false })).toEqual({
      attach: "atCreate",
      outbound: false,
      denyAllOutbound: false,
    });
    expect(caps({ attach: "afterCreate", outbound: true })).toEqual({
      attach: "afterCreate",
      outbound: true,
      denyAllOutbound: true,
    });
    // Given, it is kept: Hetzner's shape.
    expect(
      caps({ attach: "atCreate", outbound: true, denyAllOutbound: false }),
    ).toEqual({ attach: "atCreate", outbound: true, denyAllOutbound: false });
    expect(caps(false)).toBe(false);
  });

  test("copy sameObject adds a location to the same image, with no second row", async () => {
    const fake = createFakeAdapter({
      capabilities: {
        images: { regional: true, copy: "sameObject", snapshotReboots: false },
      },
    });
    const images = must(fake.images);
    const s = await fake.servers.create(ctx, serverInput());
    const img = await images.snapshot(ctx, {
      serverId: s.providerId,
      name: "snap",
      location: "loc-a",
      fleetId: "dev",
      token: "gggggggggggggggg",
    });
    expect(img.locations).toEqual(["loc-a"]);
    expect(await images.get(ctx, img.providerId, "loc-b")).toBeNull();
    const same = await must(images.copy)(ctx, {
      imageId: img.providerId,
      name: "snap",
      from: "loc-a",
      to: "loc-b",
      fleetId: "dev",
      token: "hhhhhhhhhhhhhhhh",
    });
    expect(same.providerId).toBe(img.providerId);
    expect(same.locations).toEqual(["loc-a", "loc-b"]);
    expect(fake.resources("image")).toHaveLength(1);
    expect(await images.get(ctx, img.providerId, "loc-b")).not.toBeNull();
    // A server in the new location can use it.
    await fake.servers.create(
      ctx,
      serverInput({ location: "loc-b", image: img.providerId }),
    );
    // A delete is whole-image.
    await images.delete(ctx, img.providerId);
    expect(fake.resources("image")).toHaveLength(0);
  });

  test("outbound rules, and [] (deny all), are CAPABILITY where firewalls.outbound is not declared", async () => {
    const fake = createFakeAdapter({
      capabilities: { firewalls: { attach: "atCreate", outbound: false } },
    });
    const fw = must(fake.firewalls);
    const input = {
      name: "fw",
      inbound: [],
      fleetId: "dev",
      token: "iiiiiiiiiiiiiiii",
    };
    const rule: FirewallRule = {
      protocol: "tcp",
      ports: "443",
      sources: ["0.0.0.0/0"],
    };
    for (const outbound of [[rule], []]) {
      const e = await fw
        .create(ctx, { ...input, outbound })
        .catch((x: unknown) => x);
      expect(e).toMatchObject({
        data: { code: "CAPABILITY", capability: "firewalls.outbound" },
      });
    }
    // Omitted: the provider's default, all outbound allowed.
    const made = await fw.create(ctx, input);
    await fw.update(ctx, made.providerId, { inbound: [] });
    for (const outbound of [[rule], []]) {
      await expect(
        fw.update(ctx, made.providerId, { inbound: [], outbound }),
      ).rejects.toMatchObject({ data: { code: "CAPABILITY" } });
    }
    expect(
      fake.calls.filter((c) => c.method === "firewalls.update"),
    ).toHaveLength(1);
  });

  test("[] (deny all) is CAPABILITY where denyAllOutbound is false, as on Hetzner; rules are not", async () => {
    const fake = createFakeAdapter({
      capabilities: {
        firewalls: {
          attach: "atCreate",
          outbound: true,
          denyAllOutbound: false,
        },
      },
    });
    const fw = must(fake.firewalls);
    const input = {
      name: "fw",
      inbound: [],
      fleetId: "dev",
      token: "jjjjjjjjjjjjjjjj",
    };
    const rule: FirewallRule = {
      protocol: "tcp",
      ports: "443",
      sources: ["0.0.0.0/0"],
    };
    const e = await fw
      .create(ctx, { ...input, outbound: [] })
      .catch((x: unknown) => x);
    expect(e).toMatchObject({
      data: { code: "CAPABILITY", capability: "firewalls.outbound" },
    });
    const made = await fw.create(ctx, { ...input, outbound: [rule] });
    await expect(
      fw.update(ctx, made.providerId, { inbound: [], outbound: [] }),
    ).rejects.toMatchObject({
      data: { code: "CAPABILITY", capability: "firewalls.outbound" },
    });
    await fw.update(ctx, made.providerId, { inbound: [], outbound: [rule] });
    expect(fake.calls.map((c) => c.method)).toEqual([
      "firewalls.create",
      "firewalls.update",
    ]);
  });

  test("where firewalls.outbound is declared, [] is kept as deny all", async () => {
    const fake = createFakeAdapter();
    const fw = must(fake.firewalls);
    const made = await fw.create(ctx, {
      name: "fw",
      inbound: [],
      outbound: [],
      fleetId: "dev",
      token: "jjjjjjjjjjjjjjjj",
    });
    expect(fake.resources("firewall")[0]?.outbound).toEqual([]);
    await fw.update(ctx, made.providerId, { inbound: [] });
    expect(fake.resources("firewall")[0]?.outbound).toBeUndefined();
  });

  test("copy false declares no copy", () => {
    const fake = createFakeAdapter({
      capabilities: {
        images: { regional: true, copy: false, snapshotReboots: false },
      },
    });
    expect(must(fake.images).copy).toBeUndefined();
  });

  test("non-regional images have no location", async () => {
    const fake = createFakeAdapter();
    const s = await fake.servers.create(ctx, serverInput());
    const img = await must(fake.images).snapshot(ctx, {
      serverId: s.providerId,
      name: "snap",
      location: "loc-a",
      fleetId: "dev",
      token: "gggggggggggggggg",
    });
    expect(img.location).toBeUndefined();
    expect(must(fake.images).copy).toBeDefined();
  });

  test("firewalls attach at create, and a server delete drops them", async () => {
    const fake = createFakeAdapter();
    const fw = await must(fake.firewalls).create(ctx, {
      name: "fw",
      inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
      fleetId: "dev",
      token: "wwwwwwwwwwwwwwww",
    });
    const s = await fake.servers.create(
      ctx,
      serverInput({ firewallIds: [fw.providerId] }),
    );
    expect(fake.resources("firewall")[0]?.serverIds).toEqual([s.providerId]);
    await fake.servers.delete(ctx, s.providerId);
    expect(fake.resources("firewall")[0]?.serverIds).toEqual([]);
  });

  test("inline keys need the inline capability", async () => {
    const objectKeys = createFakeAdapter();
    expect(
      await fleetCode(
        objectKeys.servers.create(
          ctx,
          serverInput({
            sshKeys: { providerIds: [], inline: ["ssh-ed25519 A"] },
          }),
        ),
      ),
    ).toBe("CAPABILITY");
    const inline = createFakeAdapter({ capabilities: { sshKeys: "inline" } });
    expect(inline.sshKeys).toBeUndefined();
    await inline.servers.create(
      ctx,
      serverInput({ sshKeys: { providerIds: [], inline: ["ssh-ed25519 A"] } }),
    );
    expect(inline.resources("server")[0]?.inlineKeys).toEqual([
      "ssh-ed25519 A",
    ]);
  });
});

describe("capabilities", () => {
  test("default: every kind, carried in labels, failover proven", () => {
    const fake = createFakeAdapter();
    const c = fake.capabilities;
    expect(Object.values(c.carriers)).toEqual(Array(5).fill("labels"));
    expect(c.reservedIps).toEqual({ attach: "afterReady", pinsLocation: true });
    expect(c.failover).toEqual({ capacity: true, quota: true });
    expect(c.images !== false && c.images.regional).toBe(false);
    for (const group of [
      fake.reservedIps,
      fake.firewalls,
      fake.sshKeys,
      fake.images,
      fake.servers.power,
      fake.catalog.quotas,
    ]) {
      expect(group).toBeDefined();
    }
  });

  test("each fake has its own capabilities", () => {
    const a = createFakeAdapter();
    const b = createFakeAdapter();
    const ips = a.capabilities.reservedIps;
    if (ips === false) throw new Error("declared by default");
    ips.attach = "atCreate";
    a.capabilities.bootScript.maxBytes = 1;
    a.capabilities.carriers.server = "none";
    expect(b.capabilities.reservedIps).toEqual({
      attach: "afterReady",
      pinsLocation: true,
    });
    expect(b.capabilities.bootScript.maxBytes).toBe(32_768);
    expect(b.capabilities.carriers.server).toBe("labels");
    expect(createFakeAdapter().capabilities).toEqual(FAKE_CAPABILITIES);
  });

  test("an undeclared kind has no group", () => {
    const fake = createFakeAdapter({
      capabilities: {
        reservedIps: false,
        firewalls: false,
        sshKeys: false,
        images: false,
        power: false,
        quotas: false,
      },
    });
    expect(fake.reservedIps).toBeUndefined();
    expect(fake.firewalls).toBeUndefined();
    expect(fake.sshKeys).toBeUndefined();
    expect(fake.images).toBeUndefined();
    expect(fake.servers.power).toBeUndefined();
    expect(fake.catalog.quotas).toBeUndefined();
  });

  test("setCarrier writes only the carrier, in place", async () => {
    const fake = createFakeAdapter();
    const s = fake.seed("server", {
      name: "legacy",
      carrier: null,
      labels: { team: "a" },
    });
    await must(fake.servers.setCarrier)(ctx, s.providerId, "dev", TOKEN);
    expect(fake.calls.map((c) => c.method)).toEqual(["servers.setCarrier"]);
    const after = await fake.servers.get(ctx, s.providerId);
    expect(after?.labels).toEqual({
      team: "a",
      [LABEL_FLEET]: "dev",
      [LABEL_TOKEN]: TOKEN,
    });
    expect(after?.carrier).toEqual({ fleetId: "dev", token: TOKEN });
  });

  test("setCarrier on a kind carried nowhere is CAPABILITY", async () => {
    const fake = createFakeAdapter({
      capabilities: { carriers: { server: "none" } },
    });
    const s = fake.seed("server", {});
    expect(
      await fleetCode(
        must(fake.servers.setCarrier)(ctx, s.providerId, "dev", TOKEN),
      ),
    ).toBe("CAPABILITY");
  });
});

describe("seeding and inspection", () => {
  test("a seeded resource can carry another fleet's id and any age", async () => {
    const fake = createFakeAdapter();
    const other = { fleetId: "prod", token: "pppppppppppppppp" };
    const s = fake.seed("server", { carrier: other, createdAt: 5 });
    const got = await fake.servers.get(ctx, s.providerId);
    expect(got?.carrier).toEqual(other);
    expect(got?.createdAt).toBe(5);
    // The fake deletes like a provider: the fleet check is the caller's.
    await fake.servers.delete(ctx, s.providerId);
    expect(await fake.servers.get(ctx, s.providerId)).toBeNull();
  });

  test("a missing resource: get is null, delete is notFound", async () => {
    const fake = createFakeAdapter();
    expect(await fake.servers.get(ctx, "srv-9")).toBeNull();
    const e = await providerError(fake.servers.delete(ctx, "srv-9"));
    expect(fake.classify(e)).toBe("notFound");
  });

  test("list pages through every resource, filtered by location", async () => {
    const fake = createFakeAdapter({ pageSize: 2 });
    for (let i = 0; i < 5; i++) fake.seed("server", { location: "loc-a" });
    fake.seed("server", { location: "loc-b" });
    const all = await boundedPages(
      (cursor) => fake.servers.list(ctx, { ...(cursor ? { cursor } : {}) }),
      { cap: 10, onWarn: () => {} },
    );
    expect(all.items).toHaveLength(6);
    const inA = await boundedPages(
      (cursor) =>
        fake.servers.list(ctx, {
          location: "loc-a",
          ...(cursor ? { cursor } : {}),
        }),
      { cap: 10, onWarn: () => {} },
    );
    expect(inA.items).toHaveLength(5);
  });

  test("update changes a resource's state", async () => {
    const fake = createFakeAdapter();
    const s = await fake.servers.create(ctx, serverInput());
    expect(s.state).toBe("running");
    expect(s.createdAt).toBe(ctx.now);
    fake.update("server", s.providerId, { state: "off" });
    expect((await fake.servers.get(ctx, s.providerId))?.state).toBe("off");
  });

  test("power moves the state", async () => {
    const fake = createFakeAdapter();
    const s = await fake.servers.create(ctx, serverInput());
    await must(fake.servers.power)(ctx, s.providerId, "off");
    expect((await fake.servers.get(ctx, s.providerId))?.state).toBe("off");
    await must(fake.servers.power)(ctx, s.providerId, "on");
    expect((await fake.servers.get(ctx, s.providerId))?.state).toBe("running");
  });

  test("returned objects are copies", async () => {
    const fake = createFakeAdapter();
    const s = await fake.servers.create(ctx, serverInput());
    s.state = "deleting";
    expect((await fake.servers.get(ctx, s.providerId))?.state).toBe("running");
  });

  test("catalog filters types by pattern and location", async () => {
    const fake = createFakeAdapter();
    const types = await fake.catalog.types(ctx, {
      types: ["sm*", "large"],
      locations: ["loc-b"],
    });
    expect(types.map((t) => t.type).sort()).toEqual(["large", "small"]);
    for (const t of types) {
      expect(t.locations.map((l) => l.code)).toEqual(["loc-b"]);
    }
    expect((await fake.catalog.locations(ctx)).map((l) => l.code)).toEqual([
      "loc-a",
      "loc-b",
      "loc-c",
    ]);
  });
});
