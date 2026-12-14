import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type {
  ILLMMutationRunArgs,
  ILLMProvider,
  ILLMRunResult,
  ILLMStructuredRunArgs,
} from "../../core/llm/llm-provider.types.js";
import { runGoalLoop } from "./goal-loop-runner.js";

const fixtureRoot = join(process.cwd(), ".steward", "tmp", "runs", "goal-loop-runner-tests");
const selection = {
  status: "work" as const,
  title: "Finish the current application path",
  reason: "The project goal names this unfinished path.",
  evidence: ["AGENTS.md states the goal", "src/app.ts is a placeholder"],
  task: "Replace the placeholder with a working implementation.",
  acceptanceCriteria: ["src/app.ts exports the completed value"],
};
let projectRoot: string;

function git(args: string[], cwd = projectRoot): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function success(outputText: string): ILLMRunResult {
  return { outputText, diagnosticText: "", reason: "exit", success: true };
}

function createProvider(args: {
  selection?: object;
  onMutation?: (run: ILLMMutationRunArgs) => void;
  onStructured?: (run: ILLMStructuredRunArgs) => void | Promise<void>;
}): { provider: ILLMProvider; calls: { structured: number; mutation: number } } {
  const calls = { structured: 0, mutation: 0 };
  return {
    calls,
    provider: {
      async runStructured(run): Promise<ILLMRunResult> {
        calls.structured += 1;
        await args.onStructured?.(run);
        return success(JSON.stringify(args.selection ?? selection));
      },
      async runMutation(run): Promise<ILLMRunResult> {
        calls.mutation += 1;
        args.onMutation?.(run);
        return success("Completed candidate edit.");
      },
      createConversationId(): Promise<string | null> {
        return Promise.resolve(null);
      },
    },
  };
}

function runWith(
  provider: ILLMProvider,
  args?: {
    maxChangedFiles?: number;
    verify?: (worktree: string) => Promise<{ passed: boolean; summary: string }>;
  }
): ReturnType<typeof runGoalLoop> {
  return runGoalLoop({
    projectRoot,
    llmProvider: provider,
    quietMs: 0,
    maxChangedFiles: args?.maxChangedFiles ?? 3,
    commitment: undefined,
    codingRules: undefined,
    verify:
      args?.verify ?? (async () => ({ passed: true, summary: "Fixture verification passed" })),
  });
}

beforeEach(() => {
  mkdirSync(fixtureRoot, { recursive: true });
  projectRoot = mkdtempSync(join(fixtureRoot, "steward-goal-loop-project-"));
  mkdirSync(join(projectRoot, "src"));
  writeFileSync(join(projectRoot, ".gitignore"), ".steward/\nnode_modules/\n");
  writeFileSync(join(projectRoot, "AGENTS.md"), "# Project goal\nComplete the application path.\n");
  writeFileSync(join(projectRoot, "README.md"), "# Fixture project\n");
  writeFileSync(join(projectRoot, "src", "app.ts"), "export const app = 'placeholder';\n");
  git(["init", "--quiet", "-b", "main"]);
  git(["config", "user.email", "steward@example.test"]);
  git(["config", "user.name", "Steward Test"]);
  git(["add", ".gitignore", "AGENTS.md", "README.md", "src/app.ts"]);
  git(["commit", "--quiet", "-m", "fixture"]);
});

describe("goal loop with existing project changes", () => {
  it("extends an already modified file without replacing its earlier staged version", async () => {
    writeFileSync(join(projectRoot, "src", "app.ts"), "export const app = 'human baseline';\n");
    git(["add", "src/app.ts"]);
    const { provider } = createProvider({
      onStructured(run) {
        expect(readFileSync(join(run.workspace, "src", "app.ts"), "utf8")).toBe(
          "export const app = 'human baseline';\n"
        );
      },
      onMutation(run) {
        writeFileSync(
          join(run.workspace, "src", "app.ts"),
          "export const app = 'human + agent';\n"
        );
      },
    });
    const result = await runWith(provider);
    expect(result.status).toBe("candidate");
    expect(git(["show", ":src/app.ts"])).toBe("export const app = 'human baseline';");
    expect(readFileSync(join(projectRoot, "src", "app.ts"), "utf8")).toBe(
      "export const app = 'human + agent';\n"
    );
  });

  it("builds from current dirty files and applies only the verified patch without staging human work", async () => {
    const head = git(["rev-parse", "HEAD"]);
    writeFileSync(join(projectRoot, "README.md"), "# Human work in progress\n");
    writeFileSync(join(projectRoot, "notes.txt"), "Keep this untracked note.\n");
    const { provider } = createProvider({
      onStructured(run) {
        expect(run.workspace).not.toBe(projectRoot);
        expect(readFileSync(join(run.workspace, "README.md"), "utf8")).toBe(
          "# Human work in progress\n"
        );
        expect(readFileSync(join(run.workspace, "notes.txt"), "utf8")).toBe(
          "Keep this untracked note.\n"
        );
      },
      onMutation(run) {
        expect(run.workspace).not.toBe(projectRoot);
        writeFileSync(join(run.workspace, "src", "app.ts"), "export const app = 'complete';\n");
      },
    });
    const result = await runWith(provider);
    expect(result.status).toBe("candidate");
    expect(git(["rev-parse", "HEAD"])).toBe(head);
    expect(git(["branch", "--list"])).toBe("* main");
    expect(git(["diff", "--cached", "--name-only"])).toBe("");
    expect(readFileSync(join(projectRoot, "README.md"), "utf8")).toBe("# Human work in progress\n");
    expect(readFileSync(join(projectRoot, "notes.txt"), "utf8")).toBe(
      "Keep this untracked note.\n"
    );
    expect(readFileSync(join(projectRoot, "src", "app.ts"), "utf8")).toBe(
      "export const app = 'complete';\n"
    );
  });

  it("does not apply a candidate when its target file changes during verification", async () => {
    const { provider } = createProvider({
      onMutation(run) {
        writeFileSync(join(run.workspace, "src", "app.ts"), "export const app = 'agent';\n");
      },
    });
    let verificationCalls = 0;
    const result = await runWith(provider, {
      verify: async () => {
        verificationCalls += 1;
        if (verificationCalls === 2) {
          writeFileSync(join(projectRoot, "src", "app.ts"), "export const app = 'human';\n");
        }
        return { passed: true, summary: "Fixture verification passed" };
      },
    });
    expect(verificationCalls).toBe(2);
    expect(result.status).toBe("blocked");
    if (result.status === "blocked") expect(result.reasonCode).toBe("project_changed");
    expect(readFileSync(join(projectRoot, "src", "app.ts"), "utf8")).toBe(
      "export const app = 'human';\n"
    );
    expect(git(["diff", "--cached", "--name-only"])).toBe("");
  });

  it("leaves the project untouched when the isolated candidate fails verification", async () => {
    writeFileSync(join(projectRoot, "README.md"), "# Human work in progress\n");
    const { provider, calls } = createProvider({
      onMutation(run) {
        writeFileSync(join(run.workspace, "src", "app.ts"), "export const app = 'agent';\n");
      },
    });
    let verificationCalls = 0;
    const result = await runWith(provider, {
      verify: async () => {
        verificationCalls += 1;
        return verificationCalls === 1
          ? { passed: true, summary: "Baseline passed" }
          : { passed: false, summary: "Fixture check failed" };
      },
    });
    expect(verificationCalls).toBe(3);
    expect(calls).toEqual({ structured: 1, mutation: 2 });
    expect(result.status).toBe("blocked");
    if (result.status === "blocked") expect(result.reasonCode).toBe("verification_failed");
    expect(readFileSync(join(projectRoot, "src", "app.ts"), "utf8")).toBe(
      "export const app = 'placeholder';\n"
    );
    expect(readFileSync(join(projectRoot, "README.md"), "utf8")).toBe("# Human work in progress\n");
  });

  it("repairs one failed candidate check and applies only the reverified patch", async () => {
    let repairPrompt = "";
    let mutationCalls = 0;
    const { provider, calls } = createProvider({
      onMutation(run) {
        mutationCalls += 1;
        if (mutationCalls === 2) repairPrompt = run.prompt;
        writeFileSync(
          join(run.workspace, "src", "app.ts"),
          mutationCalls === 1
            ? "export const app = 'broken';\n"
            : "export const app = 'complete';\n"
        );
      },
    });
    let verificationCalls = 0;
    const result = await runWith(provider, {
      verify: async (worktree) => {
        verificationCalls += 1;
        const value = readFileSync(join(worktree, "src", "app.ts"), "utf8");
        return value.includes("broken")
          ? { passed: false, summary: "Expected the completed application value" }
          : { passed: true, summary: "Fixture verification passed" };
      },
    });
    expect(result.status).toBe("candidate");
    expect(calls).toEqual({ structured: 1, mutation: 2 });
    expect(verificationCalls).toBe(3);
    expect(repairPrompt).toContain("Expected the completed application value");
    expect(repairPrompt).toContain(selection.task);
    expect(readFileSync(join(projectRoot, "src", "app.ts"), "utf8")).toBe(
      "export const app = 'complete';\n"
    );
    expect(git(["diff", "--cached", "--name-only"])).toBe("");
    expect(git(["branch", "--list"])).toBe("* main");
  });

  it("rejects a repair that touches a protected file before applying anything", async () => {
    let mutationCalls = 0;
    const { provider, calls } = createProvider({
      onMutation(run) {
        mutationCalls += 1;
        writeFileSync(join(run.workspace, "src", "app.ts"), "export const app = 'broken';\n");
        if (mutationCalls === 2) writeFileSync(join(run.workspace, "AGENTS.md"), "# New goal\n");
      },
    });
    const result = await runWith(provider, {
      verify: async (worktree) => {
        const value = readFileSync(join(worktree, "src", "app.ts"), "utf8");
        return value.includes("broken")
          ? { passed: false, summary: "Application is incomplete" }
          : { passed: true, summary: "Fixture verification passed" };
      },
    });
    expect(result.status).toBe("blocked");
    if (result.status === "blocked") expect(result.reasonCode).toBe("candidate_invalid");
    expect(calls).toEqual({ structured: 1, mutation: 2 });
    expect(readFileSync(join(projectRoot, "src", "app.ts"), "utf8")).toBe(
      "export const app = 'placeholder';\n"
    );
    expect(readFileSync(join(projectRoot, "AGENTS.md"), "utf8")).toContain(
      "Complete the application path."
    );
  });
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("goal loop runner", () => {
  it("stops before model calls when project verification already fails", async () => {
    const { provider, calls } = createProvider({});
    const result = await runWith(provider, {
      verify: async () => ({ passed: false, summary: "Baseline lacks required data" }),
    });
    expect(result.status).toBe("blocked");
    if (result.status === "blocked") {
      expect(result.reasonCode).toBe("verification_failed");
      expect(result.reason).toContain("before AI work");
    }
    expect(calls).toEqual({ structured: 0, mutation: 0 });
    expect(git(["status", "--porcelain"])).toBe("");
  });

  it("allows only one run per project at a time", async () => {
    let releaseSelection: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      releaseSelection = resolve;
    });
    let selectorEntered: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      selectorEntered = resolve;
    });
    const first = createProvider({
      async onStructured() {
        selectorEntered?.();
        await held;
      },
      onMutation(run) {
        writeFileSync(join(run.workspace, "src", "app.ts"), "export const app = 'complete';\n");
      },
    });
    const firstRun = runWith(first.provider);
    await entered;
    const second = createProvider({});
    const secondResult = await runWith(second.provider);
    releaseSelection?.();
    const firstResult = await firstRun;
    expect(secondResult.status).toBe("blocked");
    if (secondResult.status === "blocked") expect(secondResult.reasonCode).toBe("already_running");
    expect(second.calls).toEqual({ structured: 0, mutation: 0 });
    expect(firstResult.status).toBe("candidate");
  });

  it("leaves one verified change in the selected checkout without creating a branch or commit", async () => {
    const originalHead = git(["rev-parse", "HEAD"]);
    const originalBranches = git(["branch", "--list"]);
    const { provider, calls } = createProvider({
      onStructured(run) {
        expect(run.workspace).not.toBe(projectRoot);
        expect(readFileSync(join(run.workspace, "AGENTS.md"), "utf8")).toContain(
          "Complete the application path."
        );
      },
      onMutation(run) {
        expect(run.workspace).not.toBe(projectRoot);
        writeFileSync(join(run.workspace, "src", "app.ts"), "export const app = 'complete';\n");
      },
    });
    const result = await runWith(provider, {
      verify: async (worktree) => ({
        passed:
          worktree !== projectRoot &&
          ["placeholder", "complete"].some((value) =>
            readFileSync(join(worktree, "src", "app.ts"), "utf8").includes(value)
          ),
        summary: "Fixture verification checked the changed file",
      }),
    });
    expect(result).toMatchObject({
      status: "candidate",
      reason: selection.reason,
      changedPaths: ["src/app.ts"],
      verificationSummary: "Fixture verification checked the changed file",
    });
    if (result.status === "candidate")
      expect(result.patch).toContain("+export const app = 'complete';");
    expect(calls).toEqual({ structured: 1, mutation: 1 });
    expect(git(["rev-parse", "HEAD"])).toBe(originalHead);
    expect(git(["branch", "--list"])).toBe(originalBranches);
    expect(git(["diff", "--cached", "--name-only"])).toBe("");
    expect(readFileSync(join(projectRoot, "src", "app.ts"), "utf8")).toBe(
      "export const app = 'complete';\n"
    );
  });

  it("abstains on no worthwhile work and respects existing edits", async () => {
    const noWork = createProvider({
      selection: { status: "none", reason: "No supported task", evidence: ["AGENTS.md reviewed"] },
    });
    expect((await runWith(noWork.provider)).status).toBe("none");
    expect(git(["status", "--porcelain"])).toBe("");
    writeFileSync(join(projectRoot, "README.md"), "# Human work in progress\n");
    const dirty = createProvider({
      selection: {
        status: "none",
        reason: "Still no supported task",
        evidence: ["Current edits reviewed"],
      },
    });
    const result = await runWith(dirty.provider);
    expect(result.status).toBe("none");
    expect(dirty.calls).toEqual({ structured: 1, mutation: 0 });
    expect(readFileSync(join(projectRoot, "README.md"), "utf8")).toBe("# Human work in progress\n");
  });

  it("blocks protected file edits before verification and leaves the project unchanged", async () => {
    let verificationCalled = false;
    const { provider } = createProvider({
      onMutation(run) {
        writeFileSync(join(run.workspace, "AGENTS.md"), "# Changed goal\n");
      },
    });
    const result = await runWith(provider, {
      verify: async () => {
        verificationCalled = true;
        return { passed: true, summary: "unexpected" };
      },
    });
    expect(result.status).toBe("blocked");
    if (result.status === "blocked") expect(result.reasonCode).toBe("candidate_invalid");
    expect(verificationCalled).toBe(true);
    expect(readFileSync(join(projectRoot, "AGENTS.md"), "utf8")).toBe(
      "# Project goal\nComplete the application path.\n"
    );
    expect(git(["branch", "--list"])).toBe("* main");
  });

  it("blocks a candidate exceeding the file cap", async () => {
    const { provider } = createProvider({
      onMutation(run) {
        writeFileSync(join(run.workspace, "src", "app.ts"), "export const app = 'complete';\n");
        writeFileSync(join(run.workspace, "src", "extra.ts"), "export const extra = true;\n");
      },
    });
    const result = await runWith(provider, { maxChangedFiles: 1 });
    expect(result.status).toBe("blocked");
    expect(existsSync(join(projectRoot, "src", "extra.ts"))).toBe(false);
  });
});
