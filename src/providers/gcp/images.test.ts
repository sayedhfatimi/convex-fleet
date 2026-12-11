/**
 * The GCP adapter's images over `test/gcp.ts`'s stub.
 *
 * Fixtures are built from the documented fields of the Compute Engine v1
 * `compute#image` resource (2026-12-11), not recorded: UNVERIFIED until the
 * recording run (plan Contract 17).
 * - `imagesGet`: `images.get`; the name and labels carry the test run's
 *   carrier. `imagesList`: `images.list`, with it and a foreign image.
 * - `imagesGetFromFamily`: `images.getFromFamily` on `debian-cloud`.
 * - `instancesGet`: as in `servers.test.ts` (its boot disk is the source).
 */
import { describe, expect, test } from "vitest";
import { doneOp, fx, googleError, stub } from "../../../test/gcp.js";
import { FleetError } from "../../shared/types.js";
import { images } from "./images.js";

const FLEET = "fleeta";
const T_IMG = "imgtokenabcdefg1";
const NAME = `golden-cf-${FLEET}-${T_IMG}`;
const SERVER = "us-central1-a/web-1-cf-fleeta-srvtokenabcdefgh";
const INSTANCE =
  "zones/us-central1-a/instances/web-1-cf-fleeta-srvtokenabcdefgh";
const LABELS = { "convex-fleet-fleet": FLEET, "convex-fleet-token": T_IMG };

const snapshotInput = {
  serverId: SERVER,
  name: "golden",
  location: "us-central1-a",
  fleetId: FLEET,
  token: T_IMG,
};

describe("images.snapshot", () => {
  test("images.insert from the boot disk with forceCreate, waited, then read", async () => {
    const { ctx } = stub([
      { method: "GET", path: INSTANCE, reply: "instancesGet" },
      {
        method: "POST",
        path: "global/images",
        query: { forceCreate: "true" },
        body: {
          name: NAME,
          sourceDisk:
            "zones/us-central1-a/disks/web-1-cf-fleeta-srvtokenabcdefgh",
          labels: LABELS,
        },
        reply: doneOp({}, "op-img"),
      },
      { method: "GET", path: `global/images/${NAME}`, reply: "imagesGet" },
    ]);
    expect(await images.snapshot(ctx, snapshotInput)).toEqual({
      providerId: NAME,
      name: NAME,
      state: "available",
      carrier: { fleetId: FLEET, token: T_IMG },
      labels: LABELS,
      createdAt: Date.parse("2026-12-11T05:00:00.000-08:00"),
    });
  });

  test("an image still being made when the wait runs out is pending, not failed", async () => {
    const { ctx } = stub([
      { method: "GET", path: INSTANCE, reply: "instancesGet" },
      {
        method: "POST",
        path: "global/images",
        query: { forceCreate: "true" },
        body: {
          name: NAME,
          sourceDisk:
            "zones/us-central1-a/disks/web-1-cf-fleeta-srvtokenabcdefgh",
          labels: LABELS,
        },
        reply: { ...doneOp({}, "op-img"), status: "RUNNING" },
      },
      {
        method: "POST",
        path: "global/operations/op-img/wait",
        status: 503,
        reply: googleError(503, "backendError", "try later"),
      },
    ]);
    expect(await images.snapshot(ctx, snapshotInput)).toEqual({
      providerId: NAME,
      name: NAME,
      state: "pending",
      carrier: { fleetId: FLEET, token: T_IMG },
      labels: LABELS,
    });
  });

  test("an operation that ends in its own error throws it, never pending", async () => {
    const { ctx } = stub([
      { method: "GET", path: INSTANCE, reply: "instancesGet" },
      {
        method: "POST",
        path: "global/images",
        query: { forceCreate: "true" },
        body: {
          name: NAME,
          sourceDisk:
            "zones/us-central1-a/disks/web-1-cf-fleeta-srvtokenabcdefgh",
          labels: LABELS,
        },
        reply: doneOp({}, "op-img", {
          httpErrorStatusCode: 403,
          error: {
            errors: [
              { code: "QUOTA_EXCEEDED", message: "Quota 'IMAGES' exceeded." },
            ],
          },
        }),
      },
    ]);
    await expect(images.snapshot(ctx, snapshotInput)).rejects.toMatchObject({
      code: "QUOTA_EXCEEDED",
    });
  });

  test("a failed read after the image is made leaves it pending", async () => {
    const { ctx } = stub([
      { method: "GET", path: INSTANCE, reply: "instancesGet" },
      {
        method: "POST",
        path: "global/images",
        query: { forceCreate: "true" },
        body: {
          name: NAME,
          sourceDisk:
            "zones/us-central1-a/disks/web-1-cf-fleeta-srvtokenabcdefgh",
          labels: LABELS,
        },
        reply: doneOp({}, "op-img"),
      },
      {
        method: "GET",
        path: `global/images/${NAME}`,
        status: 404,
        reply: googleError(404, "notFound", "not yet"),
      },
    ]);
    expect(await images.snapshot(ctx, snapshotInput)).toMatchObject({
      providerId: NAME,
      state: "pending",
    });
  });

  test("a server with no boot disk is refused before the insert", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: INSTANCE,
        reply: { ...(fx("instancesGet") as object), disks: [] },
      },
    ]);
    await expect(images.snapshot(ctx, snapshotInput)).rejects.toBeInstanceOf(
      FleetError,
    );
  });
});

describe("images reads and writes", () => {
  test("get, list and findByToken; states", async () => {
    const pending = { ...(fx("imagesGet") as object), status: "PENDING" };
    const failed = { ...(fx("imagesGet") as object), status: "FAILED" };
    const filter = `labels.convex-fleet-token = "${T_IMG}"`;
    const { ctx } = stub([
      { method: "GET", path: `global/images/${NAME}`, reply: pending },
      { method: "GET", path: `global/images/${NAME}`, reply: failed },
      {
        method: "GET",
        path: `global/images/${NAME}`,
        status: 404,
        reply: googleError(404, "notFound", "gone"),
      },
      {
        method: "GET",
        path: "global/images",
        query: { maxResults: "500", pageToken: "p2" },
        reply: "imagesList",
      },
      {
        method: "GET",
        path: "global/images",
        query: { maxResults: "500", filter },
        reply: "imagesList",
      },
    ]);
    expect((await images.get(ctx, NAME))?.state).toBe("pending");
    expect((await images.get(ctx, NAME))?.state).toBe("other");
    expect(await images.get(ctx, NAME)).toBe(null);
    const page = await images.list(ctx, { cursor: "p2" });
    expect(page.items.map((i) => [i.providerId, i.carrier])).toEqual([
      [NAME, { fleetId: FLEET, token: T_IMG }],
      ["ops-base", null],
    ]);
    expect((await images.findByToken(ctx, T_IMG))?.providerId).toBe(NAME);
  });

  test("findByToken reads unfiltered if Google refuses the filter; the name's carrier stands in for missing labels", async () => {
    const filter = `labels.convex-fleet-token = "${T_IMG}"`;
    const unlabelled = { ...(fx("imagesGet") as object), labels: undefined };
    const { ctx } = stub([
      {
        method: "GET",
        path: "global/images",
        query: { maxResults: "500", filter },
        status: 400,
        reply: googleError(400, "invalid", "Invalid value for field 'filter'"),
      },
      {
        method: "GET",
        path: "global/images",
        query: { maxResults: "500" },
        reply: { kind: "compute#imageList", items: [unlabelled] },
      },
    ]);
    expect(await images.findByToken(ctx, T_IMG)).toMatchObject({
      providerId: NAME,
      carrier: { fleetId: FLEET, token: T_IMG },
    });
  });

  test("delete; setCarrier keeps other labels and sends the fingerprint", async () => {
    const { ctx } = stub([
      {
        method: "DELETE",
        path: `global/images/${NAME}`,
        reply: { ...doneOp({}), status: "PENDING" },
      },
      {
        method: "GET",
        path: "global/images/ops-base",
        reply: {
          ...(fx("imagesGet") as object),
          name: "ops-base",
          labels: { team: "ops" },
          labelFingerprint: "fp9",
        },
      },
      {
        method: "POST",
        path: "global/images/ops-base/setLabels",
        body: {
          labels: { team: "ops", ...LABELS },
          labelFingerprint: "fp9",
        },
        reply: doneOp({}),
      },
    ]);
    await images.delete(ctx, NAME);
    const setCarrier = images.setCarrier;
    if (!setCarrier) throw new Error("no setCarrier");
    await setCarrier(ctx, "ops-base", FLEET, T_IMG);
  });

  test("an image id that isn't a GCP name is VALIDATION", async () => {
    const { ctx } = stub([]);
    for (const id of ["a/b", "..", "Upper", "1abc"]) {
      await expect(images.get(ctx, id), id).rejects.toBeInstanceOf(FleetError);
    }
  });
});

describe("images.resolveBase", () => {
  test("a reply naming no image is a malformed reply", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "/compute/v1/projects/debian-cloud/global/images/family/debian-12",
        reply: { kind: "compute#image" },
      },
    ]);
    await expect(
      images.resolveBase(ctx, "debian-cloud/debian-12", "us-central1-a"),
    ).rejects.toMatchObject({ code: "malformed_reply" });
  });

  test("<project>/<family> resolves through getFromFamily to the image's path", async () => {
    const { ctx } = stub([
      {
        method: "GET",
        path: "/compute/v1/projects/debian-cloud/global/images/family/debian-12",
        reply: "imagesGetFromFamily",
      },
    ]);
    expect(
      await images.resolveBase(ctx, "debian-cloud/debian-12", "us-central1-a"),
    ).toBe("projects/debian-cloud/global/images/debian-12-bookworm-v20261201");
  });

  test("a ref without exactly one / is VALIDATION", async () => {
    const { ctx } = stub([]);
    for (const ref of ["debian-12", "a/b/c", "/x", "../b", "a/.."]) {
      await expect(
        images.resolveBase(ctx, ref, "us-central1-a"),
        ref,
      ).rejects.toBeInstanceOf(FleetError);
    }
  });
});
