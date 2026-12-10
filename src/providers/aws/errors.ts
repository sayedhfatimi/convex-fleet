import {
  classifyByCode,
  type ErrorClass,
  isProviderCallError,
  type ProviderHttpError,
} from "../../shared/classify.js";

/**
 * AWS error codes, matched before the HTTP status: EC2 reports throttling
 * (`RequestLimitExceeded`) with a 503 and capacity and quota with a 400.
 *
 * Sources: the EC2 API Reference's "Error codes for the Amazon EC2 API"
 * (https://docs.aws.amazon.com/AWSEC2/latest/APIReference/errors-overview.html),
 * ReleaseAddress (`InvalidIPAddress.InUse`, `InvalidAddress.NotFound`), the
 * Service Quotas GetServiceQuota errors (`AccessDeniedException`,
 * `NoSuchResourceException`, `TooManyRequestsException`) and the Price
 * List GetProducts errors (`ThrottlingException`), and the AWS common
 * errors for awsJson services (`ExpiredTokenException`,
 * `UnrecognizedClientException`, `InvalidSignatureException`); EC2's
 * `RequestExpired` from its common client errors; `ExpiredToken` as the
 * Query APIs spell an expired session token.
 *
 * `InvalidInstanceID.NotFound` is `notFound` here. Just after RunInstances
 * it means "not yet visible" (eventual consistency): the component must
 * treat it as transient within 60 s of a create, because only it knows the
 * row's creation time.
 */
const CODES: Readonly<Record<string, ErrorClass>> = {
  InsufficientInstanceCapacity: "capacity",
  InsufficientAddressCapacity: "capacity",
  Unsupported: "capacity",

  VcpuLimitExceeded: "quota",
  InstanceLimitExceeded: "quota",
  AddressLimitExceeded: "quota",
  SecurityGroupLimitExceeded: "quota",

  AuthFailure: "credentials",
  UnauthorizedOperation: "credentials",
  SignatureDoesNotMatch: "credentials",
  InvalidClientTokenId: "credentials",
  OptInRequired: "credentials",
  AccessDeniedException: "credentials",
  // A request signed too long ago, or expired temporary credentials (EC2,
  // and the awsJson services' common errors).
  RequestExpired: "credentials",
  ExpiredToken: "credentials",
  ExpiredTokenException: "credentials",
  UnrecognizedClientException: "credentials",
  InvalidSignatureException: "credentials",

  IncorrectInstanceState: "busy",
  DependencyViolation: "busy",
  "InvalidIPAddress.InUse": "busy",

  RequestLimitExceeded: "rateLimited",
  TooManyRequestsException: "rateLimited",
  ThrottlingException: "rateLimited",

  "InvalidInstanceID.NotFound": "notFound",
  "InvalidAllocationID.NotFound": "notFound",
  "InvalidAssociationID.NotFound": "notFound",
  "InvalidAddress.NotFound": "notFound",
  "InvalidGroup.NotFound": "notFound",
  "InvalidKeyPair.NotFound": "notFound",
  "InvalidAMIID.NotFound": "notFound",
  NoSuchResourceException: "notFound",
};

export function classify(e: ProviderHttpError): ErrorClass {
  return classifyByCode(CODES, e);
}

/**
 * An awsJson1_1 error body: `__type` (`"ns#Code"` or `"Code"`) and
 * `message` (or `Message`). EC2's XML errors are read by `providerFetch`'s
 * common shapes (`<Code>`, `<Message>` anywhere), so this returns nothing
 * for them.
 */
export function parseJsonError(
  body: string,
): { code?: string; message?: string } | undefined {
  if (!body.trim().startsWith("{")) return undefined;
  const o = JSON.parse(body) as Record<string, unknown>;
  const type = typeof o.__type === "string" ? o.__type : undefined;
  const code = type?.split("#").pop();
  const message =
    typeof o.message === "string"
      ? o.message
      : typeof o.Message === "string"
        ? o.Message
        : undefined;
  return {
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
  };
}

/** Whether an error is the provider saying the resource is gone. */
export function isNotFound(e: unknown): boolean {
  return isProviderCallError(e) && classify(e) === "notFound";
}
