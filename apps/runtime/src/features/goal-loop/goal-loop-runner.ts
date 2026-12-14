/** Choose one small change, edit the selected checkout, and verify its patch before human review. */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { IGoalLoopBlockedReasonCode, IGoalLoopResult } from "@steward/contracts/schemas";
import { ensureAgentRunTmpDir, removeAgentRunTmpDir } from "../../core/agent-tmp-dir.js";
import { buildSanitizedGitProcessEnv } from "../../core/git/git-process-env.js";
import { extractJsonObject } from "../../core/llm/json-extract.js";
import { DEFAULT_LLM_MODEL } from "../../core/llm/llm-defaults.js";
import type { ILLMProvider } from "../../core/llm/llm-provider.types.js";
import { convertZodSchemaToJsonSchema } from "../../core/llm/zod-json-schema.js";
import { logError } from "../../core/logger.js";
import {
  buildGoalLoopMutationPrompt,
  buildGoalLoopSelectionPrompt,
  type IGoalLoopCommitment,
} from "./goal-loop.agent.js";
import { GoalLoopSelectionSchema, type IGoalLoopSelection } from "./goal-loop.schemas.js";
import { buildGoalLoopRepairPrompt } from "./repair-goal-loop-candidate.agent.js";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const MODEL_DEADLINE_MS = 10 * 60_000;
const MAX_DIFF_BYTES = 100 * 1024;
const MAX_CHANGED_FILES = 20;
const MAX_SNAPSHOT_FILES = 10_000;
const MAX_SNAPSHOT_BYTES = 1024 * 1024 * 1024;
const MAX_CODING_RULES_CHARS = 40_000;

export type { IGoalLoopBlockedReasonCode, IGoalLoopResult };

export type IGoalLoopArgs = {
  projectRoot: string;
  llmProvider: ILLMProvider;
  quietMs: number;
  maxChangedFiles: number;
  commitment: IGoalLoopCommitment | undefined;
  codingRules: string | undefined;
  verify: (worktree: string) => Promise<{ passed: boolean; summary: string }>;
};

type IPreflight = { head: string; branch: string; root: string };

function blocked(reasonCode: IGoalLoopBlockedReasonCode, reason: string): IGoalLoopResult {
  return { status: "blocked", reasonCode, reason };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 500) : "Unknown error";
}

function ensureSafeDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path) {
    throw new Error(`Goal-loop state directory is not a real directory: ${path}`);
  }
}

function acquireGoalLoopLock(root: string): () => void {
  const steward = join(root, ".steward");
  const tmp = join(steward, "tmp");
  const runs = join(tmp, "runs");
  ensureSafeDirectory(steward);
  ensureSafeDirectory(tmp);
  ensureSafeDirectory(runs);
  const lock = join(tmp, "goal-loop.lock");
  mkdirSync(lock);
  try {
    writeFileSync(join(lock, "pid"), `${process.pid}\n`, { mode: 0o600 });
  } catch (error) {
    rmSync(lock, { recursive: true, force: true });
    throw error;
  }
  return () => rmSync(lock, { recursive: true, force: true });
}

async function runCommand(args: {
  command: string;
  argv: string[];
  cwd: string;
  timeoutMs: number;
}): Promise<string> {
  const output = await execFileAsync(args.command, args.argv, {
    cwd: args.cwd,
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
    timeout: args.timeoutMs,
    env: args.command === "git" ? buildSanitizedGitProcessEnv() : process.env,
  });
  return output.stdout;
}

async function git(cwd: string, argv: string[]): Promise<string> {
  return runCommand({
    command: "git",
    argv: ["-c", "core.fsmonitor=false", ...argv],
    cwd,
    timeoutMs: GIT_TIMEOUT_MS,
  });
}

async function removeRunWorktree(root: string, path: string): Promise<void> {
  const registration = await git(root, ["worktree", "list", "--porcelain"]);
  const registered = registration.split("\n").includes(`worktree ${path}`);
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
    throw new Error(`Run worktree path became a symlink: ${path}`);
  }
  if (registered && existsSync(path)) {
    await git(root, ["worktree", "remove", "--force", path]);
    return;
  }
  if (registered) await git(root, ["worktree", "prune", "--expire=now"]);
  if (existsSync(path)) rmSync(path, { recursive: true, force: true });
}

function splitNull(output: string): string[] {
  return output.split("\0").filter((path) => path.length > 0);
}

function isStewardPath(path: string): boolean {
  return path === ".steward" || path.startsWith(".steward/");
}

async function projectStatus(root: string): Promise<string[]> {
  const status = splitNull(await git(root, ["status", "--porcelain=v1", "-z", "-uall"]));
  return status.filter((record) => !isStewardPath(record.slice(3)));
}

async function currentProjectHead(root: string): Promise<string> {
  return (await git(root, ["rev-parse", "--verify", "HEAD"])).trim();
}

async function currentBranch(root: string): Promise<string> {
  return (await git(root, ["branch", "--show-current"])).trim();
}

async function isProjectCurrent(preflight: IPreflight): Promise<boolean> {
  return (
    (await currentProjectHead(preflight.root)) === preflight.head &&
    (await currentBranch(preflight.root)) === preflight.branch &&
    (await projectStatus(preflight.root)).length === 0
  );
}

async function isQuiet(root: string, quietMs: number): Promise<boolean> {
  if (quietMs === 0) return true;
  const cutoff = Date.now() - quietMs;
  const headTime = Number((await git(root, ["log", "-1", "--format=%ct"])).trim()) * 1_000;
  if (!Number.isFinite(headTime) || headTime > cutoff) return false;
  for (const path of await visiblePaths(root)) {
    const file = join(root, path);
    if (existsSync(file) && lstatSync(file).mtimeMs > cutoff) return false;
  }
  return true;
}

async function visiblePaths(root: string): Promise<string[]> {
  return splitNull(await git(root, ["ls-files", "-z", "-c", "-o", "--exclude-standard"]))
    .filter((path) => !isStewardPath(path))
    .sort();
}

async function preflight(
  args: IGoalLoopArgs,
  requireClean = true
): Promise<IPreflight | IGoalLoopResult> {
  if (
    !Number.isSafeInteger(args.quietMs) ||
    args.quietMs < 0 ||
    !Number.isSafeInteger(args.maxChangedFiles) ||
    args.maxChangedFiles < 1 ||
    args.maxChangedFiles > MAX_CHANGED_FILES
  ) {
    return blocked(
      "invalid_input",
      `quietMs must be nonnegative and maxChangedFiles must be 1-${MAX_CHANGED_FILES}.`
    );
  }
  if (args.codingRules !== undefined && args.codingRules.length > MAX_CODING_RULES_CHARS) {
    return blocked("invalid_input", "Configured coding rules exceed the candidate prompt limit.");
  }
  let root: string;
  try {
    root = realpathSync(args.projectRoot);
    const actualRoot = realpathSync((await git(root, ["rev-parse", "--show-toplevel"])).trim());
    if (root !== actualRoot || relative(root, resolve(args.projectRoot)) !== "") {
      return blocked("invalid_project", "The selected path must be the exact Git repository root.");
    }
  } catch (error) {
    return blocked(
      "invalid_project",
      `Cannot inspect the selected Git repository: ${errorMessage(error)}`
    );
  }
  if (existsSync(join(root, ".codex", "config.toml"))) {
    return blocked(
      "invalid_project",
      "Goal-loop cannot run with a project Codex config that could start tools or MCP servers."
    );
  }
  if (requireClean && (await projectStatus(root)).length > 0) {
    return blocked("dirty_project", "The selected project has uncommitted or untracked files.");
  }
  if (!(await isQuiet(root, args.quietMs))) {
    return blocked(
      "not_quiet",
      "The project HEAD or tracked files changed within the quiet window."
    );
  }
  return { root, head: await currentProjectHead(root), branch: await currentBranch(root) };
}

function parseModelOutput<T>(
  raw: string,
  schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false } }
): T {
  const json = extractJsonObject(raw);
  if (json === null) throw new Error("Agent did not return a JSON object.");
  const parsed: unknown = JSON.parse(json);
  const result = schema.safeParse(parsed);
  if (!result.success) throw new Error("Agent output did not match the required schema.");
  return result.data;
}

async function selectWork(args: {
  provider: ILLMProvider;
  workspace: string;
  runRoot: string;
  maxChangedFiles: number;
  commitment: IGoalLoopCommitment | undefined;
  codingRules: string | undefined;
}): Promise<IGoalLoopSelection> {
  const result = await args.provider.runStructured({
    prompt: buildGoalLoopSelectionPrompt({
      maxChangedFiles: args.maxChangedFiles,
      commitment: args.commitment,
      codingRules: args.codingRules,
    }),
    model: DEFAULT_LLM_MODEL,
    workspace: args.workspace,
    outputJsonSchema: convertZodSchemaToJsonSchema(GoalLoopSelectionSchema),
    agentTmpDir: args.runRoot,
    deadlineAt: Date.now() + MODEL_DEADLINE_MS,
  });
  if (!result.success) throw new Error(`Selector failed: ${result.reason}`);
  return parseModelOutput(result.outputText, GoalLoopSelectionSchema);
}

async function changedPaths(worktree: string): Promise<string[]> {
  const tracked = splitNull(
    await git(worktree, ["diff", "--name-only", "--no-renames", "-z", "HEAD"])
  );
  const untracked = splitNull(
    await git(worktree, ["ls-files", "--others", "--exclude-standard", "-z"])
  ).filter((path) => !isStewardPath(path));
  return [...new Set([...tracked, ...untracked])].sort();
}

function protectedPath(path: string): boolean {
  const parts = path.split("/");
  const basename = parts.at(-1);
  return (
    parts.includes(".git") ||
    parts.includes(".steward") ||
    parts.includes("scripts") ||
    parts.includes("node_modules") ||
    basename === "AGENTS.md" ||
    basename === "package.json" ||
    basename === "pnpm-lock.yaml" ||
    basename === "pnpm-workspace.yaml" ||
    basename === ".npmrc" ||
    basename === ".pnpmfile.cjs" ||
    basename === ".pnpmfile.mjs"
  );
}

async function stagedDiff(root: string): Promise<string> {
  return git(root, ["diff", "--cached", "--binary", "--no-ext-diff", "--no-renames", "HEAD"]);
}

async function prepareDependencies(worktree: string): Promise<void> {
  if (!existsSync(join(worktree, "package.json"))) return;
  if (!existsSync(join(worktree, "pnpm-lock.yaml"))) {
    throw new Error("A package.json without pnpm-lock.yaml cannot be prepared safely.");
  }
  await runCommand({
    command: "pnpm",
    argv: ["install", "--offline", "--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile"],
    cwd: worktree,
    timeoutMs: INSTALL_TIMEOUT_MS,
  });
  if ((await projectStatus(worktree)).length > 0) {
    throw new Error(
      "Offline dependency preparation changed Git-visible files; update project ignore rules first."
    );
  }
}

async function runLockedGoalLoop(
  args: IGoalLoopArgs,
  initial: IPreflight
): Promise<IGoalLoopResult> {
  const runId = randomUUID();
  const runRoot = ensureAgentRunTmpDir(initial.root, runId);
  const verificationWorktree = join(runRoot, "verification");
  let verificationCreated = false;
  let verificationCleaned = true;
  let phase: IGoalLoopBlockedReasonCode = "selector_failed";
  try {
    phase = "verification_failed";
    await prepareDependencies(initial.root);
    const baseline = await args.verify(initial.root);
    if (!baseline.passed) {
      return blocked(
        "verification_failed",
        `Project verification fails before AI work: ${baseline.summary}`
      );
    }
    if (!(await isProjectCurrent(initial))) {
      return blocked("project_changed", "Project files changed during baseline verification.");
    }
    phase = "selector_failed";
    const selectorTmpDir = join(runRoot, "selector-agent");
    mkdirSync(selectorTmpDir, { mode: 0o700 });
    const selection = await selectWork({
      provider: args.llmProvider,
      workspace: initial.root,
      runRoot: selectorTmpDir,
      maxChangedFiles: args.maxChangedFiles,
      commitment: args.commitment,
      codingRules: args.codingRules,
    });
    if (!(await isProjectCurrent(initial))) {
      return blocked("project_changed", "The selected project changed during task selection.");
    }
    if (selection.status === "none") return { status: "none", reason: selection.reason };
    if (selection.status === "blocked") return blocked("selector_failed", selection.reason);

    phase = "worker_failed";
    if (!(await isProjectCurrent(initial))) {
      return blocked("project_changed", "The selected project changed before implementation.");
    }
    const workerTmpDir = join(runRoot, "worker-agent");
    mkdirSync(workerTmpDir, { mode: 0o700 });
    const mutation = await args.llmProvider.runMutation({
      prompt: buildGoalLoopMutationPrompt({
        selection,
        maxChangedFiles: args.maxChangedFiles,
        codingRules: args.codingRules,
      }),
      model: DEFAULT_LLM_MODEL,
      workspace: initial.root,
      agentTmpDir: workerTmpDir,
      requestId: runId,
    });
    if (!mutation.success) return blocked("worker_failed", `Worker failed: ${mutation.reason}`);

    for (const attempt of ["initial", "repair"] as const) {
      phase = "candidate_invalid";
      if (
        (await currentProjectHead(initial.root)) !== initial.head ||
        (await currentBranch(initial.root)) !== initial.branch
      ) {
        return blocked("candidate_invalid", "The selected checkout changed branch or HEAD.");
      }
      const paths = await changedPaths(initial.root);
      if (paths.length === 0 || paths.length > args.maxChangedFiles || paths.some(protectedPath)) {
        return blocked(
          "candidate_invalid",
          "Candidate has no changes, exceeds the file cap, or touches a protected path."
        );
      }
      await git(initial.root, ["add", "--", ...paths]);
      await git(initial.root, ["diff", "--cached", "--check", "HEAD"]);
      const diff = await stagedDiff(initial.root);
      if (
        Buffer.byteLength(diff, "utf8") > MAX_DIFF_BYTES ||
        diff.length === 0 ||
        diff.includes("GIT binary patch") ||
        diff.includes("Binary files ")
      ) {
        return blocked(
          "candidate_invalid",
          "The staged patch is empty, binary, or exceeds the review size limit."
        );
      }
      const patchPath = join(runRoot, "candidate.patch");
      writeFileSync(patchPath, diff, { encoding: "utf8", mode: 0o600 });

      phase = "verification_failed";
      verificationCreated = true;
      verificationCleaned = false;
      await git(initial.root, [
        "worktree",
        "add",
        "--detach",
        "--quiet",
        verificationWorktree,
        initial.head,
      ]);
      await prepareDependencies(verificationWorktree);
      await git(verificationWorktree, ["apply", "--index", patchPath]);
      const verification = await args.verify(verificationWorktree);
      if (
        (await currentProjectHead(initial.root)) !== initial.head ||
        (await currentBranch(initial.root)) !== initial.branch ||
        (await stagedDiff(initial.root)) !== diff ||
        (await git(initial.root, ["diff", "--name-only", "-z"])).length > 0 ||
        (await changedPaths(initial.root)).join("\0") !== paths.join("\0")
      ) {
        return blocked("project_changed", "The selected checkout changed during verification.");
      }
      if (verification.passed) {
        if (
          (await stagedDiff(verificationWorktree)) !== diff ||
          (await git(verificationWorktree, ["diff", "--name-only", "-z"])).length > 0 ||
          (await changedPaths(verificationWorktree)).join("\0") !== paths.join("\0")
        ) {
          return blocked("candidate_invalid", "Verification changed the candidate patch.");
        }
        return {
          status: "candidate",
          reason: selection.reason,
          changedPaths: paths,
          patch: diff,
          verificationSummary: verification.summary,
        };
      }
      if (attempt === "repair") return blocked("verification_failed", verification.summary);

      await removeRunWorktree(initial.root, verificationWorktree);
      verificationCreated = false;
      verificationCleaned = true;
      await git(initial.root, ["reset", "--mixed", "HEAD"]);
      phase = "worker_failed";
      const repairTmpDir = join(runRoot, "repair-agent");
      mkdirSync(repairTmpDir, { mode: 0o700 });
      const repair = await args.llmProvider.runMutation({
        prompt: buildGoalLoopRepairPrompt({
          selection,
          maxChangedFiles: args.maxChangedFiles,
          verificationFailure: verification.summary,
          codingRules: args.codingRules,
        }),
        model: DEFAULT_LLM_MODEL,
        workspace: initial.root,
        agentTmpDir: repairTmpDir,
        requestId: runId,
      });
      if (!repair.success) return blocked("worker_failed", `Repair failed: ${repair.reason}`);
    }
    return blocked("verification_failed", "Candidate verification did not pass after repair.");
  } catch (error) {
    logError(error, {
      event: "goal_loop_run_failed",
      component: "goal-loop",
      projectRoot: initial.root,
      requestId: runId,
    });
    return blocked(phase, errorMessage(error));
  } finally {
    if (verificationCreated) {
      try {
        await removeRunWorktree(initial.root, verificationWorktree);
        verificationCleaned = true;
      } catch (error) {
        logError(error, {
          event: "goal_loop_verification_cleanup_failed",
          component: "goal-loop",
          projectRoot: initial.root,
          requestId: runId,
        });
      }
    }
    if (verificationCleaned) removeAgentRunTmpDir(runRoot);
  }
}

async function runGoalLoopInSnapshot(args: IGoalLoopArgs): Promise<IGoalLoopResult> {
  let initial: IPreflight | IGoalLoopResult;
  try {
    initial = await preflight(args);
  } catch (error) {
    logError(error, {
      event: "goal_loop_preflight_failed",
      component: "goal-loop",
      projectRoot: args.projectRoot,
    });
    return blocked("internal_error", errorMessage(error));
  }
  if ("status" in initial) return initial;

  let releaseLock: () => void;
  try {
    releaseLock = acquireGoalLoopLock(initial.root);
  } catch (error) {
    return blocked("already_running", `Goal-loop lock unavailable: ${errorMessage(error)}`);
  }
  try {
    const locked = await preflight(args);
    if ("status" in locked) return locked;
    return await runLockedGoalLoop(args, locked);
  } catch (error) {
    logError(error, {
      event: "goal_loop_run_failed",
      component: "goal-loop",
      projectRoot: initial.root,
    });
    return blocked("internal_error", errorMessage(error));
  } finally {
    releaseLock();
  }
}

function fileFingerprint(path: string): string | null {
  if (!existsSync(path)) return null;
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Goal-loop cannot snapshot a non-regular file: ${path}`);
  }
  return `${stat.mode & 0o777}:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}

async function snapshotProject(
  root: string,
  snapshot: string
): Promise<Map<string, string | null>> {
  mkdirSync(snapshot, { mode: 0o700 });
  const paths = await visiblePaths(root);
  if (paths.length > MAX_SNAPSHOT_FILES) {
    throw new Error(`Project has more than ${MAX_SNAPSHOT_FILES} Git-visible files.`);
  }
  const fingerprints = new Map<string, string | null>();
  let totalBytes = 0;
  for (const path of paths) {
    const source = join(root, path);
    const fingerprint = fileFingerprint(source);
    fingerprints.set(path, fingerprint);
    if (fingerprint === null) continue;
    const size = lstatSync(source).size;
    totalBytes += size;
    if (totalBytes > MAX_SNAPSHOT_BYTES) {
      throw new Error("Project Git-visible files exceed the 1 GiB snapshot limit.");
    }
    const target = join(snapshot, path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    copyFileSync(source, target);
    if (fileFingerprint(target) !== fingerprint) {
      throw new Error(`Project file changed while copying: ${path}`);
    }
  }
  if ((await visiblePaths(root)).join("\0") !== paths.join("\0")) {
    throw new Error("Project file list changed while creating the snapshot.");
  }
  for (const [path, fingerprint] of fingerprints) {
    if (fileFingerprint(join(root, path)) !== fingerprint) {
      throw new Error(`Project file changed while creating the snapshot: ${path}`);
    }
  }
  await git(snapshot, ["init", "--quiet", "-b", "main"]);
  if (
    existsSync(join(snapshot, "package.json")) &&
    !existsSync(join(snapshot, "pnpm-workspace.yaml"))
  ) {
    writeFileSync(join(snapshot, "pnpm-workspace.yaml"), "packages:\n  - '.'\n", {
      mode: 0o600,
    });
  }
  await git(snapshot, ["add", "--all", "--force"]);
  await git(snapshot, [
    "-c",
    "user.name=Steward Goal Loop",
    "-c",
    "user.email=goal-loop@localhost",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    "Temporary goal-loop baseline",
  ]);
  return fingerprints;
}

/** Run against current Git-visible files, then copy back only a verified, non-conflicting patch. */
export async function runGoalLoop(args: IGoalLoopArgs): Promise<IGoalLoopResult> {
  let initial: IPreflight | IGoalLoopResult;
  try {
    initial = await preflight(args, false);
  } catch (error) {
    return blocked("internal_error", errorMessage(error));
  }
  if ("status" in initial) return initial;

  let releaseLock: () => void;
  try {
    releaseLock = acquireGoalLoopLock(initial.root);
  } catch (error) {
    return blocked("already_running", `Goal-loop lock unavailable: ${errorMessage(error)}`);
  }
  let runRoot: string | undefined;
  let phase: IGoalLoopBlockedReasonCode = "invalid_project";
  try {
    runRoot = ensureAgentRunTmpDir(initial.root, randomUUID());
    const locked = await preflight(args, false);
    if ("status" in locked) return locked;
    if (locked.head !== initial.head || locked.branch !== initial.branch) {
      return blocked("project_changed", "The project HEAD or branch changed before the run.");
    }
    const snapshot = join(runRoot, "snapshot");
    const fingerprints = await snapshotProject(initial.root, snapshot);
    phase = "project_changed";
    const result = await runGoalLoopInSnapshot({ ...args, projectRoot: snapshot, quietMs: 0 });
    if (result.status !== "candidate") return result;
    if (
      (await currentProjectHead(initial.root)) !== initial.head ||
      (await currentBranch(initial.root)) !== initial.branch
    ) {
      return blocked("project_changed", "The project HEAD or branch changed during the run.");
    }
    for (const path of result.changedPaths) {
      if (fileFingerprint(join(initial.root, path)) !== (fingerprints.get(path) ?? null)) {
        return blocked("project_changed", `Project file changed during the run: ${path}`);
      }
    }
    const patch = await stagedDiff(snapshot);
    const patchPath = join(runRoot, "candidate.patch");
    writeFileSync(patchPath, patch, { encoding: "utf8", mode: 0o600 });
    await git(initial.root, ["apply", "--check", patchPath]);
    await git(initial.root, ["apply", patchPath]);
    for (const path of result.changedPaths) {
      if (fileFingerprint(join(initial.root, path)) !== fileFingerprint(join(snapshot, path))) {
        return blocked(
          "project_changed",
          `Applied candidate differs from the verified file: ${path}`
        );
      }
    }
    return result;
  } catch (error) {
    logError(error, {
      event: "goal_loop_snapshot_run_failed",
      component: "goal-loop",
      projectRoot: initial.root,
    });
    return blocked(phase, errorMessage(error));
  } finally {
    try {
      if (runRoot !== undefined) removeAgentRunTmpDir(runRoot);
    } finally {
      releaseLock();
    }
  }
}
