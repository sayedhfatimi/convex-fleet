import { describe, expect, test } from "vitest";
import { DEPLOYMENT_VAR, liveDeployment } from "./deployment.js";

const local = (name: string) =>
  `# Deployment used by \`npx convex dev\`\nCONVEX_DEPLOYMENT=${name} # team: x\n`;

describe("the live harness's deployment", () => {
  test("is named by the env var, and must be the one .env.local names", () => {
    expect(
      liveDeployment(
        { [DEPLOYMENT_VAR]: "dev:throwaway-1" },
        local("dev:throwaway-1"),
      ),
    ).toBe("dev:throwaway-1");
  });

  test("is refused when the env var is unset or empty", () => {
    expect(() => liveDeployment({}, local("dev:throwaway-1"))).toThrow(
      DEPLOYMENT_VAR,
    );
    expect(() =>
      liveDeployment({ [DEPLOYMENT_VAR]: " " }, local("dev:throwaway-1")),
    ).toThrow(DEPLOYMENT_VAR);
  });

  test("is refused when .env.local names another deployment", () => {
    expect(() =>
      liveDeployment(
        { [DEPLOYMENT_VAR]: "dev:throwaway-1" },
        local("dev:someone-elses-2"),
      ),
    ).toThrow("refusing to run");
    expect(() =>
      liveDeployment({ [DEPLOYMENT_VAR]: "dev:throwaway-1" }, ""),
    ).toThrow("refusing to run");
  });
});
