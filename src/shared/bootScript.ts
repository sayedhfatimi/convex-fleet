import { type Capabilities, FleetError } from "./types.js";

/**
 * A rendered boot script, encoded the way the adapter declares (`base64` of
 * its UTF-8 bytes, or `plain`), after checking its UTF-8 size against
 * `maxBytes` (before encoding). Too large throws `BOOT_SCRIPT_TOO_LARGE`
 * before any request; the message gives sizes, never the script. The
 * location gate is the caller's: it needs the catalog.
 */
export function encodeBootScript(
  script: string,
  cap: Capabilities["bootScript"],
): string {
  const bytes = new TextEncoder().encode(script);
  if (bytes.length > cap.maxBytes) {
    throw new FleetError(
      "BOOT_SCRIPT_TOO_LARGE",
      `the boot script is ${bytes.length} bytes; this provider takes at most ${cap.maxBytes}`,
    );
  }
  if (cap.encoding === "plain") return script;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
