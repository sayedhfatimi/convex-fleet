import type { AdapterContext, CatalogQuota } from "../types.js";
import { isNotFound } from "./errors.js";
import { awsJson, type JsonApi } from "./query.js";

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

const api = (region: string): JsonApi => ({
  service: "servicequotas",
  region,
  host: `servicequotas.${region}.amazonaws.com`,
  targetPrefix: "ServiceQuotasV20190624",
});

/**
 * The applied quotas in `region`. A quota Service Quotas has no applied
 * value for (`NoSuchResourceException`) is left out, with a warning; any
 * other error is thrown. Usage is not reported (it lives in CloudWatch).
 */
export async function quotas(
  ctx: AdapterContext,
  region: string,
): Promise<CatalogQuota[]> {
  const out: CatalogQuota[] = [];
  for (const q of QUOTAS) {
    let reply: unknown;
    try {
      reply = await awsJson(ctx, api(region), "GetServiceQuota", {
        ServiceCode: "ec2",
        QuotaCode: q.code,
      });
    } catch (e) {
      if (!isNotFound(e)) throw e;
      ctx.warn(
        `Service Quotas has no applied value for ec2 ${q.code} in ${region}; left out`,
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
