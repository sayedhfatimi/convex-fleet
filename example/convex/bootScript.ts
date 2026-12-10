import { v } from "convex/values";
import { bootScriptArgs } from "../../src/client/index.js";
import { internalQuery } from "./_generated/server";

/**
 * Renders a server's cloud-init, inside the create action, just before the
 * provider call. `params` is the create's `bootParams`: plain, non-secret
 * data. The script is readable through the provider's metadata service, so
 * it holds no long-lived secret; the server's last step POSTs its
 * single-use `bootToken` to `bootedUrl`, which moves its row to `booted`.
 * The token goes in the body: URLs end up in access logs.
 */
export const render = internalQuery({
  args: bootScriptArgs,
  returns: v.string(),
  handler: async (
    _ctx,
    { id, bootedUrl, bootToken, params },
  ): Promise<string> => {
    const role = typeof params.role === "string" ? params.role : "worker";
    // JSON strings are valid YAML double-quoted scalars, so nothing the
    // app passes can break out of its line.
    return [
      "#cloud-config",
      "package_update: true",
      "packages: [curl]",
      "write_files:",
      "  - path: /etc/fleet/server",
      `    content: ${JSON.stringify(`id=${id}\nrole=${role}\n`)}`,
      "runcmd:",
      `  - [curl, -fsS, -X, POST, --retry, "10", -H, "content-type: application/json", -d, ${JSON.stringify(JSON.stringify({ token: bootToken }))}, ${JSON.stringify(bootedUrl)}]`,
      "",
    ].join("\n");
  },
});
