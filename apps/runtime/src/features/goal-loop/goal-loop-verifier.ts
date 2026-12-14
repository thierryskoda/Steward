/** Run a project's explicit fast verifier inside the temporary candidate checkout. */
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GoalLoopPackageScriptsSchema } from "./goal-loop-verifier.schemas.js";

export async function verifyGoalLoopProject(
  worktree: string
): Promise<{ passed: boolean; summary: string }> {
  if (process.platform !== "darwin" || /["\\\r\n]/.test(worktree)) {
    return Promise.resolve({
      passed: false,
      summary: "Candidate verification requires a supported macOS sandbox path.",
    });
  }

  let command: string;
  let argv: string[];
  const packagePath = join(worktree, "package.json");
  const makefilePath = join(worktree, "Makefile");
  if (existsSync(packagePath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(packagePath, "utf8"));
    } catch {
      return Promise.resolve({ passed: false, summary: "Project package.json is invalid JSON." });
    }
    if (GoalLoopPackageScriptsSchema.safeParse(parsed).success) {
      command = "pnpm";
      argv = ["verify:fast"];
    } else if (
      existsSync(makefilePath) &&
      /^steward-verify\s*:/m.test(readFileSync(makefilePath, "utf8"))
    ) {
      command = "make";
      argv = ["steward-verify"];
    } else if (existsSync(makefilePath) && /^test\s*:/m.test(readFileSync(makefilePath, "utf8"))) {
      command = "make";
      argv = ["test"];
    } else {
      return Promise.resolve({
        passed: false,
        summary: "Project needs a pnpm verify:fast script or Makefile steward-verify/test target.",
      });
    }
  } else if (
    existsSync(makefilePath) &&
    /^steward-verify\s*:/m.test(readFileSync(makefilePath, "utf8"))
  ) {
    command = "make";
    argv = ["steward-verify"];
  } else if (existsSync(makefilePath) && /^test\s*:/m.test(readFileSync(makefilePath, "utf8"))) {
    command = "make";
    argv = ["test"];
  } else {
    return Promise.resolve({
      passed: false,
      summary: "Project needs a pnpm verify:fast script or Makefile steward-verify/test target.",
    });
  }

  // A test/ directory can otherwise make a non-PHONY `make test` silently do nothing.
  if (command === "make") argv = ["--always-make", ...argv];

  const verifyTmp = join(dirname(worktree), "verify-tmp");
  mkdirSync(verifyTmp, { recursive: true, mode: 0o700 });
  const profile = `(version 1)\n(allow default)\n(deny network*)\n(deny file-write*)\n(allow file-write* (literal "/dev/null") (subpath "${worktree}") (subpath "${verifyTmp}"))`;
  return new Promise((resolve) => {
    execFile(
      "sandbox-exec",
      ["-p", profile, command, ...argv],
      {
        cwd: worktree,
        encoding: "utf8",
        timeout: 15 * 60_000,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          PATH: process.env.PATH,
          HOME: verifyTmp,
          TMPDIR: verifyTmp,
          TMP: verifyTmp,
          TEMP: verifyTmp,
          XDG_CACHE_HOME: verifyTmp,
          COREPACK_HOME:
            process.env.COREPACK_HOME ?? join(process.env.HOME ?? "", ".cache/node/corepack"),
          COREPACK_ENABLE_NETWORK: "0",
          pnpm_config_verify_deps_before_run: "warn",
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONNOUSERSITE: "1",
          LANG: process.env.LANG ?? "C.UTF-8",
          CI: "1",
          NO_COLOR: "1",
        },
      },
      (error, stdout, stderr) => {
        const output = `${stdout}\n${stderr}`.trim().slice(-1_500);
        resolve({
          passed: error === null,
          summary:
            error === null
              ? `Sandboxed ${command} ${argv.join(" ")} passed.`
              : `Sandboxed ${command} ${argv.join(" ")} failed: ${error.message}: ${output}`,
        });
      }
    );
  });
}
