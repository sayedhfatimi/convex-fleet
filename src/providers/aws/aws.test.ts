/**
 * The AWS adapter over a stub `fetch` that serves recorded replies and
 * asserts every request: POST, the endpoint, the EC2 `Action` and
 * `Version` (or the JSON `X-Amz-Target`), the SigV4 credential scope
 * (region and service named explicitly), the form parameters, and the
 * carrier tags on creates.
 *
 * Fixtures (test/fixtures/aws/), by source:
 * - Documented examples from the EC2 API Reference
 *   (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/), copied and
 *   extended only with elements the same reply documents (tagSet,
 *   clientToken, nextToken, keyPairId, createTime):
 *   runInstances.xml (RunInstances Example 15; its `<instanceType>`
 *   placeholder set to t3.small, clientToken and the carrier tagSet added),
 *   describeInstances.xml (Task 3), describeInstances.pending.xml (the
 *   RunInstances example's instance in a DescribeInstances reply),
 *   terminateInstances.xml, startInstances.xml, stopInstances.xml,
 *   rebootInstances.xml, allocateAddress.xml, describeAddresses.xml (+ tagSet),
 *   associateAddress.xml, createSecurityGroup.xml,
 *   describeSecurityGroups.xml (Example 1 + tagSet),
 *   describeSecurityGroups.new.xml (Example 3's egress on a fresh group),
 *   importKeyPair.xml, describeKeyPairs.xml (+ keyPairId, createTime, tagSet),
 *   deleteKeyPair.xml, createImage.xml, copyImage.xml, deregisterImage.xml,
 *   describeImages.xml (Example 1 + tagSet), describeRegions.xml (Example 3),
 *   terminateInstances.notFound.xml ("Example error response").
 * - Built from the documented response elements, where the reference gives
 *   no example reply (`requestId` + `return`): disassociateAddress.xml,
 *   releaseAddress.xml, authorizeSecurityGroup{Ingress,Egress}.xml,
 *   revokeSecurityGroup{Ingress,Egress}.xml, deleteSecurityGroup.xml,
 *   modifyInstanceAttribute.xml, createTags.xml, and the empty sets
 *   (describeInstances.empty.xml, describeAddresses.empty.xml,
 *   describeImages.empty.xml).
 * - Errors in the documented `<Response><Errors><Error>` shape with codes
 *   from the error-code table: runInstances.insufficientCapacity.xml,
 *   describeInstances.requestLimitExceeded.xml.
 * - UNVERIFIED (no documented example; element names from the
 *   InstanceTypeInfo / InstanceTypeOffering data types; prove in Task 19):
 *   describeInstanceTypes*.xml, describeInstanceTypeOfferings*.xml,
 *   describeImages.canonical.xml (Example 1's shape, Canonical's names).
 * - describeImages.deregistered.xml: describeImages.xml with `imageState`
 *   `deregistered` (a documented ImageState value).
 * - getAWSDefaultServiceQuota.json: the GetAWSDefaultServiceQuota response
 *   syntax (the same `Quota` object as GetServiceQuota).
 * - JSON: getServiceQuota*.json (the GetServiceQuota response syntax, Service
 *   Quotas API Reference; the NoSuchResourceException body shape is the
 *   awsJson1_1 `__type` convention, UNVERIFIED), getProducts.json (the
 *   GetProducts example, AWS Price List API Reference, with an EC2 instance
 *   product in place of its EBS one; the attribute filter set is UNVERIFIED).
 */

import { AwsV4Signer } from "aws4fetch";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import allocateAddress from "../../../test/fixtures/aws/allocateAddress.xml?raw";
import associateAddressAlready from "../../../test/fixtures/aws/associateAddress.alreadyAssociated.xml?raw";
import associateAddress from "../../../test/fixtures/aws/associateAddress.xml?raw";
import authorizeEgress from "../../../test/fixtures/aws/authorizeSecurityGroupEgress.xml?raw";
import authorizeIngress from "../../../test/fixtures/aws/authorizeSecurityGroupIngress.xml?raw";
import copyImage from "../../../test/fixtures/aws/copyImage.xml?raw";
import createImage from "../../../test/fixtures/aws/createImage.xml?raw";
import createSecurityGroup from "../../../test/fixtures/aws/createSecurityGroup.xml?raw";
import createTags from "../../../test/fixtures/aws/createTags.xml?raw";
import deleteKeyPair from "../../../test/fixtures/aws/deleteKeyPair.xml?raw";
import deleteSecurityGroup from "../../../test/fixtures/aws/deleteSecurityGroup.xml?raw";
import deregisterImage from "../../../test/fixtures/aws/deregisterImage.xml?raw";
import describeAddressesEmpty from "../../../test/fixtures/aws/describeAddresses.empty.xml?raw";
import describeAddresses from "../../../test/fixtures/aws/describeAddresses.xml?raw";
import describeImagesCanonical from "../../../test/fixtures/aws/describeImages.canonical.xml?raw";
import describeImagesDeregistered from "../../../test/fixtures/aws/describeImages.deregistered.xml?raw";
import describeImagesEmpty from "../../../test/fixtures/aws/describeImages.empty.xml?raw";
import describeImages from "../../../test/fixtures/aws/describeImages.xml?raw";
import describeInstancesEmpty from "../../../test/fixtures/aws/describeInstances.empty.xml?raw";
import describeInstancesPending from "../../../test/fixtures/aws/describeInstances.pending.xml?raw";
import describeInstancesThrottled from "../../../test/fixtures/aws/describeInstances.requestLimitExceeded.xml?raw";
import describeInstances from "../../../test/fixtures/aws/describeInstances.xml?raw";
import describeInstanceTypeOfferingsUsEast1 from "../../../test/fixtures/aws/describeInstanceTypeOfferings.usEast1.xml?raw";
import describeInstanceTypeOfferings from "../../../test/fixtures/aws/describeInstanceTypeOfferings.xml?raw";
import describeInstanceTypesPage from "../../../test/fixtures/aws/describeInstanceTypes.page.xml?raw";
import describeInstanceTypes from "../../../test/fixtures/aws/describeInstanceTypes.xml?raw";
import describeKeyPairs from "../../../test/fixtures/aws/describeKeyPairs.xml?raw";
import describeRegions from "../../../test/fixtures/aws/describeRegions.xml?raw";
import describeSecurityGroupsNew from "../../../test/fixtures/aws/describeSecurityGroups.new.xml?raw";
import describeSecurityGroups from "../../../test/fixtures/aws/describeSecurityGroups.xml?raw";
import disassociateAddress from "../../../test/fixtures/aws/disassociateAddress.xml?raw";
import getAwsDefaultServiceQuota from "../../../test/fixtures/aws/getAWSDefaultServiceQuota.json?raw";
import getProducts from "../../../test/fixtures/aws/getProducts.json?raw";
import getServiceQuotaEips from "../../../test/fixtures/aws/getServiceQuota.elasticIps.json?raw";
import getServiceQuota from "../../../test/fixtures/aws/getServiceQuota.json?raw";
import getServiceQuotaMissing from "../../../test/fixtures/aws/getServiceQuota.noSuchResource.json?raw";
import importKeyPair from "../../../test/fixtures/aws/importKeyPair.xml?raw";
import modifyInstanceAttribute from "../../../test/fixtures/aws/modifyInstanceAttribute.xml?raw";
import rebootInstances from "../../../test/fixtures/aws/rebootInstances.xml?raw";
import releaseAddress from "../../../test/fixtures/aws/releaseAddress.xml?raw";
import revokeEgress from "../../../test/fixtures/aws/revokeSecurityGroupEgress.xml?raw";
import revokeIngress from "../../../test/fixtures/aws/revokeSecurityGroupIngress.xml?raw";
import runInstancesCapacity from "../../../test/fixtures/aws/runInstances.insufficientCapacity.xml?raw";
import runInstances from "../../../test/fixtures/aws/runInstances.xml?raw";
import startInstances from "../../../test/fixtures/aws/startInstances.xml?raw";
import stopInstances from "../../../test/fixtures/aws/stopInstances.xml?raw";
import terminateInstancesNotFound from "../../../test/fixtures/aws/terminateInstances.notFound.xml?raw";
import terminateInstances from "../../../test/fixtures/aws/terminateInstances.xml?raw";
import { asRequest } from "../../../test/requests.js";
import {
  type ErrorClass,
  isProviderCallError,
  type ProviderHttpError,
} from "../../shared/classify.js";
import { MAY_BE_INCOMPLETE } from "../../shared/paging.js";
import type { FleetError } from "../../shared/types.js";
import { deleteOwned } from "../guard.js";
import type { AdapterContext, CreateServerInput } from "../types.js";
import { awsAdapter } from "./index.js";
import { ATTACH_POLL } from "./ips.js";

// ---------------------------------------------------------------------------
// The stub
// ---------------------------------------------------------------------------

const ENDPOINT = "https://aws.test";
const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const KEYS = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};
const OURS = { fleetId: "prod", token: "abcdefgh234567qz" };

type Reply = { status?: number; body: string };
type Expected = {
  /** EC2 Query `Action`, or the JSON `X-Amz-Target`. */
  action?: string;
  target?: string;
  region: string;
  service?: string;
  /** Form parameters (EC2) that must be present with these values. */
  params?: Record<string, string>;
  /** Form parameters that must be absent. */
  absent?: string[];
  /** The JSON body (Service Quotas, Pricing), compared whole. */
  json?: unknown;
  reply: Reply;
};
type Seen = {
  url: string;
  headers: Headers;
  body: string;
  params: Record<string, string>;
  json?: unknown;
};

/**
 * Every mismatch the stub finds, also thrown: a caller that swallows errors
 * (pricing is best effort) cannot hide one, because `afterEach` checks this.
 */
const problems: string[] = [];

function stub(expected: Expected[]) {
  const queue = [...expected];
  const seen: Seen[] = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      return await check(asRequest(input, init));
    } catch (e) {
      problems.push(e instanceof Error ? e.message : String(e));
      throw e;
    }
  }) as typeof fetch;
  async function check(req: Request): Promise<Response> {
    const next = queue.shift();
    if (next === undefined) throw new Error(`unexpected request ${req.url}`);
    if (req.method !== "POST") throw new Error(`method ${req.method}`);
    const auth = req.headers.get("authorization") ?? "";
    const service = next.service ?? "ec2";
    const scope = `Credential=AKIDEXAMPLE/20261210/${next.region}/${service}/aws4_request`;
    if (!auth.startsWith("AWS4-HMAC-SHA256 ") || !auth.includes(scope)) {
      throw new Error(`auth ${auth} lacks ${scope}`);
    }
    if (req.headers.get("x-amz-date") !== "20261210T120000Z") {
      throw new Error(`x-amz-date ${req.headers.get("x-amz-date")}`);
    }
    const text = await req.text();
    const s: Seen = {
      url: req.url,
      headers: req.headers,
      body: text,
      params: {},
    };
    if (next.target !== undefined) {
      if (req.headers.get("x-amz-target") !== next.target) {
        throw new Error(`target ${req.headers.get("x-amz-target")}`);
      }
      if (req.headers.get("content-type") !== "application/x-amz-json-1.1") {
        throw new Error(`content-type ${req.headers.get("content-type")}`);
      }
      s.json = JSON.parse(text);
      if (
        next.json !== undefined &&
        JSON.stringify(s.json) !== JSON.stringify(next.json)
      ) {
        throw new Error(`${next.target} body ${text}`);
      }
    } else {
      s.params = Object.fromEntries(new URLSearchParams(text));
      if (s.params.Action !== next.action) {
        throw new Error(`Action ${s.params.Action}, expected ${next.action}`);
      }
      if (s.params.Version !== "2016-11-15") {
        throw new Error(`Version ${s.params.Version}`);
      }
      for (const [k, v] of Object.entries(next.params ?? {})) {
        if (s.params[k] !== v) {
          throw new Error(`${next.action} ${k}=${s.params[k]}, expected ${v}`);
        }
      }
      for (const k of next.absent ?? []) {
        if (k in s.params) throw new Error(`${next.action} has ${k}`);
      }
    }
    seen.push(s);
    return new Response(next.reply.body, {
      status: next.reply.status ?? 200,
      headers: {
        "content-type": next.target ? "application/x-amz-json-1.1" : "text/xml",
      },
    });
  }
  return {
    seen,
    left: () => queue.length,
    ctx(over: Partial<AdapterContext> = {}): AdapterContext {
      return {
        credentials: KEYS,
        fetch: fetchStub,
        now: NOW,
        endpoint: ENDPOINT,
        warn: () => {},
        ...over,
      };
    },
  };
}

const ok = (body: string): Reply => ({ body });

/** The carrier tags of tag specification `n`, as the stub saw them. */
function tagsOf(params: Record<string, string>, n: number) {
  const out: Record<string, string> = {};
  for (let i = 1; params[`TagSpecification.${n}.Tag.${i}.Key`]; i++) {
    out[params[`TagSpecification.${n}.Tag.${i}.Key`] as string] = params[
      `TagSpecification.${n}.Tag.${i}.Value`
    ] as string;
  }
  return out;
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

const fleetCode = async (p: Promise<unknown>) =>
  ((await caught(p)) as FleetError).data.code;

const servers = awsAdapter.servers;
const ips = awsAdapter.reservedIps as NonNullable<
  typeof awsAdapter.reservedIps
>;
const firewalls = awsAdapter.firewalls as NonNullable<
  typeof awsAdapter.firewalls
>;
const keys = awsAdapter.sshKeys as NonNullable<typeof awsAdapter.sshKeys>;
const images = awsAdapter.images as NonNullable<typeof awsAdapter.images>;

const serverInput = (over: Partial<CreateServerInput> = {}) =>
  ({
    name: "web",
    location: "eu-west-1",
    serverType: "t3.small",
    image: "ami-beb0caec",
    bootScript: "#!/bin/sh\necho hi\n",
    firewallIds: ["sg-0a42d66a", "sg-1a2b3c4d"],
    sshKeys: { providerIds: ["deploy-cf-prod-abcdefgh234567qz"], inline: [] },
    ...OURS,
    ...over,
  }) satisfies CreateServerInput;

afterEach(() => {
  const found = problems.splice(0);
  expect(found).toEqual([]);
});

// ---------------------------------------------------------------------------
// Capabilities and classification
// ---------------------------------------------------------------------------

describe("capabilities", () => {
  test("are the audit's", () => {
    expect(awsAdapter.provider).toBe("aws");
    expect(awsAdapter.capabilities).toEqual({
      reservedIps: { attach: "afterReady", pinsLocation: true },
      scope: { firewall: "location", sshKey: "location" },
      firewalls: { attach: "atCreate", outbound: true, denyAllOutbound: true },
      sshKeys: "object",
      images: { regional: true, copy: "newObject", snapshotReboots: true },
      power: true,
      stock: false,
      quotas: true,
      prices: "bestEffort",
      bootScript: { encoding: "base64", maxBytes: 16384, gate: "none" },
      carriers: {
        server: "tags",
        reservedIp: "tags",
        firewall: "tags",
        sshKey: "tags",
        image: "tags",
      },
      failover: { capacity: true, quota: true },
    });
  });
});

describe("classify", () => {
  const table: [string, number, ErrorClass][] = [
    ["InsufficientInstanceCapacity", 400, "capacity"],
    ["InsufficientAddressCapacity", 400, "capacity"],
    ["Unsupported", 400, "capacity"],
    ["VcpuLimitExceeded", 400, "quota"],
    ["InstanceLimitExceeded", 400, "quota"],
    ["AddressLimitExceeded", 400, "quota"],
    ["SecurityGroupLimitExceeded", 400, "quota"],
    ["AuthFailure", 401, "credentials"],
    ["UnauthorizedOperation", 403, "credentials"],
    ["SignatureDoesNotMatch", 403, "credentials"],
    ["InvalidClientTokenId", 403, "credentials"],
    ["OptInRequired", 401, "credentials"],
    ["AccessDeniedException", 400, "credentials"],
    ["RequestExpired", 400, "credentials"],
    ["ExpiredToken", 400, "credentials"],
    ["ExpiredTokenException", 400, "credentials"],
    ["UnrecognizedClientException", 400, "credentials"],
    ["InvalidSignatureException", 400, "credentials"],
    ["IncorrectInstanceState", 400, "busy"],
    ["DependencyViolation", 400, "busy"],
    ["InvalidIPAddress.InUse", 400, "busy"],
    // A server-class code: the code wins over the 503.
    ["RequestLimitExceeded", 503, "rateLimited"],
    ["TooManyRequestsException", 400, "rateLimited"],
    ["ThrottlingException", 400, "rateLimited"],
    ["InvalidInstanceID.NotFound", 400, "notFound"],
    ["InvalidAllocationID.NotFound", 400, "notFound"],
    ["InvalidAssociationID.NotFound", 400, "notFound"],
    ["InvalidAddress.NotFound", 400, "notFound"],
    ["InvalidGroup.NotFound", 400, "notFound"],
    ["InvalidKeyPair.NotFound", 400, "notFound"],
    ["InvalidAMIID.NotFound", 400, "notFound"],
    ["NoSuchResourceException", 400, "notFound"],
    // Not mapped: the status decides.
    ["InvalidParameterValue", 400, "validation"],
    ["InvalidGroup.Duplicate", 400, "validation"],
    ["InternalError", 500, "transient"],
    ["constructor", 400, "validation"],
    ["toString", 400, "validation"],
  ];
  test.each(table)("%s (%i) is %s", (code, status, cls) => {
    expect(awsAdapter.classify({ status, code, message: "m" })).toBe(cls);
  });

  test("no code falls back to the status", () => {
    expect(awsAdapter.classify({ status: 0, message: "no reply" })).toBe(
      "transient",
    );
    expect(awsAdapter.classify({ status: 403, message: "m" })).toBe(
      "credentials",
    );
  });

  test("an EC2 error body is read as <Response><Errors><Error>", async () => {
    const s = stub([
      {
        action: "RunInstances",
        region: "eu-west-1",
        reply: { status: 400, body: runInstancesCapacity },
      },
    ]);
    const e = (await caught(
      servers.create(s.ctx(), serverInput()),
    )) as ProviderHttpError;
    expect(isProviderCallError(e)).toBe(true);
    expect(e.code).toBe("InsufficientInstanceCapacity");
    expect(e.message).toBe(
      "There is not enough capacity to fulfill your request.",
    );
    expect(awsAdapter.classify(e)).toBe("capacity");
  });

  test("a throttled 503 is rateLimited, not transient", async () => {
    const s = stub([
      {
        action: "DescribeInstances",
        region: "eu-west-1",
        reply: { status: 503, body: describeInstancesThrottled },
      },
    ]);
    const e = (await caught(
      servers.list(s.ctx(), { location: "eu-west-1" }),
    )) as ProviderHttpError;
    expect(e.status).toBe(503);
    expect(awsAdapter.classify(e)).toBe("rateLimited");
  });

  test("a JSON error's __type is the code", async () => {
    const s = stub([
      {
        target: "ServiceQuotasV20190624.GetServiceQuota",
        region: "eu-west-1",
        service: "servicequotas",
        reply: { status: 400, body: getServiceQuotaMissing },
      },
      {
        // No applied value: the AWS default is read instead.
        target: "ServiceQuotasV20190624.GetAWSDefaultServiceQuota",
        region: "eu-west-1",
        service: "servicequotas",
        json: { ServiceCode: "ec2", QuotaCode: "L-1216C47A" },
        reply: ok(getAwsDefaultServiceQuota),
      },
      {
        target: "ServiceQuotasV20190624.GetServiceQuota",
        region: "eu-west-1",
        service: "servicequotas",
        reply: ok(getServiceQuotaEips),
      },
    ]);
    const quotas = await awsAdapter.catalog.quotas?.(s.ctx(), "eu-west-1");
    expect(quotas).toEqual([
      { name: "onDemandStandardVcpus", limit: 5 },
      { name: "elasticIps", limit: 5 },
    ]);
  });

  test("a quota with neither an applied nor a default value is left out, with a warning", async () => {
    const missing = {
      region: "eu-west-1",
      service: "servicequotas",
      reply: { status: 400, body: getServiceQuotaMissing },
    };
    const s = stub([
      { target: "ServiceQuotasV20190624.GetServiceQuota", ...missing },
      {
        target: "ServiceQuotasV20190624.GetAWSDefaultServiceQuota",
        ...missing,
      },
      {
        target: "ServiceQuotasV20190624.GetServiceQuota",
        region: "eu-west-1",
        service: "servicequotas",
        reply: ok(getServiceQuotaEips),
      },
    ]);
    const warn = vi.fn();
    expect(
      await awsAdapter.catalog.quotas?.(s.ctx({ warn }), "eu-west-1"),
    ).toEqual([{ name: "elasticIps", limit: 5 }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("L-1216C47A"));
  });

  test("Service Quotas access denied: no quotas, a warning, not a credentials failure", async () => {
    const s = stub([
      {
        target: "ServiceQuotasV20190624.GetServiceQuota",
        region: "eu-west-1",
        service: "servicequotas",
        reply: {
          status: 400,
          body: '{"__type":"AccessDeniedException","Message":"not authorized to perform servicequotas:GetServiceQuota"}',
        },
      },
    ]);
    const warn = vi.fn();
    expect(
      await awsAdapter.catalog.quotas?.(s.ctx({ warn }), "eu-west-1"),
    ).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("denied"));
    expect(s.left()).toBe(0);
  });

  test("a non-JSON 200 from a JSON API is an ambiguous reply (status 0)", async () => {
    const s = stub([
      {
        target: "ServiceQuotasV20190624.GetServiceQuota",
        region: "eu-west-1",
        service: "servicequotas",
        reply: ok("<html>gateway</html>"),
      },
    ]);
    const e = (await caught(
      awsAdapter.catalog.quotas?.(s.ctx(), "eu-west-1") as Promise<unknown>,
    )) as ProviderHttpError;
    expect(isProviderCallError(e)).toBe(true);
    expect(e.status).toBe(0);
    expect(awsAdapter.classify(e)).toBe("transient");
  });
});

// ---------------------------------------------------------------------------
// Signing and endpoints
// ---------------------------------------------------------------------------

describe("signing", () => {
  test("the real hosts, by service and region, when no endpoint is set", async () => {
    const urls: string[] = [];
    const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = asRequest(input, init);
      const url = req.url;
      urls.push(url);
      if (url.includes("servicequotas")) return new Response(getServiceQuota);
      if (url.includes("pricing")) return new Response(getProducts);
      if ((await req.text()).includes("Offerings")) {
        return new Response(describeInstanceTypeOfferings);
      }
      if (url.includes("us-east-1")) return new Response(describeInstanceTypes);
      return new Response(describeInstancesEmpty);
    }) as typeof fetch;
    const ctx: AdapterContext = {
      credentials: KEYS,
      fetch: fetchStub,
      now: NOW,
      warn: () => {},
    };
    await servers.list(ctx, { location: "ap-south-1" });
    await awsAdapter.catalog.quotas?.(ctx, "ap-south-1");
    await awsAdapter.catalog.types(ctx, {
      types: ["c7i.large"],
      locations: ["eu-west-1"],
    });
    expect(urls).toEqual([
      "https://ec2.ap-south-1.amazonaws.com/",
      "https://servicequotas.ap-south-1.amazonaws.com/",
      "https://servicequotas.ap-south-1.amazonaws.com/",
      "https://ec2.us-east-1.amazonaws.com/",
      "https://ec2.eu-west-1.amazonaws.com/",
      // One Price List call per type offered (c7g.large, c7i.large).
      "https://api.pricing.us-east-1.amazonaws.com/",
      "https://api.pricing.us-east-1.amazonaws.com/",
    ]);
  });

  test("a session token is sent, and never appears in an error", async () => {
    const s = stub([
      {
        action: "DescribeInstances",
        region: "eu-west-1",
        reply: {
          status: 400,
          body: "<Response><Errors><Error><Code>AuthFailure</Code><Message>bad SESSIONTOKENVALUE</Message></Error></Errors></Response>",
        },
      },
    ]);
    const e = (await caught(
      servers.get(
        s.ctx({ credentials: { ...KEYS, sessionToken: "SESSIONTOKENVALUE" } }),
        "i-1",
        "eu-west-1",
      ),
    )) as ProviderHttpError;
    expect(s.seen[0]?.headers.get("x-amz-security-token")).toBe(
      "SESSIONTOKENVALUE",
    );
    expect(e.message).not.toContain("SESSIONTOKENVALUE");
    expect(awsAdapter.classify(e)).toBe("credentials");
  });

  test("the signature matches an independent signer over the exact body (form and JSON, with a session token)", async () => {
    const creds = { ...KEYS, sessionToken: "SESSIONTOKENVALUE" };
    const s = stub([
      {
        action: "DescribeInstances",
        region: "eu-west-1",
        reply: ok(describeInstancesEmpty),
      },
      {
        target: "ServiceQuotasV20190624.GetServiceQuota",
        region: "eu-west-1",
        service: "servicequotas",
        reply: ok(getServiceQuota),
      },
      {
        target: "ServiceQuotasV20190624.GetServiceQuota",
        region: "eu-west-1",
        service: "servicequotas",
        reply: ok(getServiceQuotaEips),
      },
    ]);
    const ctx = s.ctx({ credentials: creds });
    await servers.list(ctx, { location: "eu-west-1" });
    await awsAdapter.catalog.quotas?.(ctx, "eu-west-1");

    const formBody =
      "Action=DescribeInstances&Version=2016-11-15" +
      "&Filter.1.Name=instance-state-name&Filter.1.Value.1=pending" +
      "&Filter.1.Value.2=running&Filter.1.Value.3=shutting-down" +
      "&Filter.1.Value.4=stopping&Filter.1.Value.5=stopped&MaxResults=100";
    const jsonBody = '{"ServiceCode":"ec2","QuotaCode":"L-1216C47A"}';
    const expected: {
      body: string;
      service: string;
      headers: Record<string, string>;
    }[] = [
      {
        body: formBody,
        service: "ec2",
        headers: {
          "content-type": "application/x-www-form-urlencoded; charset=utf-8",
        },
      },
      {
        body: jsonBody,
        service: "servicequotas",
        headers: {
          "content-type": "application/x-amz-json-1.1",
          "x-amz-target": "ServiceQuotasV20190624.GetServiceQuota",
        },
      },
    ];
    for (const [n, e] of expected.entries()) {
      const seen = s.seen[n];
      expect(seen?.body).toBe(e.body);
      const independent = await new AwsV4Signer({
        method: "POST",
        url: `${ENDPOINT}/`,
        headers: e.headers,
        body: e.body,
        ...creds,
        service: e.service,
        region: "eu-west-1",
        datetime: "20261210T120000Z",
      }).sign();
      const auth = seen?.headers.get("authorization") ?? "";
      expect(auth).toBe(independent.headers.get("authorization"));
      expect(auth).toMatch(/SignedHeaders=[^,]*x-amz-security-token/);
    }
  });

  test("a token credential is refused before any request", async () => {
    const s = stub([]);
    expect(
      await fleetCode(
        servers.list(s.ctx({ credentials: { token: "t" } }), {
          location: "eu-west-1",
        }),
      ),
    ).toBe("CREDENTIALS");
  });

  test("a region-scoped call without a location is refused", async () => {
    const s = stub([]);
    expect(await fleetCode(servers.list(s.ctx(), {}))).toBe("VALIDATION");
    expect(await fleetCode(servers.findByToken(s.ctx(), OURS.token))).toBe(
      "VALIDATION",
    );
    expect(await fleetCode(ips.get(s.ctx(), "eipalloc-1"))).toBe("VALIDATION");
    expect(s.left()).toBe(0);
  });

  /** A fetch that records every URL, on the real hosts (no endpoint override). */
  function realHosts() {
    const urls: string[] = [];
    const ctx: AdapterContext = {
      credentials: { ...KEYS, sessionToken: "SESSIONTOKENVALUE" },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        urls.push(asRequest(input, init).url);
        return new Response(describeInstancesEmpty);
      }) as typeof fetch,
      now: NOW,
      warn: () => {},
    };
    return { urls, ctx };
  }

  const NOT_REGIONS = [
    "evil.example/x?",
    "evil.example",
    "eu-west-1.evil.example",
    "eu-west-1/",
    "eu-west-1#",
    "EU-WEST-1",
    "eu-west",
    "eu-west-1 ",
    "eu-west-1@x",
    "eu-west-1%2F",
  ];

  test.each(NOT_REGIONS)(
    "aws refuses a location that isn't a region before any request (%s)",
    async (bad) => {
      const { urls, ctx } = realHosts();
      const calls: (() => Promise<unknown>)[] = [
        () => servers.create(ctx, serverInput({ location: bad })),
        () => servers.list(ctx, { location: bad }),
        () => servers.get(ctx, "i-1", bad),
        () => servers.delete(ctx, "i-1", bad),
        () => ips.create(ctx, { location: bad, name: "ip", ...OURS }),
        () => firewalls.get(ctx, "sg-1", bad),
        () => keys.get(ctx, "k", bad),
        () => images.get(ctx, "ami-1", bad),
        () =>
          images.copy?.(ctx, {
            imageId: "ami-1",
            from: bad,
            to: "eu-west-1",
            name: "copy",
            ...OURS,
          }) as Promise<unknown>,
        () =>
          images.copy?.(ctx, {
            imageId: "ami-1",
            from: "eu-west-1",
            to: bad,
            name: "copy",
            ...OURS,
          }) as Promise<unknown>,
        // The catalog's location filter is never run through the adapter's
        // location check; it is refused before the home-region spec call.
        () =>
          awsAdapter.catalog.types(ctx, {
            types: ["t3.small"],
            locations: [bad],
          }),
      ];
      for (const call of calls) {
        expect(await fleetCode(call())).toBe("VALIDATION");
      }
      expect(urls).toEqual([]);
    },
  );

  test.each(NOT_REGIONS)(
    "aws quotas refuse a location that isn't a region before any request (%s)",
    async (bad) => {
      const { urls, ctx } = realHosts();
      expect(
        await fleetCode(
          awsAdapter.catalog.quotas?.(ctx, bad) as Promise<unknown>,
        ),
      ).toBe("VALIDATION");
      expect(urls).toEqual([]);
    },
  );

  test.each(["eu-west-1", "us-gov-west-1", "ap-southeast-5", "il-central-1"])(
    "a real region (%s) still reaches its own host",
    async (region) => {
      const { urls, ctx } = realHosts();
      await servers.list(ctx, { location: region });
      expect(urls).toEqual([`https://ec2.${region}.amazonaws.com/`]);
    },
  );
});

// ---------------------------------------------------------------------------
// Servers
// ---------------------------------------------------------------------------

describe("servers", () => {
  test("create sends RunInstances with the token as ClientToken and the carrier tags", async () => {
    const s = stub([
      {
        action: "RunInstances",
        region: "eu-west-1",
        params: {
          ImageId: "ami-beb0caec",
          InstanceType: "t3.small",
          MinCount: "1",
          MaxCount: "1",
          ClientToken: OURS.token,
          KeyName: "deploy-cf-prod-abcdefgh234567qz",
          "SecurityGroupId.1": "sg-0a42d66a",
          "SecurityGroupId.2": "sg-1a2b3c4d",
          UserData: btoa("#!/bin/sh\necho hi\n"),
          // IMDSv2 only, one hop: a bridged container can't read user data.
          "MetadataOptions.HttpTokens": "required",
          "MetadataOptions.HttpPutResponseHopLimit": "1",
          "MetadataOptions.HttpEndpoint": "enabled",
          "TagSpecification.1.ResourceType": "instance",
          "TagSpecification.2.ResourceType": "volume",
        },
        reply: ok(runInstances),
      },
    ]);
    const server = await servers.create(s.ctx(), serverInput());
    const p = s.seen[0]?.params ?? {};
    expect(tagsOf(p, 1)).toEqual({
      Name: "web",
      "convex-fleet/fleet": "prod",
      "convex-fleet/token": OURS.token,
    });
    expect(tagsOf(p, 2)).toEqual({
      "convex-fleet/fleet": "prod",
      "convex-fleet/token": OURS.token,
    });
    expect(server).toMatchObject({
      providerId: "i-05e4d39f17ac88e74",
      name: "web",
      location: "eu-west-1",
      serverType: "t3.small",
      state: "pending",
      carrier: OURS,
      createdAt: Date.parse("2026-01-07T12:19:54.000Z"),
    });
    expect(server.ipv4).toBeUndefined();
  });

  describe("instance metadata options", () => {
    const metadata = (
      tokens: string,
      hopLimit: string,
    ): Record<string, string> => ({
      "MetadataOptions.HttpTokens": tokens,
      "MetadataOptions.HttpPutResponseHopLimit": hopLimit,
      "MetadataOptions.HttpEndpoint": "enabled",
    });
    const sent = async (
      account: AdapterContext["account"],
      expected: Record<string, string>,
    ) => {
      const s = stub([
        {
          action: "RunInstances",
          region: "eu-west-1",
          params: expected,
          absent: [
            "MetadataOptions.HttpProtocolIpv6",
            "MetadataOptions.InstanceMetadataTags",
          ],
          reply: ok(runInstances),
        },
      ]);
      await servers.create(
        s.ctx(account === undefined ? {} : { account }),
        serverInput(),
      );
      expect(s.left()).toBe(0);
    };

    test("the defaults, whatever the account declares of them", async () => {
      // No account in the context (a hand-built one), none declared, and
      // empty options all send the defaults.
      await sent(undefined, metadata("required", "1"));
      await sent({ id: "a", provider: "aws" }, metadata("required", "1"));
      await sent(
        { id: "a", provider: "aws", aws: {} },
        metadata("required", "1"),
      );
      await sent(
        { id: "a", provider: "aws", aws: { metadata: {} } },
        metadata("required", "1"),
      );
    });

    test("each field the account sets replaces only its own default", async () => {
      await sent(
        { id: "a", provider: "aws", aws: { metadata: { tokens: "optional" } } },
        metadata("optional", "1"),
      );
      await sent(
        { id: "a", provider: "aws", aws: { metadata: { hopLimit: 2 } } },
        metadata("required", "2"),
      );
      await sent(
        {
          id: "a",
          provider: "aws",
          aws: { metadata: { tokens: "optional", hopLimit: 64 } },
        },
        metadata("optional", "64"),
      );
    });

    test("a launch IMDSv2 enforcement refuses is validation, and doesn't fail over", async () => {
      const s = stub([
        {
          action: "RunInstances",
          region: "eu-west-1",
          reply: {
            status: 400,
            body: "<Response><Errors><Error><Code>UnsupportedOperation</Code><Message>You can't launch instances with IMDSv1 because httpTokensEnforced is enabled for this account. Either launch the instance with httpTokens=required or contact your account owner to disable httpTokensEnforced using the ModifyInstanceMetadataDefaults API or the account settings in the EC2 console.</Message></Error></Errors></Response>",
          },
        },
      ]);
      const e = (await caught(
        servers.create(
          s.ctx({
            account: {
              id: "a",
              provider: "aws",
              aws: { metadata: { tokens: "optional" } },
            },
          }),
          serverInput(),
        ),
      )) as ProviderHttpError;
      expect(e.code).toBe("UnsupportedOperation");
      expect(awsAdapter.classify(e)).toBe("validation");
    });
  });

  test("no boot script, no keys, no firewalls: those parameters are absent", async () => {
    const s = stub([
      {
        action: "RunInstances",
        region: "eu-west-1",
        absent: ["UserData", "KeyName", "SecurityGroupId.1"],
        reply: ok(runInstances),
      },
    ]);
    const { bootScript: _, ...noScript } = serverInput({
      firewallIds: [],
      sshKeys: { providerIds: [], inline: [] },
    });
    await servers.create(s.ctx(), noScript);
    expect(s.left()).toBe(0);
  });

  test("the boot script is refused above 16 KB, before any request", async () => {
    const s = stub([]);
    const e = (await caught(
      servers.create(s.ctx(), serverInput({ bootScript: "x".repeat(16385) })),
    )) as FleetError;
    expect(e.data.code).toBe("BOOT_SCRIPT_TOO_LARGE");
    expect(s.seen).toHaveLength(0);
  });

  test("exactly 16 KB is accepted, base64-encoded", async () => {
    const script = "y".repeat(16384);
    const s = stub([
      {
        action: "RunInstances",
        region: "eu-west-1",
        params: { UserData: btoa(script) },
        reply: ok(runInstances),
      },
    ]);
    await servers.create(s.ctx(), serverInput({ bootScript: script }));
    expect(s.left()).toBe(0);
  });

  test("the boot script is scrubbed from a provider error", async () => {
    const script = "#!/bin/sh\nexport SECRET=hunter2hunter2\n";
    const s = stub([
      {
        action: "RunInstances",
        region: "eu-west-1",
        reply: {
          status: 400,
          body: `<Response><Errors><Error><Code>InvalidParameterValue</Code><Message>bad user data ${btoa(script)}</Message></Error></Errors></Response>`,
        },
      },
    ]);
    const e = (await caught(
      servers.create(s.ctx(), serverInput({ bootScript: script })),
    )) as ProviderHttpError;
    expect(e.message).not.toContain(btoa(script));
  });

  test("what the adapter does not declare is refused before any request", async () => {
    const s = stub([]);
    const ip = {
      providerId: "eipalloc-1",
      ip: "198.51.100.1",
      location: "eu-west-1",
      carrier: OURS,
    };
    expect(
      await fleetCode(servers.create(s.ctx(), serverInput({ reservedIp: ip }))),
    ).toBe("CAPABILITY");
    expect(
      await fleetCode(
        servers.create(
          s.ctx(),
          serverInput({
            sshKeys: { providerIds: [], inline: ["ssh-ed25519 A"] },
          }),
        ),
      ),
    ).toBe("CAPABILITY");
    // EC2 takes one key pair at launch.
    expect(
      await fleetCode(
        servers.create(
          s.ctx(),
          serverInput({ sshKeys: { providerIds: ["a", "b"], inline: [] } }),
        ),
      ),
    ).toBe("VALIDATION");
    expect(
      await fleetCode(servers.create(s.ctx(), serverInput({ token: "short" }))),
    ).toBe("VALIDATION");
    expect(s.seen).toHaveLength(0);
  });

  test("findByToken filters on the token tag and finds it", async () => {
    const s = stub([
      {
        action: "DescribeInstances",
        region: "eu-west-1",
        params: {
          "Filter.1.Name": "tag:convex-fleet/token",
          "Filter.1.Value.1": OURS.token,
        },
        reply: ok(describeInstances),
      },
    ]);
    const found = await servers.findByToken(s.ctx(), OURS.token, "eu-west-1");
    expect(found).toMatchObject({
      providerId: "i-1234567890abcdef0",
      name: "Server_1",
      state: "running",
      ipv4: "54.194.252.215",
      ipv6: "2001:db6:1234:5678::1",
      serverType: "t2.micro",
      carrier: OURS,
      labels: {
        Name: "Server_1",
        "convex-fleet/fleet": "prod",
        "convex-fleet/token": OURS.token,
      },
    });
  });

  test("findByToken checks the token itself, not only the provider's filter", async () => {
    const other = "zzzzzzzz234567qz";
    const s = stub([
      ...(
        [
          "DescribeInstances",
          "DescribeAddresses",
          "DescribeSecurityGroups",
          "DescribeKeyPairs",
          "DescribeImages",
        ] as const
      ).map((action) => ({
        action,
        region: "eu-west-1",
        params: { "Filter.1.Value.1": other },
        reply: ok(
          {
            DescribeInstances: describeInstances,
            DescribeAddresses: describeAddresses,
            DescribeSecurityGroups: describeSecurityGroups,
            DescribeKeyPairs: describeKeyPairs,
            DescribeImages: describeImages,
          }[action],
        ),
      })),
    ]);
    // Each fixture carries OURS.token: a reply that ignored the filter.
    expect(await servers.findByToken(s.ctx(), other, "eu-west-1")).toBeNull();
    expect(await ips.findByToken(s.ctx(), other, "eu-west-1")).toBeNull();
    expect(await firewalls.findByToken(s.ctx(), other, "eu-west-1")).toBeNull();
    expect(await keys.findByToken(s.ctx(), other, "eu-west-1")).toBeNull();
    expect(await images.findByToken(s.ctx(), other, "eu-west-1")).toBeNull();
    expect(s.left()).toBe(0);
  });

  test("findByToken: none is null", async () => {
    const s = stub([
      {
        action: "DescribeInstances",
        region: "eu-west-1",
        reply: ok(describeInstancesEmpty),
      },
    ]);
    expect(
      await servers.findByToken(s.ctx(), OURS.token, "eu-west-1"),
    ).toBeNull();
  });

  test("list reads every reservation and passes the cursor through", async () => {
    const s = stub([
      {
        action: "DescribeInstances",
        region: "eu-west-1",
        params: { NextToken: "tok-1", MaxResults: "100" },
        reply: ok(describeInstances),
      },
    ]);
    const page = await servers.list(s.ctx(), {
      location: "eu-west-1",
      cursor: "tok-1",
    });
    expect(page.cursor).toBeUndefined();
    expect(
      page.items.map((i) => [i.providerId, i.state, i.carrier?.fleetId]),
    ).toEqual([
      ["i-1234567890abcdef0", "running", "prod"],
      ["i-0598c7d356eba48d7", "off", undefined],
    ]);
  });

  // Found live (Task 19): CreateImage on a `stopping` instance is refused
  // ("Instance is not in state 'running' or 'stopped'"), so `stopping` is
  // not yet `off`; only `stopped` is.
  test("a stopping instance is not off yet; a stopped one is", async () => {
    const stopping = describeInstancesPending
      .replace("<code>0</code>", "<code>64</code>")
      .replace("<name>pending</name>", "<name>stopping</name>");
    const stopped = describeInstancesPending
      .replace("<code>0</code>", "<code>80</code>")
      .replace("<name>pending</name>", "<name>stopped</name>");
    expect(stopping).toContain("<name>stopping</name>");
    const s = stub([
      { action: "DescribeInstances", region: "eu-west-1", reply: ok(stopping) },
      { action: "DescribeInstances", region: "eu-west-1", reply: ok(stopped) },
    ]);
    const id = "i-05e4d39f17ac88e74";
    expect((await servers.get(s.ctx(), id, "eu-west-1"))?.state).toBe("other");
    expect((await servers.get(s.ctx(), id, "eu-west-1"))?.state).toBe("off");
  });

  test("get: InvalidInstanceID.NotFound is null", async () => {
    const s = stub([
      {
        action: "DescribeInstances",
        region: "eu-west-1",
        params: { "InstanceId.1": "i-1a2b3c4d" },
        reply: { status: 400, body: terminateInstancesNotFound },
      },
    ]);
    expect(await servers.get(s.ctx(), "i-1a2b3c4d", "eu-west-1")).toBeNull();
  });

  test("delete terminates", async () => {
    const s = stub([
      {
        action: "TerminateInstances",
        region: "eu-west-1",
        params: { "InstanceId.1": "i-1234567890abcdef0" },
        reply: ok(terminateInstances),
      },
    ]);
    await servers.delete(s.ctx(), "i-1234567890abcdef0", "eu-west-1");
    expect(s.left()).toBe(0);
  });

  test("deleteOwned refuses another fleet's server and sends no terminate", async () => {
    const s = stub([
      {
        action: "DescribeInstances",
        region: "eu-west-1",
        params: { "InstanceId.1": "i-1234567890abcdef0" },
        reply: ok(describeInstances),
      },
    ]);
    const e = (await caught(
      deleteOwned(awsAdapter, "server", s.ctx(), {
        id: "i-1234567890abcdef0",
        location: "eu-west-1",
        fleetId: "dev",
      }),
    )) as FleetError;
    expect(e.data.code).toBe("FOREIGN");
    expect(s.seen.map((x) => x.params.Action)).toEqual(["DescribeInstances"]);
  });

  test("deleteOwned deletes our own server", async () => {
    const s = stub([
      {
        action: "DescribeInstances",
        region: "eu-west-1",
        reply: ok(describeInstances),
      },
      {
        action: "TerminateInstances",
        region: "eu-west-1",
        reply: ok(terminateInstances),
      },
    ]);
    await expect(
      deleteOwned(awsAdapter, "server", s.ctx(), {
        id: "i-1234567890abcdef0",
        location: "eu-west-1",
        fleetId: "prod",
      }),
    ).resolves.toBe("deleted");
  });

  test("power on, off and reboot", async () => {
    const s = stub([
      {
        action: "StartInstances",
        region: "eu-west-1",
        params: { "InstanceId.1": "i-1234567890abcdef0" },
        reply: ok(startInstances),
      },
      {
        action: "StopInstances",
        region: "eu-west-1",
        params: { "InstanceId.1": "i-1234567890abcdef0" },
        reply: ok(stopInstances),
      },
      {
        action: "RebootInstances",
        region: "eu-west-1",
        params: { "InstanceId.1": "i-1234567890abcdef0" },
        reply: ok(rebootInstances),
      },
    ]);
    for (const action of ["on", "off", "reboot"] as const) {
      await servers.power?.(
        s.ctx(),
        "i-1234567890abcdef0",
        action,
        "eu-west-1",
      );
    }
    expect(s.left()).toBe(0);
  });

  test("setCarrier tags the instance in place", async () => {
    const s = stub([
      {
        action: "CreateTags",
        region: "eu-west-1",
        params: {
          "ResourceId.1": "i-1234567890abcdef0",
          "Tag.1.Key": "convex-fleet/fleet",
          "Tag.1.Value": "prod",
          "Tag.2.Key": "convex-fleet/token",
          "Tag.2.Value": OURS.token,
        },
        reply: ok(createTags),
      },
    ]);
    await servers.setCarrier?.(
      s.ctx(),
      "i-1234567890abcdef0",
      "prod",
      OURS.token,
      "eu-west-1",
    );
    expect(s.left()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Reserved IPs (Elastic IPs)
// ---------------------------------------------------------------------------

describe("reserved IPs", () => {
  const delay = ATTACH_POLL.delayMs;
  beforeAll(() => {
    ATTACH_POLL.delayMs = 0;
  });
  afterAll(() => {
    ATTACH_POLL.delayMs = delay;
  });

  test("create allocates a VPC address tagged at create", async () => {
    const s = stub([
      {
        action: "AllocateAddress",
        region: "eu-west-1",
        params: {
          Domain: "vpc",
          "TagSpecification.1.ResourceType": "elastic-ip",
        },
        reply: ok(allocateAddress),
      },
    ]);
    const ip = await ips.create(s.ctx(), {
      name: "edge",
      location: "eu-west-1",
      ...OURS,
    });
    expect(tagsOf(s.seen[0]?.params ?? {}, 1)).toEqual({
      Name: "edge",
      "convex-fleet/fleet": "prod",
      "convex-fleet/token": OURS.token,
    });
    expect(ip).toEqual({
      providerId: "eipalloc-5723d13e",
      ip: "198.51.100.1",
      location: "eu-west-1",
      carrier: OURS,
      labels: {
        Name: "edge",
        "convex-fleet/fleet": "prod",
        "convex-fleet/token": OURS.token,
      },
    });
  });

  test("findByToken filters DescribeAddresses on the token tag", async () => {
    const s = stub([
      {
        action: "DescribeAddresses",
        region: "eu-west-1",
        params: {
          "Filter.1.Name": "tag:convex-fleet/token",
          "Filter.1.Value.1": OURS.token,
        },
        reply: ok(describeAddresses),
      },
    ]);
    expect(await ips.findByToken(s.ctx(), OURS.token, "eu-west-1")).toEqual({
      providerId: "eipalloc-08229861",
      ip: "203.0.113.41",
      location: "eu-west-1",
      serverId: "i-0598c7d356eba48d7",
      carrier: OURS,
      labels: {
        "convex-fleet/fleet": "prod",
        "convex-fleet/token": OURS.token,
      },
    });
  });

  test("list is one unpaginated page", async () => {
    const s = stub([
      {
        action: "DescribeAddresses",
        region: "eu-west-1",
        absent: ["MaxResults", "NextToken"],
        reply: ok(describeAddresses),
      },
    ]);
    const page = await ips.list(s.ctx(), { location: "eu-west-1" });
    expect(page.items).toHaveLength(1);
    expect(page.cursor).toBeUndefined();
  });

  test("get of a missing address is null", async () => {
    const s = stub([
      {
        action: "DescribeAddresses",
        region: "eu-west-1",
        params: { "AllocationId.1": "eipalloc-0" },
        reply: ok(describeAddressesEmpty),
      },
    ]);
    expect(await ips.get(s.ctx(), "eipalloc-0", "eu-west-1")).toBeNull();
  });

  test("deleteOwned refuses another fleet's address and sends no release", async () => {
    const s = stub([
      {
        action: "DescribeAddresses",
        region: "eu-west-1",
        reply: ok(describeAddresses),
      },
    ]);
    expect(
      await fleetCode(
        deleteOwned(awsAdapter, "reservedIp", s.ctx(), {
          id: "eipalloc-08229861",
          location: "eu-west-1",
          fleetId: "dev",
        }),
      ),
    ).toBe("FOREIGN");
    expect(s.seen.map((x) => x.params.Action)).toEqual(["DescribeAddresses"]);
  });

  test("delete releases", async () => {
    const s = stub([
      {
        action: "ReleaseAddress",
        region: "eu-west-1",
        params: { AllocationId: "eipalloc-08229861" },
        reply: ok(releaseAddress),
      },
    ]);
    await ips.delete(s.ctx(), "eipalloc-08229861", "eu-west-1");
    expect(s.left()).toBe(0);
  });

  test("attach associates once the instance has left pending", async () => {
    const s = stub([
      {
        // Not yet visible (eventual consistency): still pending.
        action: "DescribeInstances",
        region: "eu-west-1",
        params: { "InstanceId.1": "i-1234567890abcdef0" },
        reply: { status: 400, body: terminateInstancesNotFound },
      },
      {
        action: "DescribeInstances",
        region: "eu-west-1",
        reply: ok(describeInstances),
      },
      {
        action: "AssociateAddress",
        region: "eu-west-1",
        params: {
          AllocationId: "eipalloc-5723d13e",
          InstanceId: "i-1234567890abcdef0",
          AllowReassociation: "false",
        },
        reply: ok(associateAddress),
      },
    ]);
    await ips.attach?.(
      s.ctx(),
      "eipalloc-5723d13e",
      "i-1234567890abcdef0",
      "eu-west-1",
    );
    expect(s.left()).toBe(0);
  });

  // Recorded live (Task 19): re-associating an Elastic IP right after its
  // instance's terminate is refused `Resource.AlreadyAssociated` for about
  // 25 s, until the old association is released. While the holder is
  // shutting down or gone that refusal is busy (the attach is retried);
  // a live holder's stands.
  const rebind = (holderState: string) => {
    const holder = describeInstancesPending
      .replaceAll("i-05e4d39f17ac88e74", "i-0598c7d356eba48d7")
      .replace("<code>0</code>", "<code>32</code>")
      .replace("<name>pending</name>", `<name>${holderState}</name>`);
    return stub([
      {
        action: "DescribeInstances",
        region: "eu-west-1",
        reply: ok(describeInstances),
      },
      {
        action: "AssociateAddress",
        region: "eu-west-1",
        reply: { status: 400, body: associateAddressAlready },
      },
      {
        action: "DescribeAddresses",
        region: "eu-west-1",
        params: { "AllocationId.1": "eipalloc-08229861" },
        reply: ok(describeAddresses),
      },
      {
        action: "DescribeInstances",
        region: "eu-west-1",
        params: { "InstanceId.1": "i-0598c7d356eba48d7" },
        reply: ok(holder),
      },
    ]);
  };

  test("attach while the old holder shuts down is busy, so it is retried", async () => {
    const s = rebind("shutting-down");
    const e = await caught(
      ips.attach?.(
        s.ctx(),
        "eipalloc-08229861",
        "i-1234567890abcdef0",
        "eu-west-1",
      ) ?? Promise.resolve(),
    );
    expect(
      isProviderCallError(e) && awsAdapter.classify(e as ProviderHttpError),
    ).toBe("busy");
    expect(s.left()).toBe(0);
  });

  // Re-verified live: during the release the address may already list no
  // instance while AssociateAddress still refuses it; that is busy too.
  const refusedWith = (addresses: string) =>
    stub([
      {
        action: "DescribeInstances",
        region: "eu-west-1",
        reply: ok(describeInstances),
      },
      {
        action: "AssociateAddress",
        region: "eu-west-1",
        reply: { status: 400, body: associateAddressAlready },
      },
      {
        action: "DescribeAddresses",
        region: "eu-west-1",
        params: { "AllocationId.1": "eipalloc-08229861" },
        reply: ok(addresses),
      },
    ]);
  const attachRefused = (s: ReturnType<typeof refusedWith>) =>
    caught(
      ips.attach?.(
        s.ctx(),
        "eipalloc-08229861",
        "i-1234567890abcdef0",
        "eu-west-1",
      ) ?? Promise.resolve(),
    );

  test("attach to an address listing no holder yet is busy", async () => {
    const s = refusedWith(
      describeAddresses.replace(
        "<instanceId>i-0598c7d356eba48d7</instanceId>",
        "",
      ),
    );
    const e = await attachRefused(s);
    expect(
      isProviderCallError(e) && awsAdapter.classify(e as ProviderHttpError),
    ).toBe("busy");
    expect((e as Error).message).not.toContain("terminating instance");
    expect(s.left()).toBe(0);
  });

  // An address listing a network interface but no instance is retried as
  // busy (it can't be told apart from the release window); once the
  // retries run out, the failure recorded must still say what EC2 refused.
  test("attach to an address listing only a network interface carries EC2's refusal", async () => {
    const s = refusedWith(
      describeAddresses.replace(
        "<instanceId>i-0598c7d356eba48d7</instanceId>",
        "",
      ),
    );
    const e = await attachRefused(s);
    expect(
      isProviderCallError(e) && awsAdapter.classify(e as ProviderHttpError),
    ).toBe("busy");
    expect((e as Error).message).toContain(
      "Resource.AlreadyAssociated: resource eipalloc-08229861 is already associated with associate-id eipassoc-f0229899",
    );
    expect(s.left()).toBe(0);
  });

  // A lost AssociateAddress reply: the retry is refused, and the address
  // already lists the instance asked for. That is the attach done.
  test("attach to an address this instance already holds succeeds", async () => {
    const s = refusedWith(
      describeAddresses.replace(
        "<instanceId>i-0598c7d356eba48d7</instanceId>",
        "<instanceId>i-1234567890abcdef0</instanceId>",
      ),
    );
    await ips.attach?.(
      s.ctx(),
      "eipalloc-08229861",
      "i-1234567890abcdef0",
      "eu-west-1",
    );
    expect(s.left()).toBe(0);
  });

  // An address DescribeAddresses doesn't list at all is no release in
  // progress: the refusal stands as EC2 sent it.
  test("attach to an address not listed keeps its refusal", async () => {
    const s = refusedWith(describeAddressesEmpty);
    const e = await attachRefused(s);
    expect(isProviderCallError(e) && (e as ProviderHttpError).code).toBe(
      "Resource.AlreadyAssociated",
    );
    expect(s.left()).toBe(0);
  });

  test("attach to an address a live instance holds still fails", async () => {
    const s = rebind("running");
    const e = await caught(
      ips.attach?.(
        s.ctx(),
        "eipalloc-08229861",
        "i-1234567890abcdef0",
        "eu-west-1",
      ) ?? Promise.resolve(),
    );
    expect(isProviderCallError(e) && (e as ProviderHttpError).code).toBe(
      "Resource.AlreadyAssociated",
    );
    expect(
      isProviderCallError(e) && awsAdapter.classify(e as ProviderHttpError),
    ).toBe("validation");
    expect(s.left()).toBe(0);
  });

  test("attach gives up after a bounded number of polls with a busy error", async () => {
    const s = stub(
      Array.from({ length: ATTACH_POLL.attempts }, () => ({
        action: "DescribeInstances",
        region: "eu-west-1",
        reply: ok(describeInstancesPending),
      })),
    );
    const e = (await caught(
      ips.attach?.(
        s.ctx(),
        "eipalloc-5723d13e",
        "i-05e4d39f17ac88e74",
        "eu-west-1",
      ) ?? Promise.resolve(),
    )) as ProviderHttpError;
    expect(isProviderCallError(e)).toBe(true);
    expect(awsAdapter.classify(e)).toBe("busy");
    expect(s.seen).toHaveLength(ATTACH_POLL.attempts);
    expect(s.seen.map((x) => x.params.Action)).not.toContain(
      "AssociateAddress",
    );
  });

  test("detach disassociates the current association", async () => {
    const s = stub([
      {
        action: "DescribeAddresses",
        region: "eu-west-1",
        params: { "AllocationId.1": "eipalloc-08229861" },
        reply: ok(describeAddresses),
      },
      {
        action: "DisassociateAddress",
        region: "eu-west-1",
        params: { AssociationId: "eipassoc-f0229899" },
        reply: ok(disassociateAddress),
      },
    ]);
    await ips.detach?.(s.ctx(), "eipalloc-08229861", "eu-west-1");
    expect(s.left()).toBe(0);
  });

  test("detach of a gone address is a no-op", async () => {
    const s = stub([
      {
        action: "DescribeAddresses",
        region: "eu-west-1",
        reply: ok(describeAddressesEmpty),
      },
    ]);
    await ips.detach?.(s.ctx(), "eipalloc-0", "eu-west-1");
    expect(s.left()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Firewalls (security groups)
// ---------------------------------------------------------------------------

describe("firewalls", () => {
  test("create makes a tagged group in the default VPC, then its rules", async () => {
    const s = stub([
      {
        action: "CreateSecurityGroup",
        region: "eu-west-1",
        params: {
          GroupName: "web-cf-prod-abcdefgh234567qz",
          GroupDescription: "convex-fleet web",
          "TagSpecification.1.ResourceType": "security-group",
        },
        absent: ["VpcId"],
        reply: ok(createSecurityGroup),
      },
      {
        action: "DescribeSecurityGroups",
        region: "eu-west-1",
        params: { "GroupId.1": "sg-0a42d66a" },
        reply: ok(describeSecurityGroupsNew),
      },
      {
        action: "AuthorizeSecurityGroupIngress",
        region: "eu-west-1",
        params: {
          GroupId: "sg-0a42d66a",
          "IpPermissions.1.IpProtocol": "tcp",
          "IpPermissions.1.FromPort": "22",
          "IpPermissions.1.ToPort": "22",
          "IpPermissions.1.IpRanges.1.CidrIp": "203.0.113.0/24",
          "IpPermissions.2.IpProtocol": "tcp",
          "IpPermissions.2.FromPort": "8000",
          "IpPermissions.2.ToPort": "8100",
          "IpPermissions.2.Ipv6Ranges.1.CidrIpv6": "2001:db8::/32",
          "IpPermissions.3.IpProtocol": "icmp",
          "IpPermissions.3.FromPort": "-1",
          "IpPermissions.3.ToPort": "-1",
          "IpPermissions.3.IpRanges.1.CidrIp": "0.0.0.0/0",
        },
        absent: ["IpPermissions.4.IpProtocol"],
        reply: ok(authorizeIngress),
      },
      {
        action: "AuthorizeSecurityGroupEgress",
        region: "eu-west-1",
        params: {
          GroupId: "sg-0a42d66a",
          "IpPermissions.1.IpProtocol": "udp",
          "IpPermissions.1.FromPort": "0",
          "IpPermissions.1.ToPort": "65535",
          "IpPermissions.1.IpRanges.1.CidrIp": "0.0.0.0/0",
        },
        reply: ok(authorizeEgress),
      },
      {
        // The fresh group's default allow-all egress, IPv4 and IPv6.
        action: "RevokeSecurityGroupEgress",
        region: "eu-west-1",
        params: {
          GroupId: "sg-0a42d66a",
          "IpPermissions.1.IpProtocol": "-1",
          "IpPermissions.1.IpRanges.1.CidrIp": "0.0.0.0/0",
          "IpPermissions.2.IpProtocol": "-1",
          "IpPermissions.2.Ipv6Ranges.1.CidrIpv6": "::/0",
        },
        absent: ["IpPermissions.1.FromPort"],
        reply: ok(revokeEgress),
      },
    ]);
    const fw = await firewalls.create(s.ctx(), {
      name: "web",
      location: "eu-west-1",
      inbound: [
        // Host bits are zeroed the way AWS canonicalises a CIDR.
        { protocol: "tcp", ports: "22", sources: ["203.0.113.7/24"] },
        { protocol: "tcp", ports: "8000-8100", sources: ["2001:db8::/32"] },
        { protocol: "icmp", sources: ["0.0.0.0/0"] },
      ],
      outbound: [{ protocol: "udp", sources: ["0.0.0.0/0"] }],
      ...OURS,
    });
    expect(tagsOf(s.seen[0]?.params ?? {}, 1)).toEqual({
      Name: "web",
      "convex-fleet/fleet": "prod",
      "convex-fleet/token": OURS.token,
    });
    expect(fw).toMatchObject({
      providerId: "sg-0a42d66a",
      name: "web-cf-prod-abcdefgh234567qz",
      location: "eu-west-1",
      carrier: OURS,
    });
    expect(s.left()).toBe(0);
  });

  test("a bad port is refused before any request", async () => {
    const s = stub([]);
    expect(
      await fleetCode(
        firewalls.create(s.ctx(), {
          name: "web",
          location: "eu-west-1",
          inbound: [{ protocol: "tcp", ports: "ssh", sources: ["0.0.0.0/0"] }],
          ...OURS,
        }),
      ),
    ).toBe("VALIDATION");
    expect(s.seen).toHaveLength(0);
  });

  test.each([
    ["a bare IP", { protocol: "tcp", ports: "22", sources: ["203.0.113.7"] }],
    ["an octet over 255", { protocol: "tcp", sources: ["203.0.113.256/32"] }],
    ["a prefix over 32", { protocol: "tcp", sources: ["10.0.0.0/33"] }],
    ["a malformed IPv6", { protocol: "tcp", sources: ["2001:db8:::1/64"] }],
    ["a prefix over 128", { protocol: "udp", sources: ["2001:db8::/129"] }],
    [
      "a port over 65535",
      { protocol: "tcp", ports: "70000", sources: ["0.0.0.0/0"] },
    ],
    [
      "a reversed range",
      { protocol: "tcp", ports: "90-80", sources: ["0.0.0.0/0"] },
    ],
  ] as const)("%s is refused before any request", async (_, rule) => {
    const s = stub([]);
    expect(
      await fleetCode(
        firewalls.create(s.ctx(), {
          name: "web",
          location: "eu-west-1",
          inbound: [{ ...rule, sources: [...rule.sources] }],
          ...OURS,
        }),
      ),
    ).toBe("VALIDATION");
    expect(
      await fleetCode(
        firewalls.update(
          s.ctx(),
          "sg-1a2b3c4d",
          { inbound: [], outbound: [{ ...rule, sources: [...rule.sources] }] },
          "eu-west-1",
        ),
      ),
    ).toBe("VALIDATION");
    expect(s.seen).toHaveLength(0);
  });

  test("an IPv6 CIDR is canonicalised (host bits zeroed, RFC 5952 text)", async () => {
    const s = stub([
      {
        action: "DescribeSecurityGroups",
        region: "eu-west-1",
        reply: ok(describeSecurityGroups),
      },
      {
        action: "AuthorizeSecurityGroupIngress",
        region: "eu-west-1",
        params: {
          "IpPermissions.1.Ipv6Ranges.1.CidrIpv6": "2001:db8:0:1::/64",
        },
        reply: ok(authorizeIngress),
      },
    ]);
    await firewalls.update(
      s.ctx(),
      "sg-1a2b3c4d",
      {
        inbound: [
          { protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] },
          {
            protocol: "tcp",
            ports: "22",
            sources: ["2001:0DB8:0000:0001:00ab:0:0:1/64"],
          },
        ],
      },
      "eu-west-1",
    );
    expect(s.left()).toBe(0);
  });

  test("a name EC2 would refuse (starting sg-) is refused before any request", async () => {
    const s = stub([]);
    expect(
      await fleetCode(
        firewalls.create(s.ctx(), {
          name: "sg-web",
          location: "eu-west-1",
          inbound: [],
          ...OURS,
        }),
      ),
    ).toBe("VALIDATION");
    expect(s.seen).toHaveLength(0);
  });

  test("a rule error that is not eventual consistency is not masked after create", async () => {
    const s = stub([
      {
        action: "CreateSecurityGroup",
        region: "eu-west-1",
        reply: ok(createSecurityGroup),
      },
      {
        action: "DescribeSecurityGroups",
        region: "eu-west-1",
        reply: ok(describeSecurityGroupsNew),
      },
      {
        action: "AuthorizeSecurityGroupIngress",
        region: "eu-west-1",
        reply: {
          status: 400,
          body: "<Response><Errors><Error><Code>RulesPerSecurityGroupLimitExceeded</Code><Message>The maximum number of rules per security group has been reached.</Message></Error></Errors></Response>",
        },
      },
    ]);
    const e = (await caught(
      firewalls.create(s.ctx(), {
        name: "web",
        location: "eu-west-1",
        inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }],
        ...OURS,
      }),
    )) as ProviderHttpError;
    expect(isProviderCallError(e)).toBe(true);
    expect(e.status).toBe(400);
    expect(e.code).toBe("RulesPerSecurityGroupLimitExceeded");
    expect(awsAdapter.classify(e)).toBe("validation");
  });

  test("a throttled rule call after create is masked as ambiguous", async () => {
    const s = stub([
      {
        action: "CreateSecurityGroup",
        region: "eu-west-1",
        reply: ok(createSecurityGroup),
      },
      {
        action: "DescribeSecurityGroups",
        region: "eu-west-1",
        reply: { status: 503, body: describeInstancesThrottled },
      },
    ]);
    const e = (await caught(
      firewalls.create(s.ctx(), {
        name: "web",
        location: "eu-west-1",
        inbound: [],
        ...OURS,
      }),
    )) as ProviderHttpError;
    expect(e.status).toBe(0);
    expect(awsAdapter.classify(e)).toBe("transient");
  });

  test("rules that fail after the group was made are an ambiguous outcome", async () => {
    const s = stub([
      {
        action: "CreateSecurityGroup",
        region: "eu-west-1",
        reply: ok(createSecurityGroup),
      },
      {
        // A new group's id not yet visible (eventual consistency).
        action: "DescribeSecurityGroups",
        region: "eu-west-1",
        reply: {
          status: 400,
          body: "<Response><Errors><Error><Code>InvalidGroup.NotFound</Code><Message>The security group 'sg-0a42d66a' does not exist</Message></Error></Errors></Response>",
        },
      },
    ]);
    const e = (await caught(
      firewalls.create(s.ctx(), {
        name: "web",
        location: "eu-west-1",
        inbound: [],
        ...OURS,
      }),
    )) as ProviderHttpError;
    expect(isProviderCallError(e)).toBe(true);
    expect(e.status).toBe(0);
    expect(awsAdapter.classify(e)).toBe("transient");
  });

  test("create needs a location", async () => {
    const s = stub([]);
    expect(
      await fleetCode(
        firewalls.create(s.ctx(), { name: "web", inbound: [], ...OURS }),
      ),
    ).toBe("VALIDATION");
  });

  test("update adds what is missing, then revokes what is stale; outbound absent leaves egress alone", async () => {
    const s = stub([
      {
        action: "DescribeSecurityGroups",
        region: "eu-west-1",
        reply: ok(describeSecurityGroups),
      },
      {
        action: "AuthorizeSecurityGroupIngress",
        region: "eu-west-1",
        params: {
          "IpPermissions.1.IpProtocol": "tcp",
          "IpPermissions.1.FromPort": "443",
          "IpPermissions.1.ToPort": "443",
          "IpPermissions.1.IpRanges.1.CidrIp": "0.0.0.0/0",
        },
        absent: ["IpPermissions.2.IpProtocol"],
        reply: ok(authorizeIngress),
      },
    ]);
    // Port 22 from anywhere stays; the group-sourced ICMP rule is not ours to
    // manage (only CIDR rules are), so nothing is revoked.
    await firewalls.update(
      s.ctx(),
      "sg-1a2b3c4d",
      {
        inbound: [
          { protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] },
          { protocol: "tcp", ports: "443", sources: ["0.0.0.0/0"] },
        ],
      },
      "eu-west-1",
    );
    expect(s.left()).toBe(0);
  });

  test("outbound [] (deny all) revokes the fresh group's default egress and adds none", async () => {
    const s = stub([
      {
        action: "CreateSecurityGroup",
        region: "eu-west-1",
        reply: ok(createSecurityGroup),
      },
      {
        action: "DescribeSecurityGroups",
        region: "eu-west-1",
        params: { "GroupId.1": "sg-0a42d66a" },
        reply: ok(describeSecurityGroupsNew),
      },
      {
        action: "RevokeSecurityGroupEgress",
        region: "eu-west-1",
        params: {
          GroupId: "sg-0a42d66a",
          "IpPermissions.1.IpProtocol": "-1",
          "IpPermissions.1.IpRanges.1.CidrIp": "0.0.0.0/0",
          "IpPermissions.2.IpProtocol": "-1",
          "IpPermissions.2.Ipv6Ranges.1.CidrIpv6": "::/0",
        },
        reply: ok(revokeEgress),
      },
    ]);
    await firewalls.create(s.ctx(), {
      name: "web",
      location: "eu-west-1",
      inbound: [],
      outbound: [],
      ...OURS,
    });
    expect(s.left()).toBe(0);
  });

  test("outbound omitted on update puts the default allow-all egress back where it is gone", async () => {
    const denied = describeSecurityGroups.replace(
      /<ipPermissionsEgress>[\s\S]*?<\/ipPermissionsEgress>/,
      "<ipPermissionsEgress/>",
    );
    expect(denied).not.toBe(describeSecurityGroups);
    const s = stub([
      {
        action: "DescribeSecurityGroups",
        region: "eu-west-1",
        reply: ok(denied),
      },
      {
        action: "AuthorizeSecurityGroupEgress",
        region: "eu-west-1",
        params: {
          GroupId: "sg-1a2b3c4d",
          "IpPermissions.1.IpProtocol": "-1",
          "IpPermissions.1.IpRanges.1.CidrIp": "0.0.0.0/0",
        },
        absent: ["IpPermissions.1.FromPort", "IpPermissions.2.IpProtocol"],
        reply: ok(authorizeEgress),
      },
    ]);
    await firewalls.update(
      s.ctx(),
      "sg-1a2b3c4d",
      { inbound: [{ protocol: "tcp", ports: "22", sources: ["0.0.0.0/0"] }] },
      "eu-west-1",
    );
    expect(s.left()).toBe(0);
  });

  test("update revokes a stale rule", async () => {
    const s = stub([
      {
        action: "DescribeSecurityGroups",
        region: "eu-west-1",
        reply: ok(describeSecurityGroups),
      },
      {
        action: "RevokeSecurityGroupIngress",
        region: "eu-west-1",
        params: {
          GroupId: "sg-1a2b3c4d",
          "IpPermissions.1.IpProtocol": "tcp",
          "IpPermissions.1.FromPort": "22",
          "IpPermissions.1.ToPort": "22",
          "IpPermissions.1.IpRanges.1.CidrIp": "0.0.0.0/0",
        },
        reply: ok(revokeIngress),
      },
    ]);
    await firewalls.update(
      s.ctx(),
      "sg-1a2b3c4d",
      { inbound: [] },
      "eu-west-1",
    );
    expect(s.left()).toBe(0);
  });

  test("findByToken and get read the group and its carrier", async () => {
    const s = stub([
      {
        action: "DescribeSecurityGroups",
        region: "eu-west-1",
        params: {
          "Filter.1.Name": "tag:convex-fleet/token",
          "Filter.1.Value.1": OURS.token,
        },
        reply: ok(describeSecurityGroups),
      },
    ]);
    expect(
      await firewalls.findByToken(s.ctx(), OURS.token, "eu-west-1"),
    ).toEqual({
      providerId: "sg-1a2b3c4d",
      name: "MySecurityGroup",
      location: "eu-west-1",
      carrier: OURS,
      labels: {
        "convex-fleet/fleet": "prod",
        "convex-fleet/token": OURS.token,
      },
    });
  });

  test("deleteOwned refuses another fleet's group and sends no delete", async () => {
    const s = stub([
      {
        action: "DescribeSecurityGroups",
        region: "eu-west-1",
        params: { "GroupId.1": "sg-1a2b3c4d" },
        reply: ok(describeSecurityGroups),
      },
    ]);
    expect(
      await fleetCode(
        deleteOwned(awsAdapter, "firewall", s.ctx(), {
          id: "sg-1a2b3c4d",
          location: "eu-west-1",
          fleetId: "dev",
        }),
      ),
    ).toBe("FOREIGN");
    expect(s.seen).toHaveLength(1);
  });

  test("delete; a group still in use is busy", async () => {
    const s = stub([
      {
        action: "DeleteSecurityGroup",
        region: "eu-west-1",
        params: { GroupId: "sg-1a2b3c4d" },
        reply: ok(deleteSecurityGroup),
      },
      {
        action: "DeleteSecurityGroup",
        region: "eu-west-1",
        reply: {
          status: 400,
          body: "<Response><Errors><Error><Code>DependencyViolation</Code><Message>resource sg-1a2b3c4d has a dependent object</Message></Error></Errors></Response>",
        },
      },
    ]);
    await firewalls.delete(s.ctx(), "sg-1a2b3c4d", "eu-west-1");
    const e = (await caught(
      firewalls.delete(s.ctx(), "sg-1a2b3c4d", "eu-west-1"),
    )) as ProviderHttpError;
    expect(awsAdapter.classify(e)).toBe("busy");
  });

  test("attach and detach replace the instance's group set", async () => {
    const s = stub([
      {
        action: "DescribeInstances",
        region: "eu-west-1",
        reply: ok(describeInstances),
      },
      {
        action: "ModifyInstanceAttribute",
        region: "eu-west-1",
        params: {
          InstanceId: "i-1234567890abcdef0",
          "GroupId.1": "sg-e4076980",
          "GroupId.2": "sg-0a42d66a",
        },
        absent: ["GroupId.3"],
        reply: ok(modifyInstanceAttribute),
      },
      {
        action: "DescribeInstances",
        region: "eu-west-1",
        reply: ok(describeInstances),
      },
    ]);
    await firewalls.attach(
      s.ctx(),
      "sg-0a42d66a",
      "i-1234567890abcdef0",
      "eu-west-1",
    );
    // Detaching the instance's only group is refused: EC2 needs one.
    expect(
      await fleetCode(
        firewalls.detach(
          s.ctx(),
          "sg-e4076980",
          "i-1234567890abcdef0",
          "eu-west-1",
        ),
      ),
    ).toBe("VALIDATION");
    expect(s.left()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// SSH keys (key pairs)
// ---------------------------------------------------------------------------

describe("ssh keys", () => {
  const publicKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample user@example";

  test("create imports the key, base64, tagged at create", async () => {
    const s = stub([
      {
        action: "ImportKeyPair",
        region: "eu-west-1",
        params: {
          KeyName: "deploy-cf-prod-abcdefgh234567qz",
          PublicKeyMaterial: btoa(publicKey),
          "TagSpecification.1.ResourceType": "key-pair",
        },
        reply: ok(importKeyPair),
      },
    ]);
    const key = await keys.create(s.ctx(), {
      name: "deploy",
      publicKey,
      location: "eu-west-1",
      ...OURS,
    });
    expect(tagsOf(s.seen[0]?.params ?? {}, 1)).toEqual({
      Name: "deploy",
      "convex-fleet/fleet": "prod",
      "convex-fleet/token": OURS.token,
    });
    // The key's name is its id: RunInstances takes a KeyName.
    expect(key).toEqual({
      providerId: "deploy-cf-prod-abcdefgh234567qz",
      name: "deploy-cf-prod-abcdefgh234567qz",
      location: "eu-west-1",
      fingerprint:
        "1f:51:ae:28:bf:89:e9:d8:1f:25:5d:37:2d:7d:b8:ca:9f:f5:f1:6f",
      carrier: OURS,
      labels: {
        "convex-fleet/fleet": "prod",
        "convex-fleet/token": OURS.token,
      },
    });
  });

  test("findByToken filters on the token tag", async () => {
    const s = stub([
      {
        action: "DescribeKeyPairs",
        region: "eu-west-1",
        params: {
          "Filter.1.Name": "tag:convex-fleet/token",
          "Filter.1.Value.1": OURS.token,
        },
        reply: ok(describeKeyPairs),
      },
    ]);
    expect(
      await keys.findByToken(s.ctx(), OURS.token, "eu-west-1"),
    ).toMatchObject({
      providerId: "my-key-pair",
      carrier: OURS,
      createdAt: Date.parse("2026-12-01T09:30:00.000Z"),
    });
  });

  test("deleteOwned refuses another fleet's key and sends no delete", async () => {
    const s = stub([
      {
        action: "DescribeKeyPairs",
        region: "eu-west-1",
        params: { "KeyName.1": "my-key-pair" },
        reply: ok(describeKeyPairs),
      },
    ]);
    expect(
      await fleetCode(
        deleteOwned(awsAdapter, "sshKey", s.ctx(), {
          id: "my-key-pair",
          location: "eu-west-1",
          fleetId: "dev",
        }),
      ),
    ).toBe("FOREIGN");
    expect(s.seen).toHaveLength(1);
  });

  test("get: InvalidKeyPair.NotFound is null; delete by name", async () => {
    const s = stub([
      {
        action: "DescribeKeyPairs",
        region: "eu-west-1",
        reply: {
          status: 400,
          body: "<Response><Errors><Error><Code>InvalidKeyPair.NotFound</Code><Message>The key pair 'x' does not exist</Message></Error></Errors></Response>",
        },
      },
      {
        action: "DeleteKeyPair",
        region: "eu-west-1",
        params: { KeyName: "my-key-pair" },
        reply: ok(deleteKeyPair),
      },
    ]);
    expect(await keys.get(s.ctx(), "x", "eu-west-1")).toBeNull();
    await keys.delete(s.ctx(), "my-key-pair", "eu-west-1");
    expect(s.left()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Images (AMIs)
// ---------------------------------------------------------------------------

describe("images", () => {
  test("snapshot creates a tagged image (and its snapshots), NoReboot from the call", async () => {
    const s = stub([
      {
        action: "CreateImage",
        region: "eu-west-1",
        params: {
          InstanceId: "i-1234567890abcdef0",
          Name: "base-cf-prod-abcdefgh234567qz",
          NoReboot: "true",
          "TagSpecification.1.ResourceType": "image",
          "TagSpecification.2.ResourceType": "snapshot",
        },
        reply: ok(createImage),
      },
    ]);
    const img = await images.snapshot(s.ctx(), {
      serverId: "i-1234567890abcdef0",
      name: "base",
      location: "eu-west-1",
      noReboot: true,
      ...OURS,
    });
    expect(tagsOf(s.seen[0]?.params ?? {}, 1)).toEqual({
      Name: "base",
      "convex-fleet/fleet": "prod",
      "convex-fleet/token": OURS.token,
    });
    expect(tagsOf(s.seen[0]?.params ?? {}, 2)).toEqual({
      "convex-fleet/fleet": "prod",
      "convex-fleet/token": OURS.token,
    });
    expect(img).toMatchObject({
      providerId: "ami-4fa54026",
      location: "eu-west-1",
      state: "pending",
      carrier: OURS,
    });
  });

  test("a create whose 200 reply has no id is an ambiguous outcome", async () => {
    const s = stub([
      {
        action: "CreateImage",
        region: "eu-west-1",
        reply: ok(createImage.replace(/<imageId>.*<\/imageId>/, "")),
      },
    ]);
    const e = (await caught(
      images.snapshot(s.ctx(), {
        serverId: "i-1",
        name: "base",
        location: "eu-west-1",
        ...OURS,
      }),
    )) as ProviderHttpError;
    expect(e.status).toBe(0);
    expect(awsAdapter.classify(e)).toBe("transient");
  });

  test("snapshot without noReboot leaves EC2's default (reboot)", async () => {
    const s = stub([
      {
        action: "CreateImage",
        region: "eu-west-1",
        absent: ["NoReboot"],
        reply: ok(createImage),
      },
    ]);
    await images.snapshot(s.ctx(), {
      serverId: "i-1",
      name: "base",
      location: "eu-west-1",
      ...OURS,
    });
    expect(s.left()).toBe(0);
  });

  test("copy runs in the destination region with the token as ClientToken", async () => {
    const s = stub([
      {
        action: "CopyImage",
        region: "us-east-1",
        params: {
          SourceRegion: "eu-west-1",
          SourceImageId: "ami-1a2b3c4d",
          Name: "base-cf-prod-abcdefgh234567qz",
          ClientToken: OURS.token,
          "TagSpecification.1.ResourceType": "image",
          "TagSpecification.2.ResourceType": "snapshot",
        },
        reply: ok(copyImage),
      },
    ]);
    const img = await images.copy?.(s.ctx(), {
      imageId: "ami-1a2b3c4d",
      name: "base",
      from: "eu-west-1",
      to: "us-east-1",
      ...OURS,
    });
    expect(img).toMatchObject({
      providerId: "ami-4d3c2b1a",
      location: "us-east-1",
      state: "pending",
      carrier: OURS,
    });
  });

  test("findByToken reads our own images, deprecated ones included", async () => {
    const s = stub([
      {
        action: "DescribeImages",
        region: "eu-west-1",
        params: {
          "Owner.1": "self",
          IncludeDeprecated: "true",
          "Filter.1.Name": "tag:convex-fleet/token",
          "Filter.1.Value.1": OURS.token,
        },
        reply: ok(describeImages),
      },
    ]);
    expect(
      await images.findByToken(s.ctx(), OURS.token, "eu-west-1"),
    ).toMatchObject({
      providerId: "ami-1234567890EXAMPLE",
      name: "RHEL-8.0.0_HVM-20190618-x86_64-1-Hourly2-GP2",
      location: "eu-west-1",
      state: "available",
      carrier: OURS,
      createdAt: Date.parse("2019-05-10T13:17:12.000Z"),
    });
  });

  test("deleteOwned refuses another fleet's image and sends no deregister", async () => {
    const s = stub([
      {
        action: "DescribeImages",
        region: "eu-west-1",
        params: { "ImageId.1": "ami-1234567890EXAMPLE" },
        reply: ok(describeImages),
      },
    ]);
    expect(
      await fleetCode(
        deleteOwned(awsAdapter, "image", s.ctx(), {
          id: "ami-1234567890EXAMPLE",
          location: "eu-west-1",
          fleetId: "dev",
        }),
      ),
    ).toBe("FOREIGN");
    expect(s.seen).toHaveLength(1);
  });

  test("delete deregisters and deletes the snapshots", async () => {
    const s = stub([
      {
        action: "DeregisterImage",
        region: "eu-west-1",
        params: {
          ImageId: "ami-4fa54026",
          DeleteAssociatedSnapshots: "true",
        },
        reply: ok(deregisterImage),
      },
    ]);
    await images.delete(s.ctx(), "ami-4fa54026", "eu-west-1");
    expect(s.left()).toBe(0);
  });

  test("list leaves out deregistered images, as get does", async () => {
    const s = stub([
      {
        action: "DescribeImages",
        region: "eu-west-1",
        params: { "Owner.1": "self" },
        reply: ok(describeImagesDeregistered),
      },
    ]);
    const page = await images.list(s.ctx(), { location: "eu-west-1" });
    expect(page.items).toEqual([]);
  });

  test("get of a missing image is null", async () => {
    const s = stub([
      {
        action: "DescribeImages",
        region: "eu-west-1",
        reply: ok(describeImagesEmpty),
      },
    ]);
    expect(await images.get(s.ctx(), "ami-0", "eu-west-1")).toBeNull();
  });

  test("resolveBase picks Canonical's newest image for the ref and arch", async () => {
    const s = stub([
      {
        action: "DescribeImages",
        region: "eu-west-1",
        params: {
          "Owner.1": "099720109477",
          "Filter.1.Name": "name",
          "Filter.1.Value.1":
            "ubuntu/images/hvm-ssd*/ubuntu-noble-24.04-amd64-server-*",
          "Filter.2.Name": "architecture",
          "Filter.2.Value.1": "x86_64",
          "Filter.3.Name": "state",
          "Filter.3.Value.1": "available",
          "Filter.4.Name": "root-device-type",
          "Filter.4.Value.1": "ebs",
          "Filter.5.Name": "virtualization-type",
          "Filter.5.Value.1": "hvm",
        },
        reply: ok(describeImagesCanonical),
      },
      {
        action: "DescribeImages",
        region: "eu-west-1",
        params: {
          "Filter.1.Value.1":
            "ubuntu/images/hvm-ssd*/ubuntu-noble-24.04-arm64-server-*",
          "Filter.2.Value.1": "arm64",
        },
        reply: ok(describeImagesCanonical),
      },
    ]);
    expect(await images.resolveBase(s.ctx(), "ubuntu-24.04", "eu-west-1")).toBe(
      "ami-0bbbbbbbbbbbbbbb2",
    );
    expect(
      await images.resolveBase(s.ctx(), "ubuntu-24.04:arm", "eu-west-1"),
    ).toBe("ami-0bbbbbbbbbbbbbbb2");
  });

  test("resolveBase: an unknown ref, or none found, is refused", async () => {
    const s = stub([
      {
        action: "DescribeImages",
        region: "eu-west-1",
        reply: ok(describeImagesEmpty),
      },
    ]);
    expect(
      await fleetCode(images.resolveBase(s.ctx(), "debian-12", "eu-west-1")),
    ).toBe("VALIDATION");
    expect(
      await fleetCode(images.resolveBase(s.ctx(), "ubuntu-24.04", "eu-west-1")),
    ).toBe("NOT_FOUND");
  });
});

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

describe("malformed replies", () => {
  const lookups: [string, string, (ctx: AdapterContext) => Promise<unknown>][] =
    [
      [
        "servers",
        "DescribeInstances",
        (ctx) => servers.findByToken(ctx, OURS.token, "eu-west-1"),
      ],
      [
        "reserved IPs",
        "DescribeAddresses",
        (ctx) => ips.findByToken(ctx, OURS.token, "eu-west-1"),
      ],
      [
        "firewalls",
        "DescribeSecurityGroups",
        (ctx) => firewalls.findByToken(ctx, OURS.token, "eu-west-1"),
      ],
      [
        "ssh keys",
        "DescribeKeyPairs",
        (ctx) => keys.findByToken(ctx, OURS.token, "eu-west-1"),
      ],
      [
        "images",
        "DescribeImages",
        (ctx) => images.findByToken(ctx, OURS.token, "eu-west-1"),
      ],
      [
        "a list page",
        "DescribeInstances",
        (ctx) => servers.list(ctx, { location: "eu-west-1" }),
      ],
    ];

  test.each(lookups)(
    "%s: a 2xx reply without its response root throws a transient malformed_reply error, never an empty listing",
    async (_what, action, call) => {
      const s = stub([
        {
          action,
          region: "eu-west-1",
          reply: ok("<html><body>a proxy page</body></html>"),
        },
      ]);
      const e = await caught(call(s.ctx()));
      expect(isProviderCallError(e)).toBe(true);
      expect(e).toMatchObject({ status: 0, code: "malformed_reply" });
      expect(awsAdapter.classify(e as ProviderHttpError)).toBe("transient");
      expect(s.left()).toBe(0);
    },
  );
});

describe("catalog", () => {
  test("locations are the enabled regions, each taking a boot script", async () => {
    const s = stub([
      {
        action: "DescribeRegions",
        region: "us-east-1",
        absent: ["AllRegions"],
        reply: ok(describeRegions),
      },
    ]);
    expect(await awsAdapter.catalog.locations(s.ctx())).toEqual([
      { code: "us-east-1", bootScript: true },
      { code: "eu-west-1", bootScript: true },
    ]);
  });

  test("types: specs once, offerings per region, prices for the declared types, complete where every location is priced; stock unknown", async () => {
    const s = stub([
      {
        action: "DescribeInstanceTypes",
        region: "us-east-1",
        params: {
          IncludeUnsupportedInRegion: "true",
          "Filter.1.Name": "instance-type",
          "Filter.1.Value.1": "c7i.large",
          "Filter.1.Value.2": "c7g*",
          MaxResults: "100",
        },
        reply: ok(describeInstanceTypes),
      },
      {
        action: "DescribeInstanceTypeOfferings",
        region: "eu-west-1",
        params: {
          LocationType: "region",
          "Filter.1.Name": "instance-type",
          "Filter.1.Value.1": "c7i.large",
          "Filter.1.Value.2": "c7g*",
        },
        reply: ok(describeInstanceTypeOfferings),
      },
      {
        action: "DescribeInstanceTypeOfferings",
        region: "us-east-1",
        reply: ok(describeInstanceTypeOfferingsUsEast1),
      },
      {
        target: "AWSPriceListService.GetProducts",
        region: "us-east-1",
        service: "pricing",
        json: {
          ServiceCode: "AmazonEC2",
          FormatVersion: "aws_v1",
          MaxResults: 100,
          Filters: [
            { Type: "TERM_MATCH", Field: "instanceType", Value: "c7g.large" },
            { Type: "TERM_MATCH", Field: "operatingSystem", Value: "Linux" },
            { Type: "TERM_MATCH", Field: "tenancy", Value: "Shared" },
            { Type: "TERM_MATCH", Field: "preInstalledSw", Value: "NA" },
            { Type: "TERM_MATCH", Field: "capacitystatus", Value: "Used" },
          ],
        },
        reply: ok('{"FormatVersion":"aws_v1","PriceList":[]}'),
      },
      {
        target: "AWSPriceListService.GetProducts",
        region: "us-east-1",
        service: "pricing",
        reply: ok(getProducts),
      },
    ]);
    const types = await awsAdapter.catalog.types(s.ctx(), {
      types: ["c7i.large", "c7g*"],
      locations: ["eu-west-1", "us-east-1"],
    });
    expect(types).toEqual([
      {
        type: "c7g.large",
        family: "c7g",
        cpus: 2,
        memoryMb: 4096,
        arch: "arm",
        locations: [{ code: "eu-west-1", available: null }],
        currency: "USD",
        pricesComplete: false,
      },
      {
        type: "c7i.large",
        family: "c7i",
        cpus: 2,
        memoryMb: 4096,
        arch: "x86",
        locations: [
          { code: "eu-west-1", available: null, hourly: "0.0995" },
          { code: "us-east-1", available: null, hourly: "0.0893" },
        ],
        currency: "USD",
        // Priced in every location it is offered in. A live sample of the
        // Price List matched AWS's public price data (Task 19).
        pricesComplete: true,
      },
    ]);
  });

  test("types: a price walk cut short prices that type nowhere, and doesn't call the catalog incomplete", async () => {
    const warnings: string[] = [];
    // A repeated token cuts the walk; the page before it was read.
    const repeating = JSON.stringify({
      ...JSON.parse(getProducts),
      NextToken: "again",
    });
    const s = stub([
      {
        action: "DescribeInstanceTypes",
        region: "us-east-1",
        reply: ok(describeInstanceTypes),
      },
      {
        action: "DescribeInstanceTypeOfferings",
        region: "eu-west-1",
        reply: ok(describeInstanceTypeOfferings),
      },
      {
        action: "DescribeInstanceTypeOfferings",
        region: "us-east-1",
        reply: ok(describeInstanceTypeOfferingsUsEast1),
      },
      {
        target: "AWSPriceListService.GetProducts",
        region: "us-east-1",
        service: "pricing",
        reply: ok('{"FormatVersion":"aws_v1","PriceList":[]}'),
      },
      {
        target: "AWSPriceListService.GetProducts",
        region: "us-east-1",
        service: "pricing",
        reply: ok(repeating),
      },
      {
        target: "AWSPriceListService.GetProducts",
        region: "us-east-1",
        service: "pricing",
        reply: ok(repeating),
      },
    ]);
    const types = await awsAdapter.catalog.types(
      s.ctx({ warn: (m) => warnings.push(m) }),
      { types: ["c7i.large", "c7g*"], locations: ["eu-west-1", "us-east-1"] },
    );
    expect(s.left()).toBe(0);
    // A price problem must not stop the sync removing withdrawn types.
    for (const w of warnings) expect(w).not.toContain(MAY_BE_INCOMPLETE);
    // The types are all there; only c7i.large's prices are missing.
    expect(types.map((t) => t.type)).toEqual(["c7g.large", "c7i.large"]);
    const c7i = types.find((t) => t.type === "c7i.large");
    expect(c7i?.locations.map((l) => l.hourly)).toEqual([undefined, undefined]);
    expect(c7i?.pricesComplete).toBe(false);
    expect(warnings.join("\n")).toContain("c7i.large");
  });

  test("types: a listing past its page cap throws a transient incomplete_listing error", async () => {
    const warn = vi.fn();
    // Each page empty with a fresh token (a repeated token is its own stop).
    const pages = Array.from({ length: 50 }, (_, n) => ({
      action: "DescribeInstanceTypes",
      region: "us-east-1",
      reply: ok(
        describeInstanceTypesPage.replace(
          "AAEAAexampleNextToken",
          `AAEAAexampleNextToken${n}`,
        ),
      ),
    }));
    const s = stub(pages);
    const e = await awsAdapter.catalog
      .types(s.ctx({ warn }), { locations: ["eu-west-1"] })
      .then(
        () => null,
        (x: unknown) => x,
      );
    expect(e).toMatchObject({ status: 0, code: "incomplete_listing" });
    expect(awsAdapter.classify(e as ProviderHttpError)).toBe("transient");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("page cap"));
    // An empty page with a token is followed, never taken as the end.
    expect(
      s.seen.filter((x) => x.params.Action === "DescribeInstanceTypes"),
    ).toHaveLength(50);
    expect(s.seen[1]?.params.NextToken).toBe("AAEAAexampleNextToken0");
  });

  test("types: a region's offerings cut short throw, never a shorter region", async () => {
    const warn = vi.fn();
    // A repeated token is a cut listing.
    const repeating = describeInstanceTypeOfferings.replace(
      "</instanceTypeOfferingSet>",
      "</instanceTypeOfferingSet><nextToken>again</nextToken>",
    );
    const s = stub([
      {
        action: "DescribeInstanceTypes",
        region: "us-east-1",
        reply: ok(describeInstanceTypes),
      },
      {
        action: "DescribeInstanceTypeOfferings",
        region: "eu-west-1",
        reply: ok(repeating),
      },
      {
        action: "DescribeInstanceTypeOfferings",
        region: "eu-west-1",
        reply: ok(repeating),
      },
    ]);
    const e = await awsAdapter.catalog
      .types(s.ctx({ warn }), {
        types: ["c7i.large"],
        locations: ["eu-west-1"],
      })
      .then(
        () => null,
        (x: unknown) => x,
      );
    expect(e).toMatchObject({ status: 0, code: "incomplete_listing" });
    expect((e as Error).message).toContain("eu-west-1");
    expect(awsAdapter.classify(e as ProviderHttpError)).toBe("transient");
    expect(s.left()).toBe(0);
  });

  test("types without a type filter skip pricing, with a warning", async () => {
    const warn = vi.fn();
    const s = stub([
      {
        action: "DescribeRegions",
        region: "us-east-1",
        reply: ok(describeRegions),
      },
      {
        action: "DescribeInstanceTypes",
        region: "us-east-1",
        absent: ["Filter.1.Name"],
        reply: ok(describeInstanceTypes),
      },
      {
        action: "DescribeInstanceTypeOfferings",
        region: "us-east-1",
        reply: ok(describeInstanceTypeOfferingsUsEast1),
      },
      {
        action: "DescribeInstanceTypeOfferings",
        region: "eu-west-1",
        reply: ok(describeInstanceTypeOfferings),
      },
    ]);
    const types = await awsAdapter.catalog.types(s.ctx({ warn }), {});
    expect(types.map((t) => t.type)).toEqual(["c7g.large", "c7i.large"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("price"));
    expect(s.left()).toBe(0);
  });

  test("quotas: vCPUs and Elastic IPs from Service Quotas, in the location's region", async () => {
    const s = stub([
      {
        target: "ServiceQuotasV20190624.GetServiceQuota",
        region: "eu-west-1",
        service: "servicequotas",
        json: { ServiceCode: "ec2", QuotaCode: "L-1216C47A" },
        reply: ok(getServiceQuota),
      },
      {
        target: "ServiceQuotasV20190624.GetServiceQuota",
        region: "eu-west-1",
        service: "servicequotas",
        json: { ServiceCode: "ec2", QuotaCode: "L-0263D0A3" },
        reply: ok(getServiceQuotaEips),
      },
    ]);
    expect(await awsAdapter.catalog.quotas?.(s.ctx(), "eu-west-1")).toEqual([
      { name: "onDemandStandardVcpus", limit: 5 },
      { name: "elasticIps", limit: 5 },
    ]);
    // The target is signed, not only sent.
    expect(s.seen[0]?.headers.get("authorization")).toContain(
      "SignedHeaders=host;x-amz-date;x-amz-target",
    );
  });

  test("quotas need a location", async () => {
    const s = stub([]);
    expect(
      await fleetCode(awsAdapter.catalog.quotas?.(s.ctx()) as Promise<unknown>),
    ).toBe("VALIDATION");
  });
});
