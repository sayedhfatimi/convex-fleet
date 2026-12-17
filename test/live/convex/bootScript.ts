import { v } from "convex/values";
import { bootScriptArgs } from "../../../src/client/index.js";
import { internalQuery } from "./_generated/server";

/** `s` as one single-quoted shell word. */
const shellWord = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * A live-test server's boot script: its only job is to prove the booted
 * signal (C7). The last step POSTs the single-use token in a JSON body,
 * never the URL, to `bootedUrl`. Nothing else is installed: curl ships in
 * every base image the tests use.
 *
 * cloud-init, unless the create's `bootParams` say `shell: true`: GCP runs
 * metadata `startup-script` as a shell script (not cloud-init), at every
 * boot, so a reboot calls the booted URL again and is refused harmlessly
 * (the token is single-use). With `http: true` too (GCP's traffic check,
 * 0.3.0 plan Task 9), it first serves a one-line page on port 80, started
 * only if not already running, so a second boot changes nothing.
 */
export const render = internalQuery({
  args: bootScriptArgs,
  returns: v.string(),
  handler: async (_ctx, { bootedUrl, bootToken, params }): Promise<string> => {
    // The live test's fleet always declares `bootUrlBase`.
    if (bootedUrl === null || bootToken === null) {
      throw new Error("the live test needs bootUrlBase");
    }
    const body = JSON.stringify({ token: bootToken });
    if (params.shell === true) {
      const http =
        params.http === true
          ? [
              "mkdir -p /var/cflt-www && echo ok > /var/cflt-www/index.html",
              "systemctl is-active --quiet cflt-http || systemd-run --unit=cflt-http --working-directory=/var/cflt-www python3 -m http.server 80",
            ]
          : [];
      return [
        "#!/bin/sh",
        ...http,
        `curl -fsS -X POST --retry 10 --retry-all-errors -H 'content-type: application/json' -d ${shellWord(body)} ${shellWord(bootedUrl)}`,
        "",
      ].join("\n");
    }
    // JSON strings are valid YAML double-quoted scalars.
    return [
      "#cloud-config",
      "runcmd:",
      `  - [curl, -fsS, -X, POST, --retry, "10", --retry-all-errors, -H, "content-type: application/json", -d, ${JSON.stringify(body)}, ${JSON.stringify(bootedUrl)}]`,
      "",
    ].join("\n");
  },
});
