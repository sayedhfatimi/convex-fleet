import { AwsClient } from "aws4fetch";
import { ProviderCallError } from "../../shared/classify.js";
import { providerFetch } from "../../shared/http.js";
import { malformedReply } from "../../shared/paging.js";
import { FleetError } from "../../shared/types.js";
import { xmlChild, xmlChildText, xmlItems } from "../../shared/xml.js";
import type { AdapterContext } from "../types.js";
import { parseJsonError } from "./errors.js";

/**
 * Signed requests to AWS: the EC2 Query API (form-encoded POST, XML reply)
 * and the awsJson1_1 APIs (Service Quotas, Price List). One `AwsClient` per
 * call, with `retries: 0`; the request is only signed here, with the service
 * and region named explicitly (inference from the host fails for an
 * overridden endpoint), and then sent through `providerFetch`, so it goes
 * out on `ctx.fetch`. `AwsClient.fetch` would use the global fetch and
 * retry 10 times (convex-objects `src/providers/s3/sign.ts`).
 */

export const EC2_VERSION = "2016-11-15";

/** Where region-less calls go (DescribeRegions, the global type specs). */
export const HOME_REGION = "us-east-1";

type AwsKeys = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
};

/** The context's AWS keys; a token credential is `CREDENTIALS`, before any request. */
export function awsKeys(ctx: AdapterContext): AwsKeys {
  const c = ctx.credentials;
  if (!("accessKeyId" in c)) {
    throw new FleetError(
      "CREDENTIALS",
      "this account's credentials are not AWS access keys; AWS needs an access key id and secret",
    );
  }
  return c;
}

/**
 * An AWS region code (`eu-west-1`, `us-gov-west-1`, `ap-southeast-5`). The
 * region becomes part of a host name a signed request goes to, so anything
 * else (a dot, a slash, a `?`) is refused: `evil.example/x?` would send the
 * signature and the session token to `ec2.evil.example`.
 */
const REGION = /^[a-z]{2}(-[a-z0-9]+)+-\d+$/;

/** `region`, checked as an AWS region code; anything else is `VALIDATION`. */
export function checkedRegion(region: string, what: string): string {
  if (!REGION.test(region)) {
    throw new FleetError(
      "VALIDATION",
      `AWS ${what}: ${JSON.stringify(region.slice(0, 64))} is not a region code`,
    );
  }
  return region;
}

/** The region a region-scoped call names; absent or not a region code is `VALIDATION`. */
export function regionOf(location: string | undefined, what: string): string {
  if (location === undefined || location === "") {
    throw new FleetError(
      "VALIDATION",
      `AWS ${what}: a location (the region) is required`,
    );
  }
  return checkedRegion(location, what);
}

/** SigV4's `YYYYMMDDTHHMMSSZ` for a time in ms (the caller's clock, never read here). */
function amzDate(at: number): string {
  return new Date(at).toISOString().replace(/[:-]|\.\d{3}/g, "");
}

async function signedSend(
  ctx: AdapterContext,
  a: {
    url: string;
    service: string;
    region: string;
    headers: Record<string, string>;
    body: string;
    secrets?: string[];
  },
): Promise<Response> {
  const keys = awsKeys(ctx);
  const client = new AwsClient({
    accessKeyId: keys.accessKeyId,
    secretAccessKey: keys.secretAccessKey,
    ...(keys.sessionToken === undefined
      ? {}
      : { sessionToken: keys.sessionToken }),
    service: a.service,
    region: a.region,
    retries: 0,
  });
  const signed = await client.sign(a.url, {
    method: "POST",
    headers: a.headers,
    body: a.body,
    aws: {
      service: a.service,
      region: a.region,
      datetime: amzDate(ctx.now),
    },
  });
  return providerFetch(ctx, signed, {
    ...(a.secrets ? { secrets: a.secrets } : {}),
    parseError: parseJsonError,
  });
}

/** Query parameters in order; repeated names never occur (lists are `.N`). */
export type Params = [string, string][];

/** `name.1`, `name.2`, … */
export function listParams(name: string, values: readonly string[]): Params {
  return values.map((v, i) => [`${name}.${i + 1}`, v]);
}

/** `Filter.N.Name` / `Filter.N.Value.M`, numbered from `Filter.1`. */
export function filterParams(
  filters: readonly { name: string; values: readonly string[] }[],
): Params {
  return filters.flatMap((f, i) => [
    [`Filter.${i + 1}.Name`, f.name] as [string, string],
    ...listParams(`Filter.${i + 1}.Value`, f.values),
  ]);
}

/** `TagSpecification.N.ResourceType` and its `Tag.M.Key` / `Tag.M.Value`. */
export function tagSpecParams(
  n: number,
  resourceType: string,
  tags: Record<string, string>,
): Params {
  return [
    [`TagSpecification.${n}.ResourceType`, resourceType],
    ...Object.entries(tags).flatMap(
      ([k, v], i) =>
        [
          [`TagSpecification.${n}.Tag.${i + 1}.Key`, k],
          [`TagSpecification.${n}.Tag.${i + 1}.Value`, v],
        ] as Params,
    ),
  ];
}

/**
 * An EC2 Query call in `region`: `Action`, `Version` and `params` as a
 * form-encoded POST body. Returns the reply's root element's inner XML
 * (`<ActionResponse>`), whose children the caller reads with
 * `xmlChild`/`xmlItems`; a 2xx without that root throws a transient
 * `malformed_reply`. `secrets` are scrubbed from any error besides the
 * credentials (say, the encoded boot script).
 */
export async function ec2(
  ctx: AdapterContext,
  region: string,
  action: string,
  params: Params,
  secrets?: string[],
): Promise<string> {
  // Every EC2 host is built here: the region is checked whatever path it
  // came by (a catalog filter, a copy's source), before any signing.
  checkedRegion(region, `EC2 ${action}`);
  const body = new URLSearchParams([
    ["Action", action],
    ["Version", EC2_VERSION],
    ...params,
  ]).toString();
  const res = await signedSend(ctx, {
    url: endpointFor(ctx, `https://ec2.${region}.amazonaws.com/`),
    service: "ec2",
    region,
    headers: {
      "content-type": "application/x-www-form-urlencoded; charset=utf-8",
    },
    body,
    ...(secrets ? { secrets } : {}),
  });
  const text = await res.text();
  const root = xmlChild(text, `${action}Response`);
  // A 2xx without its root (a proxy's page, a changed shape) is not an
  // empty reply: read as one, a Describe would list nothing.
  if (root === undefined) throw malformedReply(`EC2 ${action}`);
  return root;
}

/** One page of an EC2 `Describe*` listing: its items under `setTag`, and `nextToken`. */
export async function ec2Page(
  ctx: AdapterContext,
  region: string,
  action: string,
  setTag: string,
  params: Params,
): Promise<{ items: string[]; cursor?: string }> {
  const doc = await ec2(ctx, region, action, params);
  const cursor = xmlChildText(doc, "nextToken");
  return {
    items: xmlItems(doc, setTag),
    ...(cursor ? { cursor } : {}),
  };
}

/** An awsJson1_1 API: its signing name, its host, and its `X-Amz-Target` prefix. */
export type JsonApi = {
  service: string;
  region: string;
  host: string;
  targetPrefix: string;
};

/**
 * An awsJson1_1 call: POST `/` with `X-Amz-Target: <prefix>.<operation>` and
 * a JSON body; returns the parsed reply.
 */
export async function awsJson(
  ctx: AdapterContext,
  api: JsonApi,
  operation: string,
  body: unknown,
): Promise<unknown> {
  const res = await signedSend(ctx, {
    url: endpointFor(ctx, `https://${api.host}/`),
    service: api.service,
    region: api.region,
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": `${api.targetPrefix}.${operation}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    // A 200 that isn't JSON (a proxy's page, a cut reply): what happened is
    // unknown, so it is an ambiguous outcome, never a raw SyntaxError.
    throw new ProviderCallError({
      status: 0,
      message: `${api.targetPrefix}.${operation} replied with a body that is not JSON`,
    });
  }
}

/** `ctx.endpoint` (tests) replaces the host; the path stays `/`. */
function endpointFor(ctx: AdapterContext, real: string): string {
  if (ctx.endpoint === undefined) return real;
  return new URL("/", ctx.endpoint).toString();
}
