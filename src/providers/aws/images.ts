import { nameWithCarrier } from "../../shared/tokens.js";
import { xmlChildText, xmlItems } from "../../shared/xml.js";
import type {
  AdapterContext,
  FleetAdapter,
  ImageState,
  ProviderImage,
} from "../types.js";
import { resolveBase } from "./ami.js";
import { isNotFound } from "./errors.js";
import {
  ec2,
  filterParams,
  listParams,
  type Params,
  regionOf,
  tagSpecParams,
} from "./query.js";
import { createCarrierTags } from "./servers.js";
import {
  carrierTags,
  createdId,
  labelled,
  namedCarrierTags,
  timeOf,
  tokenFilter,
  withToken,
} from "./tags.js";

/** DescribeImages page size. */
const PAGE_SIZE = 100;

/**
 * AMIs, regional. Names are `<name>-cf-<fleet>-<token>` (AMI names are
 * unique per account and region, so two rows never collide); the image and
 * its snapshots carry the carrier tags from the create.
 */

/** A deregistered image lingers briefly in replies: it is gone. */
function live(item: string): boolean {
  return xmlChildText(item, "imageState") !== "deregistered";
}

function stateOf(text: string | undefined): ImageState {
  return text === "available"
    ? "available"
    : text === "pending"
      ? "pending"
      : "other";
}

function parseImage(item: string, location: string): ProviderImage {
  const { labels, carrier } = labelled(item);
  const createdAt = timeOf(xmlChildText(item, "creationDate"));
  return {
    providerId: xmlChildText(item, "imageId") ?? "",
    name: xmlChildText(item, "name") ?? "",
    location,
    state: stateOf(xmlChildText(item, "imageState")),
    carrier,
    ...(createdAt !== undefined ? { createdAt } : {}),
    labels,
  };
}

/** Our own images: `Owner self`, deprecated ones included (an owner sees them anyway). */
async function describeOwn(
  ctx: AdapterContext,
  region: string,
  params: Params,
): Promise<{ items: string[]; cursor?: string }> {
  const doc = await ec2(ctx, region, "DescribeImages", [
    ["Owner.1", "self"],
    ["IncludeDeprecated", "true"],
    ...params,
  ]);
  const cursor = xmlChildText(doc, "nextToken");
  return {
    items: xmlItems(doc, "imagesSet"),
    ...(cursor ? { cursor } : {}),
  };
}

/** The image and its snapshots, both tagged. */
function imageTags(name: string, fleetId: string, token: string): Params {
  return [
    ...tagSpecParams(1, "image", namedCarrierTags(name, fleetId, token)),
    ...tagSpecParams(2, "snapshot", carrierTags(fleetId, token)),
  ];
}

function pending(
  providerId: string,
  name: string,
  location: string,
  fleetId: string,
  token: string,
  appName: string,
): ProviderImage {
  return {
    providerId,
    name,
    location,
    state: "pending",
    carrier: { fleetId, token },
    labels: namedCarrierTags(appName, fleetId, token),
  };
}

export const images: NonNullable<FleetAdapter["images"]> = {
  /**
   * CreateImage. EC2 reboots the instance unless `NoReboot`; it is sent
   * only when the call says (`noReboot`), so EC2's default stands
   * otherwise. CreateImage takes no client token: an ambiguous outcome is
   * resolved by findByToken.
   */
  async snapshot(ctx, i) {
    const region = regionOf(i.location, "images");
    const name = nameWithCarrier(i.name, i.fleetId, i.token);
    const params: Params = [
      ["InstanceId", i.serverId],
      ["Name", name],
    ];
    if (i.noReboot !== undefined) {
      params.push(["NoReboot", String(i.noReboot)]);
    }
    params.push(...imageTags(i.name, i.fleetId, i.token));
    const doc = await ec2(ctx, region, "CreateImage", params);
    return pending(
      createdId(doc, "imageId", "CreateImage"),
      name,
      region,
      i.fleetId,
      i.token,
      i.name,
    );
  },

  /** CopyImage, sent to the destination region, idempotent by `ClientToken`. */
  async copy(ctx, i) {
    const region = regionOf(i.to, "images");
    const name = nameWithCarrier(i.name, i.fleetId, i.token);
    const doc = await ec2(ctx, region, "CopyImage", [
      ["SourceRegion", regionOf(i.from, "images")],
      ["SourceImageId", i.imageId],
      ["Name", name],
      ["ClientToken", i.token],
      ...imageTags(i.name, i.fleetId, i.token),
    ]);
    return pending(
      createdId(doc, "imageId", "CopyImage"),
      name,
      region,
      i.fleetId,
      i.token,
      i.name,
    );
  },

  async get(ctx, id, location) {
    const region = regionOf(location, "images");
    try {
      const doc = await ec2(ctx, region, "DescribeImages", [
        ...listParams("ImageId", [id]),
        ["IncludeDeprecated", "true"],
      ]);
      const item = xmlItems(doc, "imagesSet").find(
        (i) => xmlChildText(i, "imageId") === id,
      );
      if (item === undefined || !live(item)) return null;
      return parseImage(item, region);
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  },

  async list(ctx, f) {
    const region = regionOf(f.location, "images");
    const page = await describeOwn(ctx, region, [
      ["MaxResults", String(PAGE_SIZE)],
      ...(f.cursor ? ([["NextToken", f.cursor]] as Params) : []),
    ]);
    return {
      items: page.items.filter(live).map((i) => parseImage(i, region)),
      ...(page.cursor ? { cursor: page.cursor } : {}),
    };
  },

  async findByToken(ctx, token, location) {
    const region = regionOf(location, "images");
    const { items } = await describeOwn(
      ctx,
      region,
      filterParams([tokenFilter(token)]),
    );
    return withToken(
      items.filter(live).map((i) => parseImage(i, region)),
      token,
    );
  },

  /** DeregisterImage with its snapshots, which would otherwise keep billing. */
  async delete(ctx, id, location) {
    const region = regionOf(location, "images");
    await ec2(ctx, region, "DeregisterImage", [
      ["ImageId", id],
      ["DeleteAssociatedSnapshots", "true"],
    ]);
  },

  async setCarrier(ctx, id, fleetId, token, location) {
    await createCarrierTags(
      ctx,
      regionOf(location, "images"),
      id,
      fleetId,
      token,
    );
  },

  resolveBase(ctx, ref, location) {
    return resolveBase(ctx, ref, regionOf(location, "images"));
  },
};
