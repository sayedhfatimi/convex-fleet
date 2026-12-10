import { isProviderCallError } from "../../shared/classify.js";
import type { AdapterContext, CatalogQuota } from "../types.js";
import { isNotFound } from "./errors.js";
import { awsJson, checkedRegion, type JsonApi } from "./query.js";

/**
 * Account limits from Service Quotas `GetServiceQuota`, per region.
 *
 * The target is `ServiceQuotasV20190624.GetServiceQuota`: the Service
 * Quotas model's `targetPrefix` is `ServiceQuotasV20190624`, with
 * `jsonVersion` 1.1 and signing name `servicequotas` (botocore
 * `service-quotas/2019-06-24/service-2.json`, metadata). The API
 * reference's request and response syntax match the bodies here.
 */

/** Which quotas, under which names. */
export const QUOTAS = [
  // Running On-Demand Standard (A, C, D, H, I, M, R, T, Z) instances, in
  // vCPUs: 5 by default, so a fresh account fails above about 4 vCPUs.
  { code: "L-1216C47A", name: "onDemandStandardVcpus" },
  // EC2-VPC Elastic IPs: 5 by default.
  { code: "L-0263D0A3", name: "elasticIps" },
] as const;

/** The regional Service Quotas host; the region is checked before it is built. */
function api(region: string): JsonApi {
  const checked = checkedRegion(region, "quotas");
  return {
    service: "servicequotas",
    region: checked,
    host: `servicequotas.${checked}.amazonaws.com`,
    targetPrefix: "ServiceQuotasV20190624",
  };
}

/** Whether Service Quotas refused for want of the optional IAM permission. */
function accessDenied(e: unknown): boolean {
  return isProviderCallError(e) && e.code === "AccessDeniedException";
}

/**
 * One quota's value: the applied one (`GetServiceQuota`), or, where there
 * is none (`NoSuchResourceException`, typical for an untouched default),
 * AWS's default (`GetAWSDefaultServiceQuota`). Neither is `undefined`.
 */
async function quotaReply(
  ctx: AdapterContext,
  region: string,
  code: string,
): Promise<unknown> {
  const body = { ServiceCode: "ec2", QuotaCode: code };
  try {
    return await awsJson(ctx, api(region), "GetServiceQuota", body);
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }
  try {
    return await awsJson(ctx, api(region), "GetAWSDefaultServiceQuota", body);
  } catch (e) {
    if (!isNotFound(e)) throw e;
    return undefined;
  }
}

/**
 * The quotas in `region`. A quota with neither an applied nor a default
 * value is left out, with a warning. `AccessDeniedException` (the account's
 * keys lack the optional `servicequotas:Get*` permission) returns no quotas,
 * with a warning, rather than failing as bad credentials; any other error
 * is thrown. Usage is not reported (it lives in CloudWatch).
 */
export async function quotas(
  ctx: AdapterContext,
  region: string,
): Promise<CatalogQuota[]> {
  const out: CatalogQuota[] = [];
  for (const q of QUOTAS) {
    let reply: unknown;
    try {
      reply = await quotaReply(ctx, region, q.code);
    } catch (e) {
      if (!accessDenied(e)) throw e;
      ctx.warn(
        `Service Quotas access was denied in ${region} (servicequotas:GetServiceQuota); no quotas reported`,
      );
      return [];
    }
    if (reply === undefined) {
      ctx.warn(
        `Service Quotas has no value for ec2 ${q.code} in ${region}; left out`,
      );
      continue;
    }
    const value = (reply as { Quota?: { Value?: unknown } }).Quota?.Value;
    if (typeof value === "number" && Number.isFinite(value)) {
      out.push({ name: q.name, limit: value });
    } else {
      ctx.warn(`GetServiceQuota for ec2 ${q.code} in ${region} had no value`);
    }
  }
  return out;
}
