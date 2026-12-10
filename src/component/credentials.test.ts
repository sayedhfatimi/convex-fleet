/// <reference types="vite/client" />
import { describe, expect, test } from "vitest";
import * as credentials from "./credentials.js";

/**
 * The component's own modules (not tests, not generated code), as text:
 * read at build time, so the edge runtime needs no file system.
 */
const sources = import.meta.glob<string>(
  ["./**/*.ts", "!./**/*.test.ts", "!./_generated/**"],
  { query: "?raw", import: "default", eager: true },
);

/** `text` without its comments, so prose about the handle doesn't count. */
const code = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("the credentials handle's one route", () => {
  test("the modules are all read", () => {
    const names = Object.keys(sources);
    for (const name of [
      "./adopt.ts",
      "./calls.ts",
      "./credentials.ts",
      "./reconcile.ts",
      "./sweep.ts",
    ]) {
      expect(names).toContain(name);
    }
  });

  test("credentials.ts exports no generic handle caller", () => {
    expect(Object.keys(credentials)).not.toContain("callHandle");
  });

  test("only forAccount (through fromHandle) asks the app's credentials handle", () => {
    const own = code(sources["./credentials.ts"] as string);
    // The handle is read once, in `fromHandle`, which `forAccount` alone calls.
    expect(own.match(/\bconfig\.credentials\b/g)).toHaveLength(1);
    const fromHandle = own.slice(own.indexOf("async function fromHandle"));
    expect(fromHandle.slice(0, fromHandle.indexOf("\n}\n"))).toMatch(
      /\bconfig\.credentials\b/,
    );
    expect(own.match(/\bfromHandle\(/g)).toHaveLength(2); // its definition and forAccount's call
    expect(own).not.toMatch(/^export\s+(async\s+)?function\s+fromHandle\b/m);

    for (const [name, text] of Object.entries(sources)) {
      if (name === "./credentials.ts") continue;
      const src = code(text);
      // No generic handle caller, and no handle read off a config.
      expect(src, name).not.toMatch(/\bcallHandle\b/);
      expect(src, name).not.toMatch(/\bfromHandle\b/);
      // `.credentials` only on what `forAccount` returned.
      for (const m of src.matchAll(/(\w+)\s*(?:\?\.|\.)\s*credentials\b/g)) {
        expect(`${name}: ${m[0]}`).toBe(`${name}: access.credentials`);
      }
      // No `credentials` destructured from a config, nor passed to a run call.
      expect(src, name).not.toMatch(/\{[^{}]*\bcredentials\b[^{}]*\}\s*=/);
      expect(src, name).not.toMatch(/\brun(Query|Action)\([^;]*credentials/);
    }
  });
});
