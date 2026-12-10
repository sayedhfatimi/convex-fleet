import { nameWithCarrier } from "../../shared/tokens.js";
import { xmlChildText, xmlItems } from "../../shared/xml.js";
import type { AdapterContext, FleetAdapter, ProviderSshKey } from "../types.js";
import { isNotFound } from "./errors.js";
import {
  ec2,
  filterParams,
  listParams,
  type Params,
  regionOf,
  tagSpecParams,
} from "./query.js";
import {
  createdId,
  createdLabels,
  labelled,
  namedCarrierTags,
  timeOf,
  tokenFilter,
  withToken,
} from "./tags.js";

/**
 * Key pairs. A key pair's provider id is its **name**, not its `key-…` id:
 * RunInstances takes a `KeyName`, and DescribeKeyPairs and DeleteKeyPair
 * take one too. Names are unique per region and carry the row's carrier
 * (`<name>-cf-<fleet>-<token>`), so two rows never collide.
 */

function utf8Base64(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function parseKey(item: string, location: string): ProviderSshKey {
  const { labels, carrier } = labelled(item);
  const name = xmlChildText(item, "keyName") ?? "";
  const fingerprint = xmlChildText(item, "keyFingerprint");
  const createdAt = timeOf(xmlChildText(item, "createTime"));
  return {
    providerId: name,
    name,
    location,
    ...(fingerprint ? { fingerprint } : {}),
    carrier,
    ...(createdAt !== undefined ? { createdAt } : {}),
    labels,
  };
}

/** DescribeKeyPairs (never paginated), as items. */
async function describeKeys(
  ctx: AdapterContext,
  region: string,
  params: Params,
): Promise<string[]> {
  const doc = await ec2(ctx, region, "DescribeKeyPairs", params);
  return xmlItems(doc, "keySet");
}

export const sshKeys: NonNullable<FleetAdapter["sshKeys"]> = {
  async create(ctx, i) {
    const region = regionOf(i.location, "SSH keys");
    const tags = namedCarrierTags(i.name, i.fleetId, i.token);
    const keyName = nameWithCarrier(i.name, i.fleetId, i.token);
    // ImportKeyPair takes no client token: an ambiguous outcome is resolved
    // by findByToken (tagged at create, atomically).
    const doc = await ec2(ctx, region, "ImportKeyPair", [
      ["KeyName", keyName],
      // A base64-encoded binary data object in the Query API.
      ["PublicKeyMaterial", utf8Base64(i.publicKey)],
      ...tagSpecParams(1, "key-pair", tags),
    ]);
    createdId(doc, "keyName", "ImportKeyPair");
    return { ...parseKey(doc, region), ...createdLabels(doc, tags) };
  },

  async get(ctx, id, location) {
    const region = regionOf(location, "SSH keys");
    try {
      const [item] = await describeKeys(
        ctx,
        region,
        listParams("KeyName", [id]),
      );
      return item === undefined ? null : parseKey(item, region);
    } catch (e) {
      if (isNotFound(e)) return null;
      throw e;
    }
  },

  async list(ctx, f) {
    const region = regionOf(f.location, "SSH keys");
    // DescribeKeyPairs is not paginated: one page, no cursor.
    const items = await describeKeys(ctx, region, []);
    return { items: items.map((i) => parseKey(i, region)) };
  },

  async findByToken(ctx, token, location) {
    const region = regionOf(location, "SSH keys");
    const items = await describeKeys(
      ctx,
      region,
      filterParams([tokenFilter(token)]),
    );
    return withToken(
      items.map((i) => parseKey(i, region)),
      token,
    );
  },

  async delete(ctx, id, location) {
    const region = regionOf(location, "SSH keys");
    await ec2(ctx, region, "DeleteKeyPair", [["KeyName", id]]);
  },
};
