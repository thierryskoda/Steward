import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NextCommitmentRunSchema } from "../next-commitment/next-commitment.schemas.js";
import {
  closeRuntimeDb,
  openRuntimeDb,
  type ISqliteConnection,
} from "../../core/db/sqlite-connection.js";
import { runSqliteMigrations } from "../../core/db/sqlite-migrations.js";
import { clearRuntimeDb, setRuntimeDb } from "../../core/db/runtime-db.js";
import { tryAcquireProjectMutation } from "../../core/project-mutation-gate.js";
import type { ILLMProvider } from "../../core/llm/llm-provider.types.js";
import { createOrGetActiveCandidateRun, listCandidateRuns } from "./candidate-run-store.js";
import { createCandidateRunner } from "./candidate-runner.js";

const fixtureRoot = join(process.cwd(), ".steward", "tmp", "runs", "candidate-runner-tests");
const commitmentRunId = "e7f703c8-6537-4b43-a71c-3d4dcc215c51";
const recommendation = NextCommitmentRunSchema.parse({
  id: commitmentRunId,
  projectSnapshotHash: "fixture-snapshot",
  headSha: null,
  status: "recommendation",
  result: {
    status: "recommendation",
    summary: "Finish the current application path.",
    inspectedProjectPaths: ["AGENTS.md", "src/app.ts"],
    inspectedTaskIds: [],
    evidence: [
      { source: "project-file", location: "src/app.ts", finding: "The value is a placeholder." },
      {
        source: "project-file",
        location: "AGENTS.md",
        finding: "The project goal requires the completed path.",
      },
    ],
    uncertainties: [],
    commitment: {
      title: "Complete the application path",
      whyNow: "It is the next documented task.",
      expectedOutcome: "The application returns its completed value.",
      definitionOfDone: ["The application returns done."],
      firstAction: "Inspect src/app.ts.",
    },
    whyThisWins: "It closes the current gap.",
    strongestCounterargument: "A different task might matter more.",
    alternatives: [],
  },
  stopReason: null,
  createdAt: 1,
  updatedAt: 2,
  startedAt: 1,
  completedAt: 2,
});

let projectRoot: string;
let db: ISqliteConnection;

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: projectRoot, encoding: "utf8" }).trim();
}

beforeEach(() => {
  mkdirSync(fixtureRoot, { recursive: true });
  projectRoot = mkdtempSync(join(fixtureRoot, "project-"));
  mkdirSync(join(projectRoot, "src"));
  writeFileSync(join(projectRoot, ".gitignore"), ".steward/\n");
  writeFileSync(join(projectRoot, "AGENTS.md"), "# Goal\nComplete the application path.\n");
  writeFileSync(join(projectRoot, "src", "app.ts"), "export const app = 'placeholder';\n");
  git(["init", "--quiet", "-b", "main"]);
  git(["config", "user.email", "steward@example.test"]);
  git(["config", "user.name", "Steward Test"]);
  git(["add", "."]);
  git(["commit", "--quiet", "-m", "fixture"]);
  db = openRuntimeDb(projectRoot);
  setRuntimeDb(db);
  runSqliteMigrations(db);
});

afterEach(() => {
  clearRuntimeDb();
  closeRuntimeDb(db);
  rmSync(projectRoot, { recursive: true, force: true });
});

describe("selected recommendation candidate", () => {
  it("uses the selected commitment, counts agent calls, verifies, and saves the applied patch", async () => {
    const prompts: string[] = [];
    const provider: ILLMProvider = {
      async runStructured(run) {
        prompts.push(run.prompt);
        return {
          success: true,
          reason: "exit",
          diagnosticText: "",
          outputText: JSON.stringify({
            status: "work",
            title: "Complete the application path",
            reason: "src/app.ts is a placeholder.",
            evidence: ["src/app.ts: placeholder"],
            task: "Replace placeholder with done.",
            acceptanceCriteria: ["app exports done"],
          }),
        };
      },
      async runMutation(run) {
        prompts.push(run.prompt);
        writeFileSync(join(run.workspace, "src", "app.ts"), "export const app = 'done';\n");
        return { success: true, reason: "exit", diagnosticText: "", outputText: "Done" };
      },
      createConversationId: async () => null,
    };
    const runner = createCandidateRunner({
      projectRoot,
      llmProvider: provider,
      getLatestCurrentCommitment: () => {
        if (recommendation.result?.status !== "recommendation") throw new Error("Invalid fixture");
        return { id: recommendation.id, commitment: recommendation.result.commitment };
      },
      getCodingRules: () => "Prefer clear return values.",
      verify: async (worktree) => ({
        passed: readFileSync(join(worktree, "src", "app.ts"), "utf8").includes("export const app"),
        summary: "Fixture verification passed",
      }),
    });
    const queued = createOrGetActiveCandidateRun({
      commitmentRunId,
      commitmentTitle:
        recommendation.result?.status === "recommendation"
          ? recommendation.result.commitment.title
          : "unknown",
      now: 1,
    }).run;
    const finished = await runner.process(queued.id, commitmentRunId);

    expect(prompts[0]).toContain("The application returns its completed value.");
    expect(prompts[0]).toContain("Prefer clear return values.");
    expect(prompts[1]).toContain("Prefer clear return values.");
    expect(finished.status).toBe("candidate");
    expect(finished.codexCalls).toBe(2);
    expect(finished.result).toMatchObject({
      status: "candidate",
      changedPaths: ["src/app.ts"],
      verificationSummary: "Fixture verification passed",
    });
    expect(finished.result?.status === "candidate" ? finished.result.patch : "").toContain(
      "+export const app = 'done';"
    );
    expect(readFileSync(join(projectRoot, "src", "app.ts"), "utf8")).toBe(
      "export const app = 'done';\n"
    );
    expect(listCandidateRuns()).toEqual([finished]);
  });

  it("rejects a stale recommendation before queuing work", () => {
    const runner = createCandidateRunner({
      projectRoot,
      llmProvider: {
        runStructured: async () => {
          throw new Error("should not run");
        },
        runMutation: async () => {
          throw new Error("should not run");
        },
        createConversationId: async () => null,
      },
      getLatestCurrentCommitment: () => null,
      getCodingRules: () => "",
      verify: async () => ({ passed: true, summary: "unused" }),
    });
    expect(() => runner.start(commitmentRunId)).toThrow(/no longer current/);
    expect(listCandidateRuns()).toEqual([]);
  });

  it("does not call AI while another Steward writer owns the project", async () => {
    const release = tryAcquireProjectMutation(projectRoot);
    expect(release).not.toBeNull();
    const queued = createOrGetActiveCandidateRun({
      commitmentRunId,
      commitmentTitle: "Complete the application path",
      now: 1,
    }).run;
    const runner = createCandidateRunner({
      projectRoot,
      llmProvider: {
        runStructured: async () => {
          throw new Error("AI should not run");
        },
        runMutation: async () => {
          throw new Error("AI should not run");
        },
        createConversationId: async () => null,
      },
      getLatestCurrentCommitment: () => {
        if (recommendation.result?.status !== "recommendation") throw new Error("Invalid fixture");
        return { id: recommendation.id, commitment: recommendation.result.commitment };
      },
      getCodingRules: () => "",
      verify: async () => ({ passed: true, summary: "unused" }),
    });
    try {
      const finished = await runner.process(queued.id, commitmentRunId);
      expect(finished).toMatchObject({
        status: "blocked",
        codexCalls: 0,
        result: { status: "blocked", reasonCode: "already_running" },
      });
    } finally {
      release?.();
    }
  });
});
