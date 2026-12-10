import { adapterFor } from "../providers/registry.js";
import {
  type Capabilities,
  type FirewallDecl,
  FleetError,
  type KeySetDecl,
  MAX_BATCH,
} from "../shared/types.js";
import type { Doc } from "./_generated/dataModel.js";
import type { QueryCtx } from "./_generated/server.js";

// ---------------------------------------------------------------------------
// What a candidate's provider must be able to do
// ---------------------------------------------------------------------------

/** What a create asks of a provider beyond a server. */
export type Needs = {
  firewalls?: FirewallDecl[];
  keySets?: KeySetDecl[];
  reservedIp?: boolean;
  /** A base-image reference to resolve (`resolveBase`). */
  baseImage?: boolean;
};

/**
 * The capability a provider lacks for a create, by name, or `null` when it
 * has them all: `firewalls`, `firewalls.outbound` (a declared firewall with
 * outbound rules), `sshKeys`, `reservedIps`, `images`.
 */
export function unsupported(caps: Capabilities, need: Needs): string | null {
  const firewalls = need.firewalls ?? [];
  if (firewalls.length > 0) {
    if (!caps.firewalls) return "firewalls";
    if (
      !caps.firewalls.outbound &&
      firewalls.some((f) => (f.outbound?.length ?? 0) > 0)
    ) {
      return "firewalls.outbound";
    }
  }
  if ((need.keySets?.length ?? 0) > 0 && !caps.sshKeys) return "sshKeys";
  if (need.reservedIp && !caps.reservedIps) return "reservedIps";
  if (need.baseImage && !caps.images) return "images";
  return null;
}

/**
 * Whether a candidate's provider can serve a create's needs. A region
 * (Task 11) skips a candidate that can't, rather than failing over to it.
 */
export function candidateSupports(caps: Capabilities, need: Needs): boolean {
  return unsupported(caps, need) === null;
}

// ---------------------------------------------------------------------------
// Pins: a reserved IP or a registered image limits where a create may go
// ---------------------------------------------------------------------------

/**
 * One limit on a create: its `account`, and its locations (`null`: any of
 * the account's). An image's pin also says which provider image id serves
 * each location (`"*"`: any).
 */
export type Pin = {
  what: string;
  account: string;
  locations: string[] | null;
  images?: Record<string, string>;
};

export type Pins = {
  pins: Pin[];
  /** The reserved IP's row, when the create names one. */
  ipRow?: Doc<"resources">;
  /** The registered image's row, when the create names one. */
  imageRow?: Doc<"resources">;
};

const ANY = "*";

function invalid(message: string): never {
  throw new FleetError("VALIDATION", message);
}

async function rowNamed(
  ctx: Pick<QueryCtx, "db">,
  id: string,
): Promise<Doc<"resources"> | null> {
  const rowId = ctx.db.normalizeId("resources", id);
  return rowId === null ? null : await ctx.db.get(rowId);
}

/**
 * The pins of a create naming a reserved IP (its row id) and an image (a
 * registered image's row id; anything else is a provider image id and pins
 * nothing). A reserved IP pins its account and location. An image pins its
 * account, and where the provider makes images regional, the locations it
 * is held in: its own (`imageLocations` for a `sameObject` image), and its
 * `newObject` copies' (the rows of its `group`). Throws `VALIDATION` for a
 * row of the wrong kind or one not `created`.
 */
export async function pinsFor(
  ctx: Pick<QueryCtx, "db">,
  a: { reservedIp?: string; image?: string },
): Promise<Pins> {
  const out: Pins = { pins: [] };
  if (a.reservedIp !== undefined) {
    const ip = await rowNamed(ctx, a.reservedIp);
    if (ip === null || ip.kind !== "reservedIp") {
      invalid(`no reserved IP ${a.reservedIp}`);
    }
    if (ip.status !== "created" || ip.location === undefined) {
      invalid(`reserved IP ${a.reservedIp} is ${ip.status}, not created`);
    }
    out.ipRow = ip;
    out.pins.push({
      what: `reserved IP ${a.reservedIp}`,
      account: ip.account,
      locations: [ip.location],
    });
  }
  if (a.image !== undefined) {
    const image = await rowNamed(ctx, a.image);
    if (image !== null) {
      if (image.kind !== "image") invalid(`${a.image} is not an image`);
      if (image.status !== "created" || image.providerId === undefined) {
        invalid(`image ${a.image} is ${image.status}, not created`);
      }
      out.imageRow = image;
      out.pins.push(await imagePin(ctx, image, image.providerId));
    }
  }
  return out;
}

async function imagePin(
  ctx: Pick<QueryCtx, "db">,
  image: Doc<"resources">,
  providerId: string,
): Promise<Pin> {
  const what = `image ${image._id}`;
  const caps = adapterFor(image.provider).capabilities.images;
  if (caps === false || !caps.regional) {
    return {
      what,
      account: image.account,
      locations: null,
      images: { [ANY]: providerId },
    };
  }
  const images: Record<string, string> = {};
  for (const at of image.imageLocations ??
    (image.location === undefined ? [] : [image.location])) {
    images[at] = providerId;
  }
  if (caps.copy === "newObject") {
    const group = image.group ?? image._id;
    const copies = await ctx.db
      .query("resources")
      .withIndex("by_group", (q) =>
        q.eq("kind", "image").eq("group", group).eq("account", image.account),
      )
      .take(MAX_BATCH);
    for (const copy of copies) {
      if (
        copy.status === "created" &&
        copy.location !== undefined &&
        copy.providerId !== undefined &&
        images[copy.location] === undefined
      ) {
        images[copy.location] = copy.providerId;
      }
    }
  }
  return {
    what,
    account: image.account,
    locations: Object.keys(images),
    images,
  };
}

/** Whether a candidate (an account and a location) meets every pin. */
export function allows(
  pins: Pins | Pin[],
  c: { account: string; location: string },
): boolean {
  const list = Array.isArray(pins) ? pins : pins.pins;
  return list.every(
    (p) =>
      p.account === c.account &&
      (p.locations === null || p.locations.includes(c.location)),
  );
}

/** Throws `PINNED`, naming the first pin a candidate misses. */
export function assertAllowed(
  pins: Pins,
  c: { account: string; location: string },
): void {
  for (const p of pins.pins) {
    if (!allows([p], c)) {
      const where =
        p.locations === null
          ? `account ${p.account}`
          : `account ${p.account} in ${p.locations.join(", ") || "no location"}`;
      throw new FleetError(
        "PINNED",
        `the ${p.what} pins this create to ${where}; ${c.account}/${c.location} is not one`,
      );
    }
  }
}

/** The pinned image's provider id in a location, if the create names a registered image. */
export function imageAt(pins: Pins, location: string): string | undefined {
  for (const p of pins.pins) {
    if (p.images === undefined) continue;
    return p.images[location] ?? p.images[ANY];
  }
  return undefined;
}
