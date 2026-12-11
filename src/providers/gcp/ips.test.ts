/**
 * The GCP adapter's reserved IPs (static external addresses) over
 * `test/gcp.ts`'s stub.
 *
 * Fixtures are built from the documented fields of the Compute Engine v1
 * `compute#address` resource (2026-12-11), not recorded: UNVERIFIED until
 * the recording run (plan Contract 17).
 * - `addressesGet[.foreign]`: `addresses.get`; the name carries the test run's
 *   carrier and `users` the instance using it (`.foreign`: no carrier,
 *   `RESERVED`, in europe-west4).
 * - `addressesAggregatedList`: `addresses.aggregatedList`, with a warning scope.
 */
import { describe, expect, test } from "vitest";
import { doneOp, fx, googleError, stub } from "../../../test/gcp.js";
import { FleetError } from "../../shared/types.js";
import { reservedIps } from "./ips.js";

const FLEET = "fleeta";
const T_IP = "iptokenabcdefgh1";
const NAME = `ip-1-cf-${FLEET}-${T_IP}`;
const FIXTURE_NAME = NAME;

describe("reservedIps", () => {
  test("create inserts an external address in the zone's region and waits", async () => {
    const running = {
      ...doneOp({ region: "us-central1" }, "op-a"),
      status: "RUNNING",
    };
    const { ctx } = stub([
      {
        method: "POST",
        path: "regions/us-central1/addresses",
        body: { name: NAME, addressType: "EXTERNAL" },
        reply: running,
      },
      {
        method: "POST",
        path: "regions/us-central1/operations/op-a/wait",
        reply: doneOp({ region: "us-central1" }, "op-a"),
      },
      {
        method: "GET",
        path: `regions/us-central1/addresses/${NAME}`,
        reply: {
          ...(fx("addressesGet") as object),
          name: NAME,
          users: undefined,
        },
      },
    ]);
    expect(
      await reservedIps.create(ctx, {
        name: "ip-1",
        location: "us-central1-a",
        fleetId: FLEET,
        token: T_IP,
      }),
    ).toEqual({
      providerId: `us-central1/${NAME}`,
      ip: "198.51.100.7",
      // The made address keeps the zone it was asked for.
      location: "us-central1-a",
      carrier: { fleetId: FLEET, token: T_IP },
      labels: {},
      createdAt: Date.parse("2026-12-11T04:10:00.000-08:00"),
    });
  });

  test("an address operation that fails throws its code; a bad location or name is refused first", async () => {
    const { ctx } = stub([
      {
        method: "POST",
        path: "regions/us-central1/addresses",
        body: { name: NAME, addressType: "EXTERNAL" },
        reply: doneOp({ region: "us-central1" }, "op-q", {
          httpErrorStatusCode: 403,
          error: {
            errors: [
              {
                code: "QUOTA_EXCEEDED",
                message: "Quota 'STATIC_ADDRESSES' exceeded.",
              },
            ],
          },
        }),
      },
    ]);
    const input = {
      name: "ip-1",
      location: "us-central1-a",
      fleetId: FLEET,
      token: T_IP,
    };
    await expect(reservedIps.create(ctx, input)).rejects.toMatchObject({
      code: "QUOTA_EXCEEDED",
    });
    for (const bad of [
      { ...input, location: "us-central1" },
      { ...input, name: "1ip" },
    ]) {
      await expect(reservedIps.create(ctx, bad)).rejects.toBeInstanceOf(
        FleetError,
      );
    }
  });

  test("once the address is made, a failed read is ambiguous", async () => {
    const { ctx } = stub([
      {
        method: "POST",
        path: "regions/us-central1/addresses",
        body: { name: NAME, addressType: "EXTERNAL" },
        reply: doneOp({ region: "us-central1" }),
      },
      {
        method: "GET",
        path: `regions/us-central1/addresses/${NAME}`,
        status: 404,
        reply: googleError(404, "notFound", "not yet"),
      },
    ]);
    await expect(
      reservedIps.create(ctx, {
        name: "ip-1",
        location: "us-central1-a",
        fleetId: FLEET,
        token: T_IP,
      }),
    ).rejects.toMatchObject({ status: 0 });
  });

  test("get by <region>/<name>, from the IP's own region; users[] gives the server", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: `regions/us-central1/addresses/${FIXTURE_NAME}`,
        reply: "addressesGet",
      },
      {
        method: "GET",
        path: `regions/us-central1/addresses/${FIXTURE_NAME}`,
        status: 404,
        reply: googleError(404, "notFound", "gone"),
      },
    ]);
    expect(
      await reservedIps.get(
        ctx,
        `us-central1/${FIXTURE_NAME}`,
        "us-central1-a",
      ),
    ).toEqual({
      providerId: `us-central1/${FIXTURE_NAME}`,
      ip: "198.51.100.7",
      location: "us-central1",
      serverId: "us-central1-a/web-1-cf-fleeta-srvtokenabcdefgh",
      carrier: { fleetId: FLEET, token: T_IP },
      labels: {},
      createdAt: Date.parse("2026-12-11T04:10:00.000-08:00"),
    });
    expect(await reservedIps.get(ctx, `us-central1/${FIXTURE_NAME}`)).toBe(
      null,
    );
  });

  test("a malformed id is VALIDATION before any request", async () => {
    const { ctx } = stub([]);
    for (const id of [
      "a/b",
      FIXTURE_NAME,
      "us-central1/x/y",
      "us-central1/..",
    ]) {
      await expect(reservedIps.get(ctx, id), id).rejects.toBeInstanceOf(
        FleetError,
      );
    }
  });

  test("labels reach the listed address (adoption matches on them)", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "regions/europe-west4/addresses/reserved-ops",
        reply: "addressesGet.foreign",
      },
    ]);
    expect(
      await reservedIps.get(ctx, "europe-west4/reserved-ops", "europe-west4"),
    ).toMatchObject({ labels: { team: "ops" }, carrier: null });
  });

  test("list: aggregated without a location (internal addresses skipped), regional with a zone or a region", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "aggregated/addresses",
        query: { maxResults: "500", returnPartialSuccess: "true" },
        reply: "addressesAggregatedList",
      },
      {
        method: "GET",
        path: "regions/us-central1/addresses",
        query: { maxResults: "500" },
        reply: { kind: "compute#addressList" },
      },
      {
        method: "GET",
        path: "regions/us-central1/addresses",
        query: { maxResults: "500" },
        reply: { kind: "compute#addressList" },
      },
    ]);
    const all = await reservedIps.list(ctx, {});
    expect(all.items.map((i) => [i.providerId, i.location, i.carrier])).toEqual(
      [
        [
          `us-central1/${FIXTURE_NAME}`,
          "us-central1",
          { fleetId: FLEET, token: T_IP },
        ],
        ["europe-west4/reserved-ops", "europe-west4", null],
      ],
    );
    await reservedIps.list(ctx, { location: "us-central1-a" });
    await reservedIps.list(ctx, { location: "us-central1" });
  });

  test("findByToken: aggregated without a location, the region's list with a zone or a region", async () => {
    const q = { maxResults: "500", returnPartialSuccess: "true" };
    const regional = {
      method: "GET",
      path: "regions/us-central1/addresses",
      query: { maxResults: "500" },
      reply: { kind: "compute#addressList", items: [fx("addressesGet")] },
    };
    const { ctx } = stub([
      {
        method: "GET",
        path: "aggregated/addresses",
        query: q,
        reply: "addressesAggregatedList",
      },
      {
        method: "GET",
        path: "aggregated/addresses",
        query: q,
        reply: "addressesAggregatedList",
      },
      regional,
      regional,
      {
        method: "GET",
        path: "regions/europe-west4/addresses",
        query: { maxResults: "500" },
        reply: { kind: "compute#addressList" },
      },
    ]);
    const id = `us-central1/${FIXTURE_NAME}`;
    expect((await reservedIps.findByToken(ctx, T_IP))?.providerId).toBe(id);
    expect(await reservedIps.findByToken(ctx, "nosuchtokenabcde")).toBe(null);
    // A made IP's row holds a zone, an adopted one's a region.
    expect(
      (await reservedIps.findByToken(ctx, T_IP, "us-central1-a"))?.providerId,
    ).toBe(id);
    expect(
      (await reservedIps.findByToken(ctx, T_IP, "us-central1"))?.providerId,
    ).toBe(id);
    expect(await reservedIps.findByToken(ctx, T_IP, "europe-west4-b")).toBe(
      null,
    );
  });

  test("delete returns once accepted; an address still in use is busy", async () => {
    const { ctx } = stub([
      {
        method: "DELETE",
        path: `regions/us-central1/addresses/${FIXTURE_NAME}`,
        reply: { ...doneOp({ region: "us-central1" }), status: "PENDING" },
      },
      {
        method: "DELETE",
        path: `regions/us-central1/addresses/${FIXTURE_NAME}`,
        status: 400,
        reply: googleError(
          400,
          "resourceInUseByAnotherResource",
          "The address resource is already being used by an instance",
        ),
      },
    ]);
    await reservedIps.delete(ctx, `us-central1/${FIXTURE_NAME}`);
    await expect(
      reservedIps.delete(ctx, `us-central1/${FIXTURE_NAME}`),
    ).rejects.toMatchObject({ code: "resourceInUseByAnotherResource" });
  });

  test("an address name carries the carrier, so there is no setCarrier", () => {
    expect(reservedIps.setCarrier).toBeUndefined();
    expect(reservedIps.attach).toBeUndefined();
  });
});

describe("reservedIps.regionOf", () => {
  test("a zone or a region is its region; anything else is null", () => {
    const regionOf = reservedIps.regionOf as (l: string) => string | null;
    expect(regionOf("us-central1-a")).toBe("us-central1");
    expect(regionOf("us-central1")).toBe("us-central1");
    expect(regionOf("europe-west4-b")).toBe("europe-west4");
    // A suffixed (AI) zone's region is everything before its last hyphen.
    expect(regionOf("us-central1-ai1a")).toBe("us-central1");
    for (const junk of ["", "loc-a", "US-central1-a", "us-central1/a"]) {
      expect(regionOf(junk), junk).toBeNull();
    }
  });
});
