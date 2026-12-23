import { encodeBootScript } from "../../shared/bootScript.js";
import { ProviderCallError } from "../../shared/classify.js";
import { FleetError } from "../../shared/types.js";
import { xmlChild, xmlChildText, xmlItems } from "../../shared/xml.js";
import type {
  AdapterContext,
  CreateServerInput,
  FleetAdapter,
  ProviderServer,
  ServerState,
} from "../types.js";
import { AWS_CAPABILITIES } from "./capabilities.js";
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
  carrierTags,
  createdLabels,
  labelled,
  namedCarrierTags,
  timeOf,
  tokenFilter,
  withToken,
} from "./tags.js";

/** DescribeInstances page size (5 to 1000). */
const PAGE_SIZE = 100;

/** Every state but `terminated`: a terminated instance stays listed for about an hour, but is gone. */
const LIVE_STATES = [
  "pending",
  "running",
  "shutting-down",
  "stopping",
  "stopped",
];

/**
 * `stopping` is not `off` yet: CreateImage refuses an instance that is
 * neither `running` nor `stopped` (found live, Task 19), so `off` means
 * stopped; `stopping`, like any state not named here, is `other`.
 */
const STATE: Readonly<Record<string, ServerState>> = {
  pending: "pending",
  running: "running",
  stopped: "off",
  "shutting-down": "deleting",
};

function capability(name: string): FleetError {
  return new FleetError(
    "CAPABILITY",
    `this adapter does not declare ${name}`,
    name,
  );
}

/**
 * One `instancesSet` item as a server, or `null` when terminated.
 * `createdAt` is `launchTime`, which a stop and start moves forward (EC2
 * has no creation time on the instance): a restarted server looks younger,
 * never older.
 */
export function parseInstance(
  item: string,
  location: string,
): ProviderServer | null {
  const stateName =
    xmlChildText(xmlChild(item, "instanceState") ?? "", "name") ?? "";
  if (stateName === "terminated") return null;
  const providerId = xmlChildText(item, "instanceId") ?? "";
  const { labels, carrier } = labelled(item);
  const ipv4 = xmlChildText(item, "ipAddress");
  const ipv6 = xmlItems(item, "networkInterfaceSet")
    .flatMap((n) => xmlItems(n, "ipv6AddressesSet"))
    .map((a) => xmlChildText(a, "ipv6Address"))
    .find((a) => a !== undefined && a !== "");
  const createdAt = timeOf(xmlChildText(item, "launchTime"));
  return {
    providerId,
    name: labels.Name ?? "",
    location,
    serverType: xmlChildText(item, "instanceType") ?? "",
    state: Object.hasOwn(STATE, stateName)
      ? (STATE[stateName] as ServerState)
      : "other",
    ...(ipv4 ? { ipv4 } : {}),
    ...(ipv6 ? { ipv6 } : {}),
    carrier,
    ...(createdAt !== undefined ? { createdAt } : {}),
    labels,
  };
}

/** Every instance item of a DescribeInstances (or RunInstances) reply. */
export function instanceItems(doc: string): string[] {
  return xmlItems(doc, "reservationSet").flatMap((r) =>
    xmlItems(r, "instancesSet"),
  );
}

/** DescribeInstances for one id: its item, or `undefined` when EC2 says it doesn't exist. */
export async function describeInstance(
  ctx: AdapterContext,
  region: string,
  id: string,
): Promise<string | undefined> {
  let doc: string;
  try {
    doc = await ec2(
      ctx,
      region,
      "DescribeInstances",
      listParams("InstanceId", [id]),
    );
  } catch (e) {
    if (isNotFound(e)) return undefined;
    throw e;
  }
  return instanceItems(doc).find((i) => xmlChildText(i, "instanceId") === id);
}

/** A create's instance metadata options, as EC2 names their values. */
type Metadata = { tokens: "required" | "optional"; hopLimit: number };

/**
 * The instance metadata options a create sends: the account's, each field
 * it leaves out at its default (IMDSv2 tokens required, a hop limit of 1),
 * and the defaults where the context declares no account.
 */
function metadataOptions(ctx: AdapterContext): Metadata {
  const m = ctx.account?.aws?.metadata;
  return { tokens: m?.tokens ?? "required", hopLimit: m?.hopLimit ?? 1 };
}

/**
 * The validated RunInstances parameters. Everything that can be refused is
 * refused here, before any request: what the adapter does not declare
 * (`CAPABILITY`), more than one key pair or a bad carrier (`VALIDATION`),
 * and a boot script over 16 KB (`BOOT_SCRIPT_TOO_LARGE`).
 */
function runParams(
  i: CreateServerInput,
  metadata: Metadata,
): {
  params: Params;
  secrets: string[];
  tags: Record<string, string>;
} {
  if (i.reservedIp !== undefined) {
    throw capability("reservedIps.attach atCreate");
  }
  if (i.sshKeys.inline.length > 0) throw capability("sshKeys inline");
  if (i.sshKeys.providerIds.length > 1) {
    throw new FleetError(
      "VALIDATION",
      `EC2 takes one key pair at launch; ${i.sshKeys.providerIds.length} were given`,
    );
  }
  const tags = namedCarrierTags(i.name, i.fleetId, i.token);
  const params: Params = [
    ["ImageId", i.image],
    ["InstanceType", i.serverType],
    ["MinCount", "1"],
    ["MaxCount", "1"],
    // Idempotent: a retry with the same token returns the same instance.
    ["ClientToken", i.token],
  ];
  const [keyName] = i.sshKeys.providerIds;
  if (keyName !== undefined) params.push(["KeyName", keyName]);
  params.push(...listParams("SecurityGroupId", i.firewallIds));
  // Sent every time, so neither the account's defaults nor the image's
  // decide; the endpoint stays on, as the boot script is read through it.
  params.push(
    ["MetadataOptions.HttpTokens", metadata.tokens],
    ["MetadataOptions.HttpPutResponseHopLimit", String(metadata.hopLimit)],
    ["MetadataOptions.HttpEndpoint", "enabled"],
  );
  const secrets: string[] = [];
  if (i.bootScript !== undefined) {
    const encoded = encodeBootScript(i.bootScript, AWS_CAPABILITIES.bootScript);
    params.push(["UserData", encoded]);
    secrets.push(i.bootScript, encoded);
  }
  params.push(
    ...tagSpecParams(1, "instance", tags),
    ...tagSpecParams(2, "volume", carrierTags(i.fleetId, i.token)),
  );
  return { params, secrets, tags };
}

/** CreateTags with the carrier on any EC2 resource id (instance, security group, image). */
export async function createCarrierTags(
  ctx: AdapterContext,
  region: string,
  id: string,
  fleetId: string,
  token: string,
): Promise<void> {
  const tags = Object.entries(carrierTags(fleetId, token));
  await ec2(ctx, region, "CreateTags", [
    ...listParams("ResourceId", [id]),
    ...tags.flatMap(
      ([k, v], n) =>
        [
          [`Tag.${n + 1}.Key`, k],
          [`Tag.${n + 1}.Value`, v],
        ] as Params,
    ),
  ]);
}

export const servers: FleetAdapter["servers"] = {
  async create(ctx, i) {
    const region = regionOf(i.location, "servers");
    const { params, secrets, tags } = runParams(i, metadataOptions(ctx));
    const doc = await ec2(ctx, region, "RunInstances", params, secrets);
    const [item] = xmlItems(doc, "instancesSet");
    const server = item === undefined ? null : parseInstance(item, region);
    if (server === null || server.providerId === "") {
      // A 200 without an instance: it may exist all the same.
      throw new ProviderCallError({
        status: 0,
        message:
          "RunInstances replied without an instance; the outcome is unknown",
      });
    }
    return { ...server, ...createdLabels(item ?? "", tags) };
  },

  async get(ctx, id, location) {
    const region = regionOf(location, "servers");
    const item = await describeInstance(ctx, region, id);
    return item === undefined ? null : parseInstance(item, region);
  },

  async list(ctx, f) {
    const region = regionOf(f.location, "servers");
    const doc = await ec2(ctx, region, "DescribeInstances", [
      ...filterParams([{ name: "instance-state-name", values: LIVE_STATES }]),
      ["MaxResults", String(PAGE_SIZE)],
      ...(f.cursor ? ([["NextToken", f.cursor]] as Params) : []),
    ]);
    const cursor = xmlChildText(doc, "nextToken");
    return {
      items: instanceItems(doc)
        .map((i) => parseInstance(i, region))
        .filter((s): s is ProviderServer => s !== null),
      ...(cursor ? { cursor } : {}),
    };
  },

  async findByToken(ctx, token, location) {
    const region = regionOf(location, "servers");
    const doc = await ec2(
      ctx,
      region,
      "DescribeInstances",
      filterParams([
        tokenFilter(token),
        { name: "instance-state-name", values: LIVE_STATES },
      ]),
    );
    return withToken(
      instanceItems(doc)
        .map((i) => parseInstance(i, region))
        .filter((s): s is ProviderServer => s !== null),
      token,
    );
  },

  async delete(ctx, id, location) {
    const region = regionOf(location, "servers");
    await ec2(
      ctx,
      region,
      "TerminateInstances",
      listParams("InstanceId", [id]),
    );
  },

  async power(ctx, id, action, location) {
    const region = regionOf(location, "servers");
    const op =
      action === "on"
        ? "StartInstances"
        : action === "off"
          ? "StopInstances"
          : "RebootInstances";
    await ec2(ctx, region, op, listParams("InstanceId", [id]));
  },

  async setCarrier(ctx, id, fleetId, token, location) {
    await createCarrierTags(
      ctx,
      regionOf(location, "servers"),
      id,
      fleetId,
      token,
    );
  },
};
