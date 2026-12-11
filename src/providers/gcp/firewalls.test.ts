/**
 * The GCP adapter's firewalls (rule groups) over `test/gcp.ts`'s stub.
 *
 * `firewallsList` is built from the documented fields of the Compute
 * Engine v1 `compute#firewall` resource and `firewalls.list` (2026-12-11),
 * not recorded: UNVERIFIED until the recording run (plan Contract 17). It
 * holds the `default` network's `default-allow-ssh` and one group of the
 * test run's (`web`, inbound 22 from anywhere, outbound omitted).
 */
import { describe, expect, test } from "vitest";
import { doneOp, fx, googleError, stub } from "../../../test/gcp.js";
import { FleetError } from "../../shared/types.js";
import { deleteOwned } from "../guard.js";
import { firewalls, rulesFor } from "./firewalls.js";
import { gcpAdapter } from "./index.js";

const FLEET = "fleeta";
const T_FW = "fwtokenabcdefgh2";
const SEL = `convex-fleet-fw-${T_FW}`;
const DESC = `web-cf-${FLEET}-${T_FW}`;
const SERVER = "us-central1-a/web-1-cf-fleeta-srvtokenabcdefgh";
const INSTANCE =
  "zones/us-central1-a/instances/web-1-cf-fleeta-srvtokenabcdefgh";
const LIST = {
  method: "GET",
  path: "global/firewalls",
  query: { maxResults: "500" },
  reply: "firewallsList",
} as const;
const accepted = { ...doneOp({}), status: "PENDING" };

const rule = (
  part: string,
  direction: "INGRESS" | "EGRESS",
  priority: number,
  ranges: string[],
  verdict: Record<string, unknown>,
) => ({
  name: `${SEL}-${part}`,
  network: "global/networks/default",
  direction,
  priority,
  targetTags: [SEL],
  ...(direction === "INGRESS"
    ? { sourceRanges: ranges }
    : { destinationRanges: ranges }),
  description: DESC,
  ...verdict,
});
const DENY = { denied: [{ IPProtocol: "all" }] };
const ALL = { allowed: [{ IPProtocol: "all" }] };

describe("rulesFor", () => {
  test("inbound rules per family, a deny-all ingress, and outbound omitted allows all", () => {
    expect(
      rulesFor(SEL, DESC, {
        inbound: [
          { protocol: "tcp", ports: "22", sources: ["0.0.0.0/0", "::/0"] },
          { protocol: "icmp", sources: ["10.0.0.0/8", "fd00::/8"] },
          { protocol: "udp", sources: ["192.0.2.0/24"] },
        ],
      }),
    ).toEqual([
      // Deny-alls first, so a group cut short fails closed.
      rule("indenyv4", "INGRESS", 65000, ["0.0.0.0/0"], DENY),
      rule("indenyv6", "INGRESS", 65000, ["::/0"], DENY),
      rule("in0v4", "INGRESS", 1000, ["0.0.0.0/0"], {
        allowed: [{ IPProtocol: "tcp", ports: ["22"] }],
      }),
      rule("in0v6", "INGRESS", 1000, ["::/0"], {
        allowed: [{ IPProtocol: "tcp", ports: ["22"] }],
      }),
      rule("in1v4", "INGRESS", 1000, ["10.0.0.0/8"], {
        allowed: [{ IPProtocol: "icmp" }],
      }),
      rule("in1v6", "INGRESS", 1000, ["fd00::/8"], {
        allowed: [{ IPProtocol: "58" }],
      }),
      // No ports: every port.
      rule("in2v4", "INGRESS", 1000, ["192.0.2.0/24"], {
        allowed: [{ IPProtocol: "udp" }],
      }),
      rule("outallv4", "EGRESS", 1000, ["0.0.0.0/0"], ALL),
      rule("outallv6", "EGRESS", 1000, ["::/0"], ALL),
    ]);
  });

  test("outbound [] is the deny-all egress only; outbound rules allow, then deny", () => {
    expect(
      rulesFor(SEL, DESC, { inbound: [], outbound: [] }).map((r) => r.name),
    ).toEqual([
      `${SEL}-indenyv4`,
      `${SEL}-indenyv6`,
      `${SEL}-outdenyv4`,
      `${SEL}-outdenyv6`,
    ]);
    const out = rulesFor(SEL, DESC, {
      inbound: [],
      outbound: [{ protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] }],
    });
    expect(out.slice(2)).toEqual([
      rule("outdenyv4", "EGRESS", 65000, ["0.0.0.0/0"], DENY),
      rule("outdenyv6", "EGRESS", 65000, ["::/0"], DENY),
      rule("out0v4", "EGRESS", 1000, ["0.0.0.0/0"], {
        allowed: [{ IPProtocol: "tcp", ports: ["443"] }],
      }),
    ]);
  });

  test("every rule name fits GCP's 63 characters", () => {
    const many = Array.from({ length: 120 }, () => ({
      protocol: "tcp" as const,
      sources: ["0.0.0.0/0", "::/0"],
    }));
    for (const r of rulesFor(SEL, DESC, { inbound: many, outbound: many })) {
      expect(r.name.length, r.name).toBeLessThanOrEqual(63);
    }
  });
});

describe("firewalls.create", () => {
  test("inserts the deny-alls, waits on them, then the allows", async () => {
    const want = rulesFor(SEL, DESC, {
      inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
    });
    const denies = want.filter((r) => r.denied);
    const allows = want.filter((r) => !r.denied);
    expect(denies.map((r) => r.name)).toEqual([
      `${SEL}-indenyv4`,
      `${SEL}-indenyv6`,
    ]);
    const batch = (rules: typeof want, from: number) => [
      ...rules.map((r, n) => ({
        method: "POST",
        path: "global/firewalls",
        body: r,
        reply: { ...doneOp({}, `op-${from + n}`), status: "RUNNING" },
      })),
      ...rules.map((_, n) => ({
        method: "POST",
        path: `global/operations/op-${from + n}/wait`,
        reply: doneOp({}, `op-${from + n}`),
      })),
    ];
    const { ctx } = stub([...batch(denies, 0), ...batch(allows, 10)]);
    expect(
      await firewalls.create(ctx, {
        name: "web",
        inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
        fleetId: FLEET,
        token: T_FW,
      }),
    ).toEqual({
      providerId: SEL,
      name: "web",
      carrier: { fleetId: FLEET, token: T_FW },
    });
  });

  test("an ambiguous failure is not rolled back: the create stays unknown", async () => {
    const want = rulesFor(SEL, DESC, { inbound: [] });
    const { ctx } = stub([
      {
        method: "POST",
        path: "global/firewalls",
        body: want[0],
        reply: doneOp({}),
      },
      {
        method: "POST",
        path: "global/firewalls",
        body: want[1],
        status: 503,
        reply: googleError(503, "backendError", "try later"),
      },
    ]);
    await expect(
      firewalls.create(ctx, {
        name: "web",
        inbound: [],
        fleetId: FLEET,
        token: T_FW,
      }),
    ).rejects.toMatchObject({ code: "backendError" });
  });

  test("a failed insert removes the rules made, then throws the failure", async () => {
    const want = rulesFor(SEL, DESC, { inbound: [] });
    const { ctx } = stub([
      {
        method: "POST",
        path: "global/firewalls",
        body: want[0],
        reply: doneOp({}),
      },
      {
        method: "POST",
        path: "global/firewalls",
        body: want[1],
        status: 403,
        reply: googleError(403, "quotaExceeded", "Quota 'FIREWALLS' exceeded."),
      },
      {
        method: "DELETE",
        path: `global/firewalls/${want[0]?.name}`,
        reply: accepted,
      },
    ]);
    await expect(
      firewalls.create(ctx, {
        name: "web",
        inbound: [],
        fleetId: FLEET,
        token: T_FW,
      }),
    ).rejects.toMatchObject({ code: "quotaExceeded" });
  });

  test("a rollback waits on every accepted insert, then removes allows before deny-alls", async () => {
    const decl = {
      inbound: [
        { protocol: "tcp" as const, ports: "22", sources: ["0.0.0.0/0"] },
      ],
    };
    const want = rulesFor(SEL, DESC, decl);
    const named = (n: string) => want.find((r) => r.name === `${SEL}-${n}`);
    const del = (n: string, status?: number) => ({
      method: "DELETE",
      path: `global/firewalls/${SEL}-${n}`,
      ...(status === undefined
        ? { reply: accepted }
        : { status, reply: googleError(status, "notFound", "gone") }),
    });
    const { ctx } = stub([
      {
        method: "POST",
        path: "global/firewalls",
        body: named("indenyv4"),
        reply: doneOp({}),
      },
      {
        method: "POST",
        path: "global/firewalls",
        body: named("indenyv6"),
        reply: doneOp({}),
      },
      // in0v4's operation fails on its own; outall's inserts are accepted.
      {
        method: "POST",
        path: "global/firewalls",
        body: named("in0v4"),
        reply: doneOp({}, "op-q", {
          httpErrorStatusCode: 403,
          error: {
            errors: [
              {
                code: "QUOTA_EXCEEDED",
                message: "Quota 'FIREWALLS' exceeded.",
              },
            ],
          },
        }),
      },
      {
        method: "POST",
        path: "global/firewalls",
        body: named("outallv4"),
        reply: { ...doneOp({}, "op-4"), status: "RUNNING" },
      },
      {
        method: "POST",
        path: "global/firewalls",
        body: named("outallv6"),
        reply: doneOp({}),
      },
      // Every accepted insert is waited on before anything is removed.
      {
        method: "POST",
        path: "global/operations/op-4/wait",
        reply: doneOp({}, "op-4"),
      },
      del("outallv6"),
      del("outallv4"),
      // The refused rule was never made: gone already.
      del("in0v4", 404),
      del("indenyv6"),
      del("indenyv4"),
    ]);
    await expect(
      firewalls.create(ctx, {
        name: "web",
        ...decl,
        fleetId: FLEET,
        token: T_FW,
      }),
    ).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
  });

  test("delete removes a group's allows before its deny-alls, whatever the listing's order", async () => {
    const list = fx("firewallsList") as { items: { name: string }[] };
    list.items.reverse();
    // Listed: outallv6, outallv4, indenyv6, indenyv4, in0v4.
    const names = ["outallv6", "outallv4", "in0v4", "indenyv6", "indenyv4"];
    const { ctx } = stub([
      { ...LIST, reply: list },
      ...names.map((n) => ({
        method: "DELETE",
        path: `global/firewalls/${SEL}-${n}`,
        reply: accepted,
      })),
    ]);
    await firewalls.delete(ctx, SEL);
  });

  test("if the clean-up fails too, the create is ambiguous", async () => {
    const want = rulesFor(SEL, DESC, { inbound: [] });
    const { ctx } = stub([
      {
        method: "POST",
        path: "global/firewalls",
        body: want[0],
        reply: doneOp({}),
      },
      {
        method: "POST",
        path: "global/firewalls",
        body: want[1],
        status: 400,
        reply: googleError(400, "invalid", "bad rule"),
      },
      {
        method: "DELETE",
        path: `global/firewalls/${want[0]?.name}`,
        status: 503,
        reply: googleError(503, "backendError", "try later"),
      },
    ]);
    await expect(
      firewalls.create(ctx, {
        name: "web",
        inbound: [],
        fleetId: FLEET,
        token: T_FW,
      }),
    ).rejects.toMatchObject({ status: 0 });
  });
});

describe("firewalls reads", () => {
  test("list groups a group's rules and lists other rules alone", async () => {
    const { ctx } = stub([LIST]);
    const { items, cursor } = await firewalls.list(ctx, {});
    expect(cursor).toBeUndefined();
    expect(items).toEqual([
      {
        providerId: SEL,
        name: "web",
        carrier: { fleetId: FLEET, token: T_FW },
        createdAt: Date.parse("2026-12-11T04:05:01.000-08:00"),
      },
      {
        providerId: "default-allow-ssh",
        name: "default-allow-ssh",
        carrier: null,
        createdAt: Date.parse("2026-12-11T04:05:00.000-08:00"),
      },
    ]);
  });

  test("a group whose rules disagree on the carrier has none", async () => {
    const list = fx("firewallsList") as { items: { description: string }[] };
    (list.items[2] as { description: string }).description =
      "web-cf-fleetb-othertokenabcdef";
    const { ctx } = stub([{ ...LIST, reply: list }]);
    expect((await firewalls.get(ctx, SEL))?.carrier).toBe(null);
  });

  test("get, findByToken; a group with no rules is null", async () => {
    const { ctx } = stub([LIST, LIST, LIST]);
    expect((await firewalls.get(ctx, SEL))?.providerId).toBe(SEL);
    expect((await firewalls.findByToken(ctx, T_FW))?.providerId).toBe(SEL);
    expect(await firewalls.get(ctx, "convex-fleet-fw-nosuchtokenabcde")).toBe(
      null,
    );
  });

  test("an id that is neither a group nor a rule name is VALIDATION", async () => {
    const { ctx } = stub([]);
    for (const id of ["a/b", "../x", "Bad"]) {
      const e = await firewalls.get(ctx, id).catch((x: unknown) => x);
      expect(e, id).toBeInstanceOf(FleetError);
      expect((e as FleetError).data.code, id).toBe("VALIDATION");
    }
  });

  test("a lone rule by its name; a missing one is null", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "global/firewalls/default-allow-ssh",
        reply: (fx("firewallsList") as { items: object[] }).items[0],
      },
      {
        method: "GET",
        path: "global/firewalls/default-allow-ssh",
        status: 404,
        reply: googleError(404, "notFound", "gone"),
      },
    ]);
    expect(await firewalls.get(ctx, "default-allow-ssh")).toMatchObject({
      providerId: "default-allow-ssh",
      carrier: null,
    });
    expect(await firewalls.get(ctx, "default-allow-ssh")).toBe(null);
  });

  test("a rule in the group's name space carrying another token is not the group's", async () => {
    const list = fx("firewallsList") as { items: { description: string }[] };
    for (const r of list.items.slice(1)) {
      r.description = "web-cf-fleeta-othertokenabcdef";
    }
    const { ctx } = stub([
      { ...LIST, reply: list },
      { ...LIST, reply: list },
    ]);
    expect((await firewalls.get(ctx, SEL))?.carrier).toBe(null);
    await expect(firewalls.delete(ctx, SEL)).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe("firewalls.update", () => {
  test("patches what differs (mutable fields only), inserts what is missing, deletes what is no longer declared", async () => {
    const want = rulesFor(SEL, DESC, {
      inbound: [{ protocol: "tcp", ports: "2222", sources: ["0.0.0.0/0"] }],
      outbound: [],
    });
    const byName = (n: string) => want.find((r) => r.name === `${SEL}-${n}`);
    const { ctx } = stub([
      LIST,
      {
        method: "POST",
        path: "global/firewalls",
        body: byName("outdenyv4"),
        reply: doneOp({}),
      },
      {
        method: "POST",
        path: "global/firewalls",
        body: byName("outdenyv6"),
        reply: doneOp({}),
      },
      {
        method: "PATCH",
        path: `global/firewalls/${SEL}-in0v4`,
        body: {
          priority: 1000,
          targetTags: [SEL],
          sourceRanges: ["0.0.0.0/0"],
          allowed: [{ IPProtocol: "tcp", ports: ["2222"] }],
          description: DESC,
          disabled: false,
        },
        reply: doneOp({}),
      },
      {
        method: "DELETE",
        path: `global/firewalls/${SEL}-outallv4`,
        reply: accepted,
      },
      {
        method: "DELETE",
        path: `global/firewalls/${SEL}-outallv6`,
        reply: accepted,
      },
    ]);
    await firewalls.update(ctx, SEL, {
      inbound: [{ protocol: "tcp", ports: "2222", sources: ["0.0.0.0/0"] }],
      outbound: [],
    });
  });

  test("a deny-all disabled by hand is turned back on", async () => {
    const list = fx("firewallsList") as { items: { disabled: boolean }[] };
    (list.items[2] as { disabled: boolean }).disabled = true;
    const { ctx } = stub([
      { ...LIST, reply: list },
      {
        method: "PATCH",
        path: `global/firewalls/${SEL}-indenyv4`,
        body: {
          priority: 65000,
          targetTags: [SEL],
          sourceRanges: ["0.0.0.0/0"],
          denied: [{ IPProtocol: "all" }],
          description: DESC,
          disabled: false,
        },
        reply: doneOp({}),
      },
    ]);
    await firewalls.update(ctx, SEL, {
      inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
    });
  });

  test("a declaration that already matches changes nothing", async () => {
    const { ctx } = stub([LIST]);
    await firewalls.update(ctx, SEL, {
      inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
    });
  });
});

describe("a declared network (ctx.account.gcp)", () => {
  const net1 = {
    account: { id: "g", provider: "gcp" as const, gcp: { network: "net1" } },
  };
  const onNet1 = <T extends { network?: string }>(r: T) => ({
    ...r,
    network: "global/networks/net1",
  });

  test("rulesFor puts every rule on the network it is given, else default", () => {
    const decl = {
      inbound: [{ protocol: "tcp" as const, sources: ["0.0.0.0/0"] }],
    };
    expect(new Set(rulesFor(SEL, DESC, decl).map((r) => r.network))).toEqual(
      new Set(["global/networks/default"]),
    );
    expect(
      new Set(rulesFor(SEL, DESC, decl, "net1").map((r) => r.network)),
    ).toEqual(new Set(["global/networks/net1"]));
  });

  test("a declared account without gcp makes the group on default", async () => {
    const decl = {
      inbound: [
        { protocol: "tcp" as const, ports: "22", sources: ["0.0.0.0/0"] },
      ],
    };
    const want = rulesFor(SEL, DESC, decl);
    expect(new Set(want.map((r) => r.network))).toEqual(
      new Set(["global/networks/default"]),
    );
    const { ctx, left } = stub(
      [...want.filter((r) => r.denied), ...want.filter((r) => !r.denied)].map(
        (r) => ({
          method: "POST",
          path: "global/firewalls",
          body: r,
          reply: doneOp({}),
        }),
      ),
      { account: { id: "g", provider: "gcp" } },
    );
    await firewalls.create(ctx, {
      ...decl,
      name: "web",
      fleetId: FLEET,
      token: T_FW,
    });
    expect(left()).toBe(0);
  });

  test("create makes the group on the account's network", async () => {
    const decl = {
      inbound: [
        { protocol: "tcp" as const, ports: "22", sources: ["0.0.0.0/0"] },
      ],
    };
    const want = rulesFor(SEL, DESC, decl).map(onNet1);
    const denies = want.filter((r) => r.denied);
    const allows = want.filter((r) => !r.denied);
    const { ctx, left } = stub(
      [...denies, ...allows].map((r) => ({
        method: "POST",
        path: "global/firewalls",
        body: r,
        reply: doneOp({}),
      })),
      net1,
    );
    await firewalls.create(ctx, {
      ...decl,
      name: "web",
      fleetId: FLEET,
      token: T_FW,
    });
    expect(left()).toBe(0);
  });

  test("update inserts a missing rule on the account's network, and never patches one only for its network", async () => {
    // The listed group is on `default`; the account now names net1. Its
    // matching rules stay where they are; a newly declared rule goes on
    // net1, so the group is split (documented: declare a new account).
    const want = rulesFor(
      SEL,
      DESC,
      {
        inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
        outbound: [],
      },
      "net1",
    );
    const byName = (n: string) => want.find((r) => r.name === `${SEL}-${n}`);
    const { ctx, left } = stub(
      [
        LIST,
        {
          method: "POST",
          path: "global/firewalls",
          body: byName("outdenyv4"),
          reply: doneOp({}),
        },
        {
          method: "POST",
          path: "global/firewalls",
          body: byName("outdenyv6"),
          reply: doneOp({}),
        },
        {
          method: "DELETE",
          path: `global/firewalls/${SEL}-outallv4`,
          reply: accepted,
        },
        {
          method: "DELETE",
          path: `global/firewalls/${SEL}-outallv6`,
          reply: accepted,
        },
      ],
      net1,
    );
    expect(byName("outdenyv4")?.network).toBe("global/networks/net1");
    await firewalls.update(ctx, SEL, {
      inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
      outbound: [],
    });
    expect(left()).toBe(0);
  });
});

describe("attach, detach and delete", () => {
  test("attach adds the selector tag with the fingerprint; detach removes it", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: INSTANCE,
        reply: { tags: { items: ["web"], fingerprint: "fp1" } },
      },
      {
        method: "POST",
        path: `${INSTANCE}/setTags`,
        body: { items: ["web", SEL], fingerprint: "fp1" },
        reply: accepted,
      },
      {
        method: "GET",
        path: INSTANCE,
        reply: { tags: { items: ["web", SEL], fingerprint: "fp2" } },
      },
      {
        method: "POST",
        path: `${INSTANCE}/setTags`,
        body: { items: ["web"], fingerprint: "fp2" },
        reply: accepted,
      },
    ]);
    await firewalls.attach(ctx, SEL, SERVER);
    await firewalls.detach(ctx, SEL, SERVER);
  });

  test("a stale fingerprint is retried once", async () => {
    const { ctx } = stub([
      { method: "GET", path: INSTANCE, reply: { tags: { fingerprint: "a" } } },
      {
        method: "POST",
        path: `${INSTANCE}/setTags`,
        body: { items: [SEL], fingerprint: "a" },
        status: 412,
        reply: googleError(412, "conditionNotMet", "fingerprint changed"),
      },
      { method: "GET", path: INSTANCE, reply: { tags: { fingerprint: "b" } } },
      {
        method: "POST",
        path: `${INSTANCE}/setTags`,
        body: { items: [SEL], fingerprint: "b" },
        reply: accepted,
      },
    ]);
    await firewalls.attach(ctx, SEL, SERVER);
  });

  test("delete removes every rule of the group, skipping one already gone; none is notFound", async () => {
    const names = ["in0v4", "outallv4", "outallv6", "indenyv4", "indenyv6"];
    const { ctx } = stub([
      LIST,
      ...names.map((n) =>
        n === "outallv4"
          ? {
              method: "DELETE",
              path: `global/firewalls/${SEL}-${n}`,
              status: 404,
              reply: googleError(404, "notFound", "gone"),
            }
          : {
              method: "DELETE",
              path: `global/firewalls/${SEL}-${n}`,
              reply: accepted,
            },
      ),
      { ...LIST, reply: { kind: "compute#firewallList" } },
    ]);
    await firewalls.delete(ctx, SEL);
    await expect(firewalls.delete(ctx, SEL)).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe("a lone rule is never deleted (plan Contract 5)", () => {
  test("delete refuses an id that isn't a group selector, before any request", async () => {
    const { ctx } = stub([]);
    const e = await firewalls
      .delete(ctx, "default-allow-ssh")
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(FleetError);
    expect((e as FleetError).data).toEqual({
      code: "FOREIGN",
      message:
        "on GCP only a fleet rule group is deleted, never a lone firewall rule",
    });
  });

  test("through deleteOwned, a lone rule with a forged carrier is refused, and no DELETE is sent", async () => {
    // Its description ends in this fleet's carrier, so the guard's read
    // finds it "ours"; the adapter itself still refuses.
    const { ctx, left } = stub([
      {
        method: "GET",
        path: "global/firewalls/hand-made",
        reply: {
          kind: "compute#firewall",
          name: "hand-made",
          network: "global/networks/default",
          direction: "INGRESS",
          priority: 1000,
          sourceRanges: ["0.0.0.0/0"],
          allowed: [{ IPProtocol: "tcp", ports: ["80"] }],
          description: DESC,
        },
      },
    ]);
    const e = await deleteOwned(gcpAdapter, "firewall", ctx, {
      id: "hand-made",
      fleetId: FLEET,
    }).catch((x: unknown) => x);
    expect((e as FleetError).data?.code).toBe("FOREIGN");
    expect(left()).toBe(0);
  });
});
