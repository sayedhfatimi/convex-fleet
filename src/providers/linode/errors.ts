import {
  classifyByCode,
  type ErrorClass,
  type ProviderHttpError,
} from "../../shared/classify.js";

/**
 * Linode's error bodies are `{ errors: [{ reason, field? }] }`, with no
 * code: classification is by status (`defaultClassify`): 401 (the token)
 * and 403 (its scopes) are `credentials`, 429 `rateLimited`, 404
 * `notFound`, other 4xx `validation`, 5xx `transient`.
 *
 * Linode documents no capacity or quota error, so this table is empty
 * until Task 19 records the real replies and proves a matcher; until then
 * `capacity` and `quota` are never returned and failover stays off
 * (`capabilities.failover`).
 */
const CODES: Readonly<Record<string, ErrorClass>> = {};

export function classify(e: ProviderHttpError): ErrorClass {
  return classifyByCode(CODES, e);
}
