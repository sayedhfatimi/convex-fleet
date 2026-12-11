/**
 * The GCP adapter's servers over `test/gcp.ts`'s stub.
 *
 * Fixtures (`test/fixtures/gcp/`) are built from the documented fields of
 * the Compute Engine v1 REST reference (read 2026-12-11), not recorded:
 * UNVERIFIED until the recording run replaces them (plan Contract 17).
 * - `instancesGet[.foreign]`: the `compute#instance` resource (`instances.get`);
 *   the name and labels carry the test run's carrier (`.foreign`: another
 *   fleet's, `TERMINATED`, no external IP).
 * - `instancesAggregatedList`: `instances.aggregatedList`'s
 *   `compute#instanceAggregatedList`, with a `NO_RESULTS_ON_PAGE` warning
 *   scope.
 * - `networksGet.auto` / `.custom`: the `compute#network` resource
 *   (`networks.get`), auto mode (one subnetwork per region, full URLs in
 *   `subnetworks[]`) and custom mode (two in us-central1), built from the
 *   documented fields; `networksGet.custom.recorded`, recorded by the 0.3.0
 *   live run (a custom-mode network with one subnetwork), confirms the
 *   shape: `subnetworks[]` holds full URLs.
 * - Operations (`doneOp`) are the `compute#operation` resource; errors
 *   (`googleError`) Google's JSON error shape.
 */
import { describe, expect, test } from "vitest";
import {
  doneOp,
  type Expected,
  fx,
  googleError,
  stub,
} from "../../../test/gcp.js";
import { FleetError } from "../../shared/types.js";
import type { CreateServerInput } from "../types.js";
import { GCP_CAPABILITIES } from "./capabilities.js";
import { classify } from "./errors.js";
import { makeServers } from "./servers.js";

const servers = makeServers(GCP_CAPABILITIES);
const FLEET = "fleeta";
const T_SRV = "srvtokenabcdefgh";
const ZONE = "us-central1-a";
const NAME = `web-1-cf-${FLEET}-${T_SRV}`;
const ID = `${ZONE}/${NAME}`;
const SELECTOR = "convex-fleet-fw-fwtokenabcdefgh2";
const IMAGE =
  "projects/debian-cloud/global/images/debian-12-bookworm-v20261201";
const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample fleet@example";

const input = (over: Partial<CreateServerInput> = {}): CreateServerInput => ({
  name: "web-1",
  location: ZONE,
  serverType: "e2-micro",
  image: IMAGE,
  firewallIds: [SELECTOR],
  sshKeys: { providerIds: [], inline: [KEY] },
  fleetId: FLEET,
  token: T_SRV,
  bootScript: "#!/bin/sh\necho booted\n",
  ...over,
});

const insertBody = (over: Record<string, unknown> = {}) => ({
  name: NAME,
  machineType: `zones/${ZONE}/machineTypes/e2-micro`,
  disks: [
    {
      boot: true,
      autoDelete: true,
      initializeParams: {
        sourceImage: IMAGE,
        diskType: `zones/${ZONE}/diskTypes/pd-balanced`,
      },
    },
  ],
  networkInterfaces: [
    {
      network: "global/networks/default",
      accessConfigs: [{ type: "ONE_TO_ONE_NAT", name: "External NAT" }],
    },
  ],
  labels: { "convex-fleet-fleet": FLEET, "convex-fleet-token": T_SRV },
  tags: { items: [SELECTOR] },
  metadata: {
    items: [
      { key: "startup-script", value: "#!/bin/sh\necho booted\n" },
      { key: "ssh-keys", value: `fleet:${KEY}` },
    ],
  },
  serviceAccounts: [],
  ...over,
});

const NETWORK: Expected = {
  method: "GET",
  path: "global/networks/default",
  reply: { kind: "compute#network", name: "default" },
};

const running = (name = "op-ins") => ({
  ...doneOp({ zone: ZONE }, name),
  status: "RUNNING",
});

describe("servers.create", () => {
  test("inserts, waits on the zone operation, then reads the instance", async () => {
    const { ctx } = stub([
      NETWORK,
      {
        method: "POST",
        path: `zones/${ZONE}/instances`,
        body: insertBody(),
        reply: running(),
      },
      {
        method: "POST",
        path: `zones/${ZONE}/operations/op-ins/wait`,
        reply: doneOp({ zone: ZONE }, "op-ins"),
      },
      {
        method: "GET",
        path: `zones/${ZONE}/instances/${NAME}`,
        reply: "instancesGet",
      },
    ]);
    expect(await servers.create(ctx, input())).toEqual({
      providerId: ID,
      name: NAME,
      location: ZONE,
      serverType: "e2-micro",
      state: "running",
      ipv4: "203.0.113.10",
      carrier: { fleetId: FLEET, token: T_SRV },
      labels: { "convex-fleet-fleet": FLEET, "convex-fleet-token": T_SRV },
      createdAt: Date.parse("2026-12-11T04:00:01.123-08:00"),
    });
  });

  test("a reserved IP is bound in the insert; an own image is a global path; no script, keys or firewalls send nothing", async () => {
    const { ctx } = stub([
      NETWORK,
      {
        method: "POST",
        path: `zones/${ZONE}/instances`,
        body: insertBody({
          disks: [
            {
              boot: true,
              autoDelete: true,
              initializeParams: {
                sourceImage: "global/images/base-cf-fleeta-imgtokenabcdefgh",
                diskType: `zones/${ZONE}/diskTypes/pd-balanced`,
              },
            },
          ],
          networkInterfaces: [
            {
              network: "global/networks/default",
              accessConfigs: [
                {
                  type: "ONE_TO_ONE_NAT",
                  name: "External NAT",
                  natIP: "198.51.100.7",
                },
              ],
            },
          ],
          tags: undefined,
          metadata: undefined,
        }),
        reply: doneOp({ zone: ZONE }),
      },
      {
        method: "GET",
        path: `zones/${ZONE}/instances/${NAME}`,
        reply: "instancesGet",
      },
    ]);
    await servers.create(
      ctx,
      input({
        image: "base-cf-fleeta-imgtokenabcdefgh",
        bootScript: undefined,
        firewallIds: [],
        sshKeys: { providerIds: [], inline: [] },
        reservedIp: {
          providerId: "us-central1/ip-cf-fleeta-iptokenabcdefgh",
          ip: "198.51.100.7",
          location: ZONE,
          carrier: null,
        },
      }),
    );
  });

  test("a Hyperdisk-only series gets hyperdisk-balanced", async () => {
    const { ctx } = stub([
      NETWORK,
      {
        method: "POST",
        path: `zones/${ZONE}/instances`,
        body: insertBody({
          machineType: `zones/${ZONE}/machineTypes/c4-standard-2`,
          disks: [
            {
              boot: true,
              autoDelete: true,
              initializeParams: {
                sourceImage: IMAGE,
                diskType: `zones/${ZONE}/diskTypes/hyperdisk-balanced`,
              },
            },
          ],
        }),
        reply: doneOp({ zone: ZONE }),
      },
      {
        method: "GET",
        path: `zones/${ZONE}/instances/${NAME}`,
        reply: "instancesGet",
      },
    ]);
    await servers.create(ctx, input({ serverType: "c4-standard-2" }));
  });

  test("a capacity refusal in the operation throws its code", async () => {
    const { ctx } = stub([
      NETWORK,
      {
        method: "POST",
        path: `zones/${ZONE}/instances`,
        body: insertBody(),
        reply: doneOp({ zone: ZONE }, "op-x", {
          httpErrorStatusCode: 503,
          error: {
            errors: [
              {
                code: "ZONE_RESOURCE_POOL_EXHAUSTED",
                message:
                  "The zone 'projects/proj-1/zones/us-central1-a' does not have enough resources available to fulfill the request.",
              },
            ],
          },
        }),
      },
    ]);
    await expect(servers.create(ctx, input())).rejects.toMatchObject({
      status: 503,
      code: "ZONE_RESOURCE_POOL_EXHAUSTED",
    });
  });

  test("the boot script is scrubbed from an insert error and an operation error", async () => {
    const script = "#!/bin/sh\necho SECRET-BOOT-MARKER\n";
    const body = insertBody({
      metadata: {
        items: [
          { key: "startup-script", value: script },
          { key: "ssh-keys", value: `fleet:${KEY}` },
        ],
      },
    });
    const { ctx } = stub([
      NETWORK,
      {
        method: "POST",
        path: `zones/${ZONE}/instances`,
        body,
        status: 400,
        reply: googleError(400, "invalid", `bad metadata ${script}`),
      },
      NETWORK,
      {
        method: "POST",
        path: `zones/${ZONE}/instances`,
        body,
        reply: doneOp({ zone: ZONE }, "op-s", {
          error: { errors: [{ code: "invalid", message: `bad ${script}` }] },
        }),
      },
    ]);
    for (let n = 0; n < 2; n++) {
      const e = (await servers
        .create(ctx, input({ bootScript: script }))
        .catch((x: unknown) => x)) as Error;
      expect(e.message).toContain("bad");
      expect(e.message).not.toContain("SECRET-BOOT-MARKER");
    }
  });

  test("findByToken falls back to a client-side match if the filter is refused", async () => {
    const q = { maxResults: "500", returnPartialSuccess: "true" };
    const { ctx } = stub([
      {
        method: "GET",
        path: "aggregated/instances",
        query: { ...q, filter: `labels.convex-fleet-token = "${T_SRV}"` },
        status: 400,
        reply: googleError(400, "invalid", "Invalid value for field 'filter'"),
      },
      {
        method: "GET",
        path: "aggregated/instances",
        query: q,
        reply: "instancesAggregatedList",
      },
    ]);
    expect((await servers.findByToken(ctx, T_SRV))?.providerId).toBe(ID);
  });

  test("once the insert is done, a failed read is ambiguous, never a refusal", async () => {
    const { ctx } = stub([
      NETWORK,
      {
        method: "POST",
        path: `zones/${ZONE}/instances`,
        body: insertBody(),
        reply: doneOp({ zone: ZONE }),
      },
      {
        method: "GET",
        path: `zones/${ZONE}/instances/${NAME}`,
        status: 403,
        reply: googleError(403, "rateLimitExceeded", "slow down"),
      },
    ]);
    const e = await servers.create(ctx, input()).catch((x: unknown) => x);
    expect(e).toMatchObject({ status: 0 });
    expect(classify(e as never)).toBe("transient");
  });

  test("an accepted insert whose operation reply can't be waited on is ambiguous", async () => {
    const { ctx } = stub([
      NETWORK,
      {
        method: "POST",
        path: `zones/${ZONE}/instances`,
        body: insertBody(),
        reply: { ...doneOp({ zone: ZONE }, "bad/name"), status: "RUNNING" },
      },
    ]);
    const e = await servers.create(ctx, input()).catch((x: unknown) => x);
    expect(e).toMatchObject({ status: 0 });
  });

  test("a read before the insert that gets no answer made nothing: requeued, never ambiguous", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "global/networks/default",
        status: 503,
        reply: googleError(503, "backendError", "try later"),
      },
    ]);
    const e = await servers.create(ctx, input()).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: "preflight_failed" });
    expect(classify(e as never)).toBe("rateLimited");
  });

  test("findByToken scans unfiltered when the filter finds nothing", async () => {
    const q = { maxResults: "500", returnPartialSuccess: "true" };
    const { ctx } = stub([
      {
        method: "GET",
        path: "aggregated/instances",
        query: { ...q, filter: `labels.convex-fleet-token = "${T_SRV}"` },
        reply: { kind: "compute#instanceAggregatedList", items: {} },
      },
      {
        method: "GET",
        path: "aggregated/instances",
        query: q,
        reply: "instancesAggregatedList",
      },
    ]);
    expect((await servers.findByToken(ctx, T_SRV))?.providerId).toBe(ID);
  });

  test("a project with no default network is VALIDATION, naming it", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "global/networks/default",
        status: 404,
        reply: googleError(404, "notFound", "not found"),
      },
    ]);
    await expect(servers.create(ctx, input())).rejects.toThrow(
      /this GCP project has no `default` network/,
    );
  });

  describe("a declared network (ctx.account.gcp)", () => {
    const account = (gcp: {
      network: string;
      subnetworks?: Record<string, string>;
    }) => ({
      account: { id: "g", provider: "gcp" as const, gcp },
    });
    const network = (reply: Expected["reply"], status?: number): Expected => ({
      method: "GET",
      path: "global/networks/net1",
      reply,
      ...(status === undefined ? {} : { status }),
    });
    const insert = (subnetwork: string): Expected => ({
      method: "POST",
      path: `zones/${ZONE}/instances`,
      body: insertBody({
        networkInterfaces: [
          {
            network: "global/networks/net1",
            subnetwork,
            accessConfigs: [{ type: "ONE_TO_ONE_NAT", name: "External NAT" }],
          },
        ],
      }),
      reply: doneOp({ zone: ZONE }),
    });
    const read: Expected = {
      method: "GET",
      path: `zones/${ZONE}/instances/${NAME}`,
      reply: "instancesGet",
    };
    const refused = async (
      over: ReturnType<typeof account>,
      reply: Expected["reply"],
      status?: number,
    ) => {
      const { ctx, left } = stub([network(reply, status)], over);
      const e = await servers.create(ctx, input()).catch((x: unknown) => x);
      expect(left()).toBe(0);
      return e as FleetError;
    };

    test("a declared account without gcp is 0.2.0's insert, byte for byte", async () => {
      // Every declared account reaches the adapter with `ctx.account` set.
      const { ctx, left } = stub(
        [
          NETWORK,
          {
            method: "POST",
            path: `zones/${ZONE}/instances`,
            body: insertBody(),
            reply: doneOp({ zone: ZONE }),
          },
          read,
        ],
        { account: { id: "g", provider: "gcp" } },
      );
      await servers.create(ctx, input());
      expect(left()).toBe(0);
    });

    test("the recorded networks.get reply: its one subnetwork in the region is picked", async () => {
      const { ctx, left } = stub(
        [
          {
            method: "GET",
            path: "global/networks/cflt-net",
            reply: "networksGet.custom.recorded",
          },
          {
            ...insert("regions/us-central1/subnetworks/cflt-sub"),
            body: insertBody({
              networkInterfaces: [
                {
                  network: "global/networks/cflt-net",
                  subnetwork: "regions/us-central1/subnetworks/cflt-sub",
                  accessConfigs: [
                    { type: "ONE_TO_ONE_NAT", name: "External NAT" },
                  ],
                },
              ],
            }),
          },
          read,
        ],
        account({ network: "cflt-net" }),
      );
      await servers.create(ctx, input());
      expect(left()).toBe(0);
    });

    test("a declared subnetwork that isn't a GCP name is VALIDATION, no insert", async () => {
      const e = await refused(
        account({
          network: "net1",
          subnetworks: { "us-central1": "Bad_Name" },
        }),
        "networksGet.custom",
      );
      expect(e.data?.code).toBe("VALIDATION");
    });

    test("an auto-mode network's one subnetwork in the zone's region", async () => {
      const { ctx, left } = stub(
        [
          network("networksGet.auto"),
          insert("regions/us-central1/subnetworks/net1"),
          read,
        ],
        account({ network: "net1" }),
      );
      await servers.create(ctx, input());
      expect(left()).toBe(0);
    });

    test("a declared subnetwork for the region wins, whatever the network lists", async () => {
      const { ctx, left } = stub(
        [
          network("networksGet.custom"),
          insert("regions/us-central1/subnetworks/sub1"),
          read,
        ],
        account({ network: "net1", subnetworks: { "us-central1": "sub1" } }),
      );
      await servers.create(ctx, input());
      expect(left()).toBe(0);
    });

    test("several subnetworks in the region and none declared: VALIDATION, no insert", async () => {
      const e = await refused(
        account({ network: "net1" }),
        "networksGet.custom",
      );
      expect(e.data).toEqual({
        code: "VALIDATION",
        message:
          'GCP network "net1" has 2 subnetworks in us-central1; name one in gcp.subnetworks',
      });
    });

    test("no subnetwork in the region (or a legacy network): VALIDATION, no insert", async () => {
      const e = await refused(account({ network: "net1" }), {
        kind: "compute#network",
        name: "net1",
      });
      expect(e.data).toEqual({
        code: "VALIDATION",
        message:
          'GCP network "net1" has no subnetwork in us-central1 (a legacy network has none); name one in gcp.subnetworks',
      });
    });

    test("a missing network is VALIDATION naming it", async () => {
      const e = await refused(
        account({ network: "net1" }),
        googleError(404, "notFound", "not found"),
        404,
      );
      expect(e.data).toEqual({
        code: "VALIDATION",
        message: 'this GCP project has no network "net1" (gcp.network)',
      });
    });
  });

  test("refused before any request", async () => {
    const { ctx } = stub([]);
    const code = async (p: Promise<unknown>) =>
      ((await p.catch((e: unknown) => e)) as FleetError).data?.code;
    // GCP names start with a letter.
    expect(await code(servers.create(ctx, input({ name: "1web" })))).toBe(
      "VALIDATION",
    );
    expect(await code(servers.create(ctx, input({ location: "loc" })))).toBe(
      "VALIDATION",
    );
    expect(
      await code(
        servers.create(
          ctx,
          input({
            bootScript: "x".repeat(GCP_CAPABILITIES.bootScript.maxBytes + 1),
          }),
        ),
      ),
    ).toBe("BOOT_SCRIPT_TOO_LARGE");
    expect(
      await code(
        servers.create(
          ctx,
          input({ sshKeys: { providerIds: ["k1"], inline: [] } }),
        ),
      ),
    ).toBe("CAPABILITY");
    expect(
      await code(
        servers.create(
          ctx,
          input({ sshKeys: { providerIds: [], inline: ["a\nb"] } }),
        ),
      ),
    ).toBe("VALIDATION");
    expect(
      await code(servers.create(ctx, input({ firewallIds: ["Not/A-Tag"] }))),
    ).toBe("VALIDATION");
    expect(
      await code(servers.create(ctx, input({ image: "projects/x/../y" }))),
    ).toBe("VALIDATION");
  });

  test("a reserved IP of another region is refused before any request", async () => {
    const { ctx } = stub([]);
    await expect(
      servers.create(
        ctx,
        input({
          reservedIp: {
            providerId: "europe-west4/ip-cf-fleeta-iptokenabcdefgh",
            ip: "198.51.100.7",
            location: "europe-west4",
            carrier: null,
          },
        }),
      ),
    ).rejects.toMatchObject({
      data: {
        code: "VALIDATION",
        message:
          "a reserved IP in europe-west4 can't be bound to a server in us-central1-a",
      },
    });
  });
});

describe("servers reads", () => {
  test("get by <zone>/<name>; a 404 is null", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: `zones/${ZONE}/instances/${NAME}`,
        reply: "instancesGet.foreign",
      },
      {
        method: "GET",
        path: `zones/${ZONE}/instances/${NAME}`,
        status: 404,
        reply: googleError(404, "notFound", "gone"),
      },
    ]);
    expect(await servers.get(ctx, ID)).toMatchObject({
      providerId: `europe-west4-a/web-9-cf-fleetb-othertokenabcdef`,
      state: "off",
      carrier: { fleetId: "fleetb", token: "othertokenabcdef" },
    });
    expect(await servers.get(ctx, ID)).toBe(null);
  });

  test("an id that isn't <zone>/<name> is VALIDATION", async () => {
    const { ctx } = stub([]);
    for (const id of [
      "a/b",
      NAME,
      `${ZONE}/a/b`,
      `${ZONE}/..`,
      `${ZONE}/x?y`,
    ]) {
      await expect(servers.get(ctx, id), id).rejects.toBeInstanceOf(FleetError);
    }
  });

  test("list without a location is the aggregated list", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "aggregated/instances",
        query: { maxResults: "500", returnPartialSuccess: "true" },
        reply: "instancesAggregatedList",
      },
    ]);
    const page = await servers.list(ctx, {});
    expect(page.items.map((s) => s.providerId)).toEqual([
      ID,
      "europe-west4-a/web-9-cf-fleetb-othertokenabcdef",
    ]);
    expect(page.cursor).toBeUndefined();
  });

  test("list with a zone is the zonal list", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: `zones/${ZONE}/instances`,
        query: { maxResults: "500", pageToken: "c1" },
        reply: { items: [fx("instancesGet")], nextPageToken: "c2" },
      },
    ]);
    const page = await servers.list(ctx, { location: ZONE, cursor: "c1" });
    expect(page.items).toHaveLength(1);
    expect(page.cursor).toBe("c2");
  });

  test("findByToken filters on the token label and matches exactly", async () => {
    const filter = `labels.convex-fleet-token = "${T_SRV}"`;
    const { ctx } = stub([
      {
        method: "GET",
        path: "aggregated/instances",
        query: { maxResults: "500", returnPartialSuccess: "true", filter },
        reply: "instancesAggregatedList",
      },
      {
        method: "GET",
        path: "aggregated/instances",
        query: { maxResults: "500", returnPartialSuccess: "true", filter },
        reply: { kind: "compute#instanceAggregatedList", items: {} },
      },
      {
        method: "GET",
        path: "aggregated/instances",
        query: { maxResults: "500", returnPartialSuccess: "true" },
        reply: { kind: "compute#instanceAggregatedList", items: {} },
      },
    ]);
    expect((await servers.findByToken(ctx, T_SRV))?.providerId).toBe(ID);
    expect(await servers.findByToken(ctx, T_SRV)).toBe(null);
  });

  test("state mapping", async () => {
    const states: [string, string][] = [
      ["PROVISIONING", "pending"],
      ["STAGING", "pending"],
      ["RUNNING", "running"],
      ["TERMINATED", "off"],
      ["STOPPING", "other"],
      ["SUSPENDING", "other"],
      ["SUSPENDED", "other"],
      ["REPAIRING", "other"],
    ];
    const { ctx } = stub(
      states.map(([status]) => ({
        method: "GET",
        path: `zones/${ZONE}/instances/${NAME}`,
        reply: { ...(fx("instancesGet") as object), status },
      })),
    );
    for (const [status, state] of states) {
      expect((await servers.get(ctx, ID))?.state, status).toBe(state);
    }
  });
});

describe("servers actions", () => {
  test("delete waits on its operation; power returns once accepted", async () => {
    const accepted = { ...doneOp({ zone: ZONE }), status: "PENDING" };
    const { ctx } = stub([
      {
        method: "DELETE",
        path: `zones/${ZONE}/instances/${NAME}`,
        reply: { ...accepted, name: "op-del" },
      },
      {
        method: "POST",
        path: `zones/${ZONE}/operations/op-del/wait`,
        reply: doneOp({ zone: ZONE }, "op-del"),
      },
      {
        method: "POST",
        path: `zones/${ZONE}/instances/${NAME}/start`,
        reply: accepted,
      },
      {
        method: "POST",
        path: `zones/${ZONE}/instances/${NAME}/stop`,
        reply: accepted,
      },
      {
        method: "POST",
        path: `zones/${ZONE}/instances/${NAME}/reset`,
        reply: accepted,
      },
    ]);
    await servers.delete(ctx, ID);
    const power = servers.power;
    if (!power) throw new Error("no power");
    await power(ctx, ID, "on");
    await power(ctx, ID, "off");
    await power(ctx, ID, "reboot");
  });

  test("setCarrier sets the two labels with the fingerprint, keeping others", async () => {
    const got = {
      ...(fx("instancesGet.foreign") as object),
      labels: { env: "prod" },
      labelFingerprint: "fp1",
    };
    const { ctx } = stub([
      { method: "GET", path: `zones/${ZONE}/instances/${NAME}`, reply: got },
      {
        method: "POST",
        path: `zones/${ZONE}/instances/${NAME}/setLabels`,
        body: {
          labels: {
            env: "prod",
            "convex-fleet-fleet": FLEET,
            "convex-fleet-token": T_SRV,
          },
          labelFingerprint: "fp1",
        },
        reply: doneOp({ zone: ZONE }),
      },
    ]);
    const setCarrier = servers.setCarrier;
    if (!setCarrier) throw new Error("no setCarrier");
    await setCarrier(ctx, ID, FLEET, T_SRV);
  });
});
