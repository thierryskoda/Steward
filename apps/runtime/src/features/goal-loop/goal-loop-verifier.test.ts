import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { verifyGoalLoopProject } from "./goal-loop-verifier.js";

const fixtureRoot = join(process.cwd(), ".steward", "tmp", "runs", "goal-loop-verifier-tests");

afterEach(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("goal loop project verification", () => {
  it.skipIf(process.platform !== "darwin")(
    "runs a Makefile test target even when a test directory has the same name",
    async () => {
      mkdirSync(fixtureRoot, { recursive: true });
      const projectRoot = mkdtempSync(join(fixtureRoot, "project-"));
      mkdirSync(join(projectRoot, "test"));
      writeFileSync(join(projectRoot, "Makefile"), "test:\n\t@touch verification-ran\n");

      const result = await verifyGoalLoopProject(projectRoot);

      expect(result.passed).toBe(true);
      expect(existsSync(join(projectRoot, "verification-ran"))).toBe(true);
    }
  );
});
