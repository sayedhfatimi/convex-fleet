import { v } from "convex/values";
import { bootScriptArgs } from "../../../src/client/index.js";
import { internalQuery } from "./_generated/server";

/**
 * A live-test server's cloud-init: its only job is to prove the booted
 * signal (C7). The last step POSTs the single-use token in a JSON body,
 * never the URL, to `bootedUrl`. Nothing else is installed: curl ships in
 * every base image the tests use.
 */
export const render = internalQuery({
  args: bootScriptArgs,
  returns: v.string(),
  handler: async (_ctx, { bootedUrl, bootToken }): Promise<string> => {
    // JSON strings are valid YAML double-quoted scalars.
    return [
      "#cloud-config",
      "runcmd:",
      `  - [curl, -fsS, -X, POST, --retry, "10", --retry-all-errors, -H, "content-type: application/json", -d, ${JSON.stringify(JSON.stringify({ token: bootToken }))}, ${JSON.stringify(bootedUrl)}]`,
      "",
    ].join("\n");
  },
});
