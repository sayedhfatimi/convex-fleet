import { afterEach, describe, expect, test } from "vitest";
import { createFakeAdapter } from "./fake.js";
import { adapterFor, registerAdapter, resetAdapters } from "./registry.js";

afterEach(() => resetAdapters());

describe("registry", () => {
  test("a registered adapter serves its provider", () => {
    const fake = createFakeAdapter({ provider: "linode" });
    registerAdapter("linode", fake);
    expect(adapterFor("linode")).toBe(fake);
  });
  test("resetAdapters drops it", () => {
    registerAdapter("vultr", createFakeAdapter({ provider: "vultr" }));
    resetAdapters();
    expect(() => adapterFor("vultr")).toThrow(/no vultr adapter/);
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
