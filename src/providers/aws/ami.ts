import { boundedPages } from "../../shared/paging.js";
import { FleetError } from "../../shared/types.js";
import { xmlChildText } from "../../shared/xml.js";
import type { AdapterContext } from "../types.js";
import { ec2Page, filterParams, type Params } from "./query.js";

/**
 * Public base images: Canonical's Ubuntu AMIs, resolved per region at
 * call time (ported from Plutarc's `resolveUbuntuAmi`,
 * dashboard/convex/lib/providers/aws.ts). The per-region one-hour cache
 * belongs to the component's catalog sync, not here.
 *
 * A ref is `ubuntu-<version>`, optionally `:arm` or `:x86` (the catalog's
 * `arch` names; x86 by default): `ubuntu-24.04`, `ubuntu-24.04:arm`.
 * `resolveBase` has no server type, so the architecture comes in the ref;
 * `archOfType` gives the Graviton rule Plutarc used.
 */

/** Canonical's AWS account id, the publisher of the official Ubuntu AMIs. */
export const CANONICAL_OWNER = "099720109477";

/** Ubuntu releases by version, with their codenames. */
const UBUNTU: Readonly<Record<string, string>> = {
  "22.04": "jammy",
  "24.04": "noble",
};

const PAGE_SIZE = 1000;
const PAGE_CAP = 10;

/**
 * Graviton (arm) instance families put a `g` right after the generation
 * digits (t4g, m6g, c7gn, r6gd); x86 families do not (m6i, c5, t3).
 */
export function archOfType(instanceType: string): "arm" | "x86" {
  return /^[a-z]+\d+g[a-z]*\./.test(instanceType) ? "arm" : "x86";
}

function parseRef(ref: string): {
  codename: string;
  version: string;
  arch: "arm" | "x86";
} {
  const m = /^ubuntu-(\d{2}\.\d{2})(?::(arm|x86))?$/.exec(ref);
  const version = m?.[1];
  const codename =
    version !== undefined && Object.hasOwn(UBUNTU, version)
      ? UBUNTU[version]
      : undefined;
  if (m === null || version === undefined || codename === undefined) {
    throw new FleetError(
      "VALIDATION",
      `an AWS base image ref is ubuntu-<${Object.keys(UBUNTU).join("|")}>[:arm|:x86], not "${ref}"`,
    );
  }
  return { codename, version, arch: m[2] === "arm" ? "arm" : "x86" };
}

/** The newest available Canonical AMI for `ref` in `region`. */
export async function resolveBase(
  ctx: AdapterContext,
  ref: string,
  region: string,
): Promise<string> {
  const { codename, version, arch } = parseRef(ref);
  const debArch = arch === "arm" ? "arm64" : "amd64";
  const params: Params = [
    ["Owner.1", CANONICAL_OWNER],
    ...filterParams([
      {
        name: "name",
        values: [
          `ubuntu/images/hvm-ssd*/ubuntu-${codename}-${version}-${debArch}-server-*`,
        ],
      },
      { name: "architecture", values: [arch === "arm" ? "arm64" : "x86_64"] },
      { name: "state", values: ["available"] },
      { name: "root-device-type", values: ["ebs"] },
      { name: "virtualization-type", values: ["hvm"] },
    ]),
    ["MaxResults", String(PAGE_SIZE)],
  ];
  const { items } = await boundedPages(
    (cursor) =>
      ec2Page(ctx, region, "DescribeImages", "imagesSet", [
        ...params,
        ...(cursor ? ([["NextToken", cursor]] as Params) : []),
      ]),
    { cap: PAGE_CAP, onWarn: ctx.warn },
  );
  let newest: { id: string; created: string } | undefined;
  for (const item of items) {
    const id = xmlChildText(item, "imageId");
    const created = xmlChildText(item, "creationDate");
    if (!id || !created) continue;
    // ISO 8601 in UTC: ordered as text.
    if (newest === undefined || created > newest.created) {
      newest = { id, created };
    }
  }
  if (newest === undefined) {
    throw new FleetError("NOT_FOUND", `no Canonical ${ref} image in ${region}`);
  }
  return newest.id;
}
