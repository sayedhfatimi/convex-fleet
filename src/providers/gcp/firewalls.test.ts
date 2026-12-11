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
import { firewalls, rulesFor } from "./firewalls.js";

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
      rule("indenyv4", "INGRESS", 65000, ["0.0.0.0/0"], DENY),
      rule("indenyv6", "INGRESS", 65000, ["::/0"], DENY),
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
      rule("out0v4", "EGRESS", 1000, ["0.0.0.0/0"], {
        allowed: [{ IPProtocol: "tcp", ports: ["443"] }],
      }),
      rule("outdenyv4", "EGRESS", 65000, ["0.0.0.0/0"], DENY),
      rule("outdenyv6", "EGRESS", 65000, ["::/0"], DENY),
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
  test("inserts each rule and waits on each global operation", async () => {
    const want = rulesFor(SEL, DESC, {
      inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
    });
    const { ctx } = stub(
      want.flatMap((r, n) => [
        {
          method: "POST",
          path: "global/firewalls",
          body: r,
          reply: { ...doneOp({}, `op-${n}`), status: "RUNNING" },
        },
        {
          method: "POST",
          path: `global/operations/op-${n}/wait`,
          reply: doneOp({}, `op-${n}`),
        },
      ]),
    );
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
      await expect(firewalls.get(ctx, id), id).rejects.toBeInstanceOf(
        FleetError,
      );
    }
  });
});

describe("firewalls.update", () => {
  test("patches what differs, inserts what is missing, deletes what is no longer declared", async () => {
    const want = rulesFor(SEL, DESC, {
      inbound: [{ protocol: "tcp", ports: "2222", sources: ["0.0.0.0/0"] }],
      outbound: [],
    });
    const byName = (n: string) => want.find((r) => r.name === `${SEL}-${n}`);
    const { ctx } = stub([
      LIST,
      {
        method: "PATCH",
        path: `global/firewalls/${SEL}-in0v4`,
        body: byName("in0v4"),
        reply: doneOp({}),
      },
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
    ]);
    await firewalls.update(ctx, SEL, {
      inbound: [{ protocol: "tcp", ports: "2222", sources: ["0.0.0.0/0"] }],
      outbound: [],
    });
  });

  test("a declaration that already matches changes nothing", async () => {
    const { ctx } = stub([LIST]);
    await firewalls.update(ctx, SEL, {
      inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
    });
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

  test("delete removes every rule of the group; none is notFound", async () => {
    const names = ["in0v4", "indenyv4", "indenyv6", "outallv4", "outallv6"];
    const { ctx } = stub([
      LIST,
      ...names.map((n) => ({
        method: "DELETE",
        path: `global/firewalls/${SEL}-${n}`,
        reply: accepted,
      })),
      { ...LIST, reply: { kind: "compute#firewallList" } },
    ]);
    await firewalls.delete(ctx, SEL);
    await expect(firewalls.delete(ctx, SEL)).rejects.toMatchObject({
      status: 404,
    });
  });
});
