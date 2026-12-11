import { afterEach, describe, expect, test } from "vitest";
import { CAPABILITIES } from "./capabilities.js";
import { createFakeAdapter } from "./fake.js";
import { adapterFor, registerAdapter, resetAdapters } from "./registry.js";

afterEach(() => resetAdapters());

const PROVIDERS = [
  "hetzner",
  "aws",
  "vultr",
  "linode",
  "digitalocean",
  "gcp",
] as const;

describe("built-in adapters", () => {
  test.each(PROVIDERS)("%s is wired in", (p) => {
    expect(adapterFor(p).provider).toBe(p);
  });
  test("registerAdapter overrides a built-in, and resetAdapters restores it", () => {
    const builtIn = adapterFor("hetzner");
    const fake = createFakeAdapter({ provider: "hetzner" });
    registerAdapter("hetzner", fake);
    expect(adapterFor("hetzner")).toBe(fake);
    resetAdapters();
    expect(adapterFor("hetzner")).toBe(builtIn);
  });
});

describe("capability constants", () => {
  /** Every object reachable from `o`, `o` included. */
  const objectsIn = (o: unknown): object[] =>
    typeof o === "object" && o !== null
      ? [o, ...Object.values(o).flatMap(objectsIn)]
      : [];

  test("the table and every constant in it are frozen all the way down", () => {
    const all = objectsIn(CAPABILITIES);
    expect(all.length).toBeGreaterThan(30);
    expect(all.filter((o) => !Object.isFrozen(o))).toEqual([]);
  });

  test("a consumer can't change a guard decision by writing to one", () => {
    const caps = CAPABILITIES.hetzner;
    expect(() => {
      (caps.carriers as { server: string }).server = "none";
    }).toThrow(TypeError);
    expect(caps.carriers.server).toBe("labels");
  });
});

describe("registry", () => {
  test("the capabilities table holds each built-in adapter's own constant", () => {
    for (const [provider, caps] of Object.entries(CAPABILITIES)) {
      expect(
        adapterFor(provider as keyof typeof CAPABILITIES).capabilities,
      ).toBe(caps);
    }
    expect(Object.keys(CAPABILITIES).sort()).toEqual([
      "aws",
      "digitalocean",
      "gcp",
      "hetzner",
      "linode",
      "vultr",
    ]);
  });

  test("a registered adapter serves its provider", () => {
    const fake = createFakeAdapter({ provider: "linode" });
    registerAdapter("linode", fake);
    expect(adapterFor("linode")).toBe(fake);
  });
  test("an unknown provider has no adapter", () => {
    expect(() => adapterFor("nope" as never)).toThrow(/no nope adapter/);
  });
  test("each provider has its own slot", () => {
    const a = createFakeAdapter({ provider: "aws" });
    const b = createFakeAdapter({ provider: "hetzner" });
    registerAdapter("aws", a);
    registerAdapter("hetzner", b);
    expect(adapterFor("aws")).toBe(a);
    expect(adapterFor("hetzner")).toBe(b);
  });
});
