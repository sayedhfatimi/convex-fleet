/**
 * What a stub `fetch` was sent, as one `Request`: `providerFetch` sends a
 * URL and an init (its body buffered), and a stub reads it back whole.
 */
export function asRequest(
  input: RequestInfo | URL,
  init?: RequestInit,
): Request {
  return input instanceof Request ? input : new Request(input, init);
}
