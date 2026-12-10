/**
 * The live harness runs only against the throwaway deployment named by
 * `FLEET_LIVE_DEPLOYMENT` (`dev:<name>`), and only when `.env.local` (what
 * `bunx convex run` uses) names that same deployment. Nothing is assumed:
 * an unset variable refuses to run.
 */
export const DEPLOYMENT_VAR = "FLEET_LIVE_DEPLOYMENT";

export function liveDeployment(
  env: Readonly<Record<string, string | undefined>>,
  envLocal: string,
): string {
  const want = env[DEPLOYMENT_VAR]?.trim() ?? "";
  if (want === "") {
    throw new Error(
      `set ${DEPLOYMENT_VAR} to the throwaway deployment's name (dev:<name>)`,
    );
  }
  const line = envLocal
    .split("\n")
    .find((l) => l.startsWith("CONVEX_DEPLOYMENT="));
  const have = line?.slice("CONVEX_DEPLOYMENT=".length).split("#")[0]?.trim();
  if (have !== want) {
    throw new Error(
      `.env.local names ${JSON.stringify(have)}, not ${want}: refusing to run`,
    );
  }
  return want;
}
