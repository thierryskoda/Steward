/**
 * Run one bounded Grocery goal-loop candidate with local Python tests as its verifier.
 * The fixed scope is intentionally small until repeated live runs justify a broader one.
 */
import "./load-env.js";
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createGoalLoopCodexCliLlmProvider } from "../src/core/llm/codex-cli-llm-provider.js";
import type { ILLMProvider } from "../src/core/llm/llm-provider.types.js";
import { runGoalLoop, type IGoalLoopResult } from "../src/features/goal-loop/goal-loop-runner.js";

const allowedPaths = new Set([
  "grocery/catalogue/pricing.py",
  "grocery/matching/validation.py",
  "tests/test_quantity_normalization.py",
  "tests/test_catalogue_match_validation.py",
  "tests/test_product_search.py",
]);
const sourcePaths = new Set(["grocery/catalogue/pricing.py", "grocery/matching/validation.py"]);
const scope = `For this Grocery trial, choose one small, reachable correctness issue in package quantity, unit-price parsing, or catalogue-match validation. Trace the actual production caller and data path before choosing. You may edit only grocery/catalogue/pricing.py, grocery/matching/validation.py, tests/test_quantity_normalization.py, tests/test_catalogue_match_validation.py, and tests/test_product_search.py. Change a source file and add or adjust its focused test. If there is no worthwhile task in this scope, return no task. Do not edit any other file.`;
const MAX_WATCH_MINUTES = 240;
const MAX_WATCH_CANDIDATES = 10;
const WATCH_POLL_MS = 30_000;

type IGroceryGoalLoopOptions = { projectRoot: string; watchMinutes: number };
type IGrocerySessionReport = {
  session: number;
  startedAt: string;
  durationSeconds: number;
  codexCalls: number;
  result: IGoalLoopResult;
};

function parseArgs(argv: string[]): IGroceryGoalLoopOptions {
  let projectRoot: string | undefined;
  let watchMinutes = 0;
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`Missing value for ${flag}`);
    if (flag === "--project") {
      if (projectRoot !== undefined) throw new Error("--project may be provided only once.");
      projectRoot = resolve(value);
    } else if (flag === "--watch-minutes") {
      watchMinutes = Number(value);
    } else {
      throw new Error(`Unknown option: ${flag}`);
    }
  }
  if (
    projectRoot === undefined ||
    !Number.isSafeInteger(watchMinutes) ||
    watchMinutes < 0 ||
    watchMinutes > MAX_WATCH_MINUTES
  ) {
    throw new Error(
      `Usage: pnpm goal-loop:grocery --project /absolute/path/to/grocery [--watch-minutes 1-${MAX_WATCH_MINUTES}]`
    );
  }
  return { projectRoot, watchMinutes };
}

function printEvent(value: object): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function verifyGrocery(worktree: string): Promise<{ passed: boolean; summary: string }> {
  if (process.platform !== "darwin" || /["\\\r\n]/.test(worktree)) {
    return Promise.resolve({
      passed: false,
      summary: "Grocery verification requires a supported macOS sandbox path.",
    });
  }

  const tracked = spawnSync("git", ["diff", "--name-only", "-z", "HEAD"], {
    cwd: worktree,
    encoding: "utf8",
    shell: false,
    timeout: 30_000,
  });
  const untracked = spawnSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], {
    cwd: worktree,
    encoding: "utf8",
    shell: false,
    timeout: 30_000,
  });
  if (tracked.status !== 0 || untracked.status !== 0 || tracked.error || untracked.error) {
    return Promise.resolve({
      passed: false,
      summary: "Could not inspect Grocery candidate paths.",
    });
  }
  const paths = `${tracked.stdout}${untracked.stdout}`
    .split("\0")
    .filter((path) => path.length > 0 && path !== ".steward" && !path.startsWith(".steward/"));
  const outsideScope = paths.filter((path) => !allowedPaths.has(path));
  if (
    outsideScope.length > 0 ||
    (paths.length > 0 && !paths.some((path) => sourcePaths.has(path)))
  ) {
    return Promise.resolve({
      passed: false,
      summary: `Grocery candidate left the trial scope: ${outsideScope.join(", ") || "no source change"}`,
    });
  }

  const verifyTmp = join(dirname(worktree), "verify-tmp");
  mkdirSync(verifyTmp, { recursive: true, mode: 0o700 });
  const phase = paths.length === 0 ? "baseline" : "candidate";
  const started = Date.now();
  printEvent({ event: "verification_started", phase, at: new Date(started).toISOString() });
  const profile = `(version 1)
(allow default)
(deny network*)
(deny file-write*)
(allow file-write* (literal "/dev/null") (subpath "${worktree}") (subpath "${verifyTmp}"))`;
  const check = spawnSync(
    "sandbox-exec",
    [
      "-p",
      profile,
      "python3",
      "-m",
      "unittest",
      "tests.test_quantity_normalization",
      "tests.test_catalogue_match_validation",
      "tests.test_catalogue_match_models",
      "tests.test_catalogue_match_service",
      "tests.test_catalogue_match_anchors",
      "tests.test_instacart_saved_normalization",
      "tests.test_package_match_validation",
      "tests.test_package_match_ai",
      "tests.test_product_search",
      "tests.test_search_index_migration",
    ],
    {
      cwd: worktree,
      encoding: "utf8",
      shell: false,
      timeout: 2 * 60_000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        HOME: verifyTmp,
        TMPDIR: verifyTmp,
        TMP: verifyTmp,
        TEMP: verifyTmp,
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONNOUSERSITE: "1",
        LANG: process.env.LANG ?? "C.UTF-8",
      },
    }
  );
  const failureOutput = `${check.stdout ?? ""}\n${check.stderr ?? ""}`.trim().slice(-1_500);
  const result = {
    passed: check.status === 0 && check.error === undefined,
    summary:
      check.status === 0 && check.error === undefined
        ? "Grocery scoped Python tests passed in a macOS filesystem and network sandbox"
        : `Sandboxed Grocery tests failed (exit ${check.status ?? "unknown"}${check.error ? `, ${check.error.message}` : ""}): ${failureOutput}`,
  };
  printEvent({
    event: "verification_finished",
    phase,
    durationSeconds: Math.round((Date.now() - started) / 1000),
    passed: result.passed,
  });
  return Promise.resolve(result);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const provider = createGoalLoopCodexCliLlmProvider();
  let codexCalls = 0;
  let mutationCalls = 0;
  const llmProvider: ILLMProvider = {
    ...provider,
    runStructured: async (input) => {
      codexCalls += 1;
      const started = Date.now();
      printEvent({
        event: "codex_started",
        role: "selection",
        at: new Date(started).toISOString(),
      });
      const result = await provider.runStructured({
        ...input,
        prompt: `${input.prompt}\n\n${scope}`,
      });
      printEvent({
        event: "codex_finished",
        role: "selection",
        durationSeconds: Math.round((Date.now() - started) / 1000),
        success: result.success,
      });
      return result;
    },
    runMutation: async (input) => {
      codexCalls += 1;
      mutationCalls += 1;
      const role = mutationCalls === 1 ? "implementation" : "repair";
      const started = Date.now();
      printEvent({ event: "codex_started", role, at: new Date(started).toISOString() });
      const result = await provider.runMutation({
        ...input,
        prompt: `${input.prompt}\n\n${scope}`,
      });
      printEvent({
        event: "codex_finished",
        role,
        durationSeconds: Math.round((Date.now() - started) / 1000),
        success: result.success,
      });
      return result;
    },
  };
  const run = async (): ReturnType<typeof runGoalLoop> =>
    runGoalLoop({
      projectRoot: args.projectRoot,
      llmProvider,
      quietMs: 5 * 60_000,
      maxChangedFiles: 4,
      commitment: undefined,
      codingRules: undefined,
      verify: verifyGrocery,
    });

  if (args.watchMinutes === 0) {
    const result = await run();
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.status === "blocked") process.exitCode = 2;
    return;
  }

  const startedAt = new Date();
  const deadline = startedAt.getTime() + args.watchMinutes * 60_000;
  const sessions: IGrocerySessionReport[] = [];
  let candidateCount = 0;
  let stopReason = "time_limit";
  let waitingForQuiet = false;
  printEvent({
    event: "watch_started",
    at: startedAt.toISOString(),
    watchMinutes: args.watchMinutes,
    maxCandidates: MAX_WATCH_CANDIDATES,
  });

  while (Date.now() < deadline && candidateCount < MAX_WATCH_CANDIDATES) {
    codexCalls = 0;
    mutationCalls = 0;
    const sessionStarted = Date.now();
    const result = await run();
    if (result.status === "blocked" && result.reasonCode === "not_quiet") {
      if (!waitingForQuiet)
        printEvent({ event: "waiting_for_quiet", at: new Date().toISOString() });
      waitingForQuiet = true;
    } else {
      waitingForQuiet = false;
      const session: IGrocerySessionReport = {
        session: sessions.length + 1,
        startedAt: new Date(sessionStarted).toISOString(),
        durationSeconds: Math.round((Date.now() - sessionStarted) / 1000),
        codexCalls,
        result,
      };
      sessions.push(session);
      printEvent({ event: "session_finished", ...session });
      if (result.status === "candidate") candidateCount += 1;
      if (result.status === "none") {
        stopReason = "no_worthwhile_task";
        break;
      }
      if (result.status === "blocked") {
        stopReason = result.reasonCode;
        process.exitCode = 2;
        break;
      }
    }
    if (candidateCount >= MAX_WATCH_CANDIDATES) {
      stopReason = "candidate_cap";
      break;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await new Promise<void>((resolveSleep) => {
      setTimeout(resolveSleep, Math.min(WATCH_POLL_MS, remainingMs));
    });
  }

  printEvent({
    event: "watch_summary",
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    elapsedMinutes: Math.round((Date.now() - startedAt.getTime()) / 60_000),
    stopReason,
    sessions: sessions.length,
    verifiedCandidates: candidateCount,
    codexCalls: sessions.reduce((total, session) => total + session.codexCalls, 0),
    sessionReports: sessions.map((session) => ({
      session: session.session,
      durationSeconds: session.durationSeconds,
      codexCalls: session.codexCalls,
      status: session.result.status,
      task: session.result.status === "candidate" ? session.result.reason : undefined,
      changedPaths: session.result.status === "candidate" ? session.result.changedPaths : undefined,
      reasonCode: session.result.status === "blocked" ? session.result.reasonCode : undefined,
    })),
  });
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
