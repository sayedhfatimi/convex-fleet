import { describe, expect, test } from "vitest";
import { encodeBootScript } from "./bootScript.js";
import { FleetError } from "./types.js";

const decode = (b64: string) =>
  new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));

describe("encodeBootScript", () => {
  test("base64 encodes the UTF-8 bytes", () => {
    const script = "#!/bin/sh\necho café ✓\n";
    const out = encodeBootScript(script, {
      encoding: "base64",
      maxBytes: 1000,
      gate: "none",
    });
    expect(out).not.toContain("café");
    expect(decode(out)).toBe(script);
  });

  test("plain passes the script through", () => {
    expect(
      encodeBootScript("#!/bin/sh\n", {
        encoding: "plain",
        maxBytes: 1000,
        gate: "none",
      }),
    ).toBe("#!/bin/sh\n");
  });

  test("the limit is on UTF-8 bytes before encoding, inclusive", () => {
    const cap = { encoding: "base64", maxBytes: 4, gate: "none" } as const;
    expect(() => encodeBootScript("abcd", cap)).not.toThrow();
    // "é" is two bytes: 5 bytes in 4 characters.
    let err: unknown;
    try {
      encodeBootScript("abcé", cap);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(FleetError);
    expect((err as FleetError).data.code).toBe("BOOT_SCRIPT_TOO_LARGE");
    // The message gives sizes, never the script.
    expect((err as FleetError).data.message).not.toContain("abc");
    expect((err as FleetError).data.message).toMatch(/5 bytes.*4/);
  });
});
