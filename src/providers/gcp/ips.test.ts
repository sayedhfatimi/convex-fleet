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
      createdAt: Date.parse("2026-12-11T04:10:00.000-08:00"),
    });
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

  test("list: aggregated without a location, regional with a zone or a region", async () => {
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

  test("findByToken matches the name's carrier in the aggregated list", async () => {
    const q = { maxResults: "500", returnPartialSuccess: "true" };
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
    ]);
    expect((await reservedIps.findByToken(ctx, T_IP))?.providerId).toBe(
      `us-central1/${FIXTURE_NAME}`,
    );
    expect(await reservedIps.findByToken(ctx, "nosuchtokenabcde")).toBe(null);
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
