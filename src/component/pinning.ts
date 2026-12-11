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
 * What a provider lacks for a create: the capability, by name, and a
 * reason to follow "its provider" or "it" in a message.
 */
export type Lack = { capability: string; reason: string };

const lacks = (capability: string): Lack => ({
  capability,
  reason: `lacks ${capability}`,
});

/**
 * What a provider lacks for a create, or `null` when it has it all:
 * `firewalls`, `firewalls.outbound` (a declared firewall with an
 * `outbound`, rules or `[]`, where the provider takes no outbound rules,
 * or with `outbound: []`, deny all, where it can't express that:
 * `denyAllOutbound`, whose reason says it "can't deny all outbound"),
 * `sshKeys`, `reservedIps`, `images`.
 */
export function lacking(caps: Capabilities, need: Needs): Lack | null {
  const firewalls = need.firewalls ?? [];
  if (firewalls.length > 0) {
    if (!caps.firewalls) return lacks("firewalls");
    // `outbound: []` denies all outbound: a rule set too.
    if (
      !caps.firewalls.outbound &&
      firewalls.some((f) => f.outbound !== undefined)
    ) {
      return lacks("firewalls.outbound");
    }
    // Hetzner takes outbound rules, but with none it allows all.
    if (
      !caps.firewalls.denyAllOutbound &&
      firewalls.some((f) => f.outbound?.length === 0)
    ) {
      return {
        capability: "firewalls.outbound",
        reason: "can't deny all outbound",
      };
    }
  }
  if ((need.keySets?.length ?? 0) > 0 && !caps.sshKeys) return lacks("sshKeys");
  if (need.reservedIp && !caps.reservedIps) return lacks("reservedIps");
  if (need.baseImage && !caps.images) return lacks("images");
  return null;
}

/** The capability a provider lacks for a create, by name (`lacking`), or `null`. */
export function unsupported(caps: Capabilities, need: Needs): string | null {
  return lacking(caps, need)?.capability ?? null;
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
 * One limit on a create: its `account`, and the locations it can go to now
 * (`locations`; `null`: any of the account's). An image's pin also lists
 * where the image is held but not yet usable (`pending`: still being made,
 * copied or transferred; `"any"`: everywhere, an image not yet available
 * at all), and which provider image id serves each usable location
 * (`images`; `"*"`: any). A reserved IP's pin may also take any location
 * of a region (`region`: its name, and the adapter's map from a location
 * to its region), where the provider binds an address anywhere in its
 * region. Pins live inside one mutation and are never stored or returned,
 * so `region.of` may be a function.
 */
export type Pin = {
  what: string;
  account: string;
  locations: string[] | null;
  pending?: string[] | "any";
  images?: Record<string, string>;
  region?: { name: string; of: (location: string) => string | null };
};

export type Pins = {
  pins: Pin[];
  /** The reserved IP's row, when the create names one. */
  ipRow?: Doc<"resources">;
  /** The registered image's row, when the create names one. */
  imageRow?: Doc<"resources">;
};

/**
 * How a candidate (an account and a location) meets a create's pins:
 * `ok`; `unusable`, where a pinned image is held there but not yet
 * available (a region skips it now; it may be usable later); or `pinned`,
 * where the pins rule it out.
 */
export type Fit = "ok" | "unusable" | "pinned";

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

/** Statuses of an image row being made: held nowhere usable yet. */
const MAKING = new Set(["requested", "creating", "unknown"]);

/**
 * The pins of a create naming a reserved IP (its row id) and an image (a
 * registered image's row id; anything else is a provider image id and pins
 * nothing). A reserved IP pins its account, and its location where the
 * provider's IPs pin one (`reservedIps.pinsLocation`); where the adapter
 * also maps a location to its region (`reservedIps.regionOf`, GCP) and
 * knows the IP's, any location of that region. An image pins its
 * account, and where the provider makes images regional, the locations it
 * is held in: its own (`imageLocations` for a `sameObject` image), and its
 * `newObject` copies' (the rows of its `group`). A location counts only
 * once the image there is `available`; until then it is `pending`, as is
 * an image row still being made. Throws `VALIDATION` for a row of the
 * wrong kind, an IP not `created`, or an image deleted or failed.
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
    const adapter = adapterFor(ip.provider);
    const ips = adapter.capabilities.reservedIps;
    const pinsLocation = ips !== false && ips.pinsLocation;
    const region = pinsLocation
      ? (adapter.reservedIps?.regionOf?.(ip.location) ?? null)
      : null;
    out.pins.push({
      what: `reserved IP ${a.reservedIp}`,
      account: ip.account,
      locations: pinsLocation ? [ip.location] : null,
      ...(region === null
        ? {}
        : {
            region: {
              name: region,
              of: (l: string) => adapter.reservedIps?.regionOf?.(l) ?? null,
            },
          }),
    });
  }
  if (a.image !== undefined) {
    const image = await rowNamed(ctx, a.image);
    if (image !== null) {
      if (image.kind !== "image") invalid(`${a.image} is not an image`);
      const what = `image ${image._id}`;
      if (MAKING.has(image.status)) {
        out.pins.push({
          what,
          account: image.account,
          locations: [],
          pending: "any",
        });
      } else if (image.status !== "created" || image.providerId === undefined) {
        invalid(`image ${a.image} is ${image.status}`);
      } else {
        out.pins.push(await imagePin(ctx, image, image.providerId));
      }
      out.imageRow = image;
    }
  }
  return out;
}

const available = (row: Doc<"resources">) =>
  row.observed?.state === "available";

async function imagePin(
  ctx: Pick<QueryCtx, "db">,
  image: Doc<"resources">,
  providerId: string,
): Promise<Pin> {
  const what = `image ${image._id}`;
  const caps = adapterFor(image.provider).capabilities.images;
  if (caps === false || !caps.regional) {
    return available(image)
      ? {
          what,
          account: image.account,
          locations: null,
          images: { [ANY]: providerId },
        }
      : { what, account: image.account, locations: [], pending: "any" };
  }
  const images: Record<string, string> = {};
  const pending: string[] = [...(image.pendingLocations ?? [])];
  const own =
    image.imageLocations ??
    (image.location === undefined ? [] : [image.location]);
  for (const at of own) {
    if (available(image)) images[at] = providerId;
    else pending.push(at);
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
      if (copy.location === undefined || copy._id === image._id) continue;
      if (
        copy.status === "created" &&
        copy.providerId !== undefined &&
        available(copy)
      ) {
        images[copy.location] ??= copy.providerId;
      } else if (copy.status === "created" || MAKING.has(copy.status)) {
        pending.push(copy.location);
      }
    }
  }
  return {
    what,
    account: image.account,
    locations: Object.keys(images),
    pending: pending.filter((l) => images[l] === undefined),
    images,
  };
}

function fitOne(p: Pin, c: { account: string; location: string }): Fit {
  if (p.account !== c.account) return "pinned";
  if (p.locations === null || p.locations.includes(c.location)) return "ok";
  if (p.region !== undefined && p.region.of(c.location) === p.region.name) {
    return "ok";
  }
  if (p.pending === "any" || p.pending?.includes(c.location)) {
    return "unusable";
  }
  return "pinned";
}

/**
 * How a candidate meets every pin: `pinned` if any pin rules it out, else
 * `unusable` if a pinned image isn't available there yet, else `ok`.
 * Task 11's regions skip an `unusable` candidate and fail over past it.
 */
export function candidateFit(
  pins: Pins | Pin[],
  c: { account: string; location: string },
): Fit {
  const list = Array.isArray(pins) ? pins : pins.pins;
  const fits = list.map((p) => fitOne(p, c));
  if (fits.includes("pinned")) return "pinned";
  if (fits.includes("unusable")) return "unusable";
  return "ok";
}

/** Whether a candidate meets every pin now (`candidateFit` is `ok`). */
export function allows(
  pins: Pins | Pin[],
  c: { account: string; location: string },
): boolean {
  return candidateFit(pins, c) === "ok";
}

/**
 * Throws `PINNED` for a direct create a pin rules out, or whose pinned
 * image isn't available there yet, naming the pin.
 */
export function assertAllowed(
  pins: Pins,
  c: { account: string; location: string },
): void {
  for (const p of pins.pins) {
    const fit = fitOne(p, c);
    if (fit === "ok") continue;
    if (fit === "unusable") {
      throw new FleetError(
        "PINNED",
        `the ${p.what} is not available in ${c.account}/${c.location} yet`,
      );
    }
    const where =
      p.locations === null
        ? `account ${p.account}`
        : p.region !== undefined
          ? `account ${p.account} in region ${p.region.name}`
          : `account ${p.account} in ${p.locations.join(", ") || "no usable location"}`;
    throw new FleetError(
      "PINNED",
      `the ${p.what} pins this create to ${where}; ${c.account}/${c.location} is not one`,
    );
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
