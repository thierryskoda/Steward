import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeRuntimeDb,
  openRuntimeDb,
  type ISqliteConnection,
} from "../../core/db/sqlite-connection.js";
import { runSqliteMigrations } from "../../core/db/sqlite-migrations.js";
import { clearRuntimeDb, setRuntimeDb } from "../../core/db/runtime-db.js";
import {
  claimCandidateRun,
  createOrGetActiveCandidateRun,
  finishCandidateRun,
  listCandidateRuns,
  recoverInterruptedCandidateRuns,
} from "./candidate-run-store.js";

let projectRoot: string;
let db: ISqliteConnection;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "steward-candidate-store-"));
  db = openRuntimeDb(projectRoot);
  setRuntimeDb(db);
  runSqliteMigrations(db);
});

afterEach(() => {
  clearRuntimeDb();
  closeRuntimeDb(db);
  rmSync(projectRoot, { recursive: true, force: true });
});

describe("candidate run history", () => {
  it("deduplicates an active run and saves the exact verified patch with model call count", () => {
    const commitmentRunId = "e7f703c8-6537-4b43-a71c-3d4dcc215c51";
    const args = { commitmentRunId, commitmentTitle: "Fix offer parsing", now: 1_000 };
    const first = createOrGetActiveCandidateRun(args);
    expect(createOrGetActiveCandidateRun(args)).toEqual({ run: first.run, created: false });
    expect(() =>
      createOrGetActiveCandidateRun({
        ...args,
        commitmentRunId: "ea863a71-33f4-4316-ae8b-47e9a6346759",
      })
    ).toThrow(/already running/);

    claimCandidateRun(first.run.id, 1_100);
    const completed = finishCandidateRun({
      id: first.run.id,
      result: {
        status: "candidate",
        reason: "The current parser drops the count.",
        changedPaths: ["src/parser.py"],
        patch: "diff --git a/src/parser.py b/src/parser.py\n",
        verificationSummary: "make test passed",
      },
      codexCalls: 2,
      now: 1_200,
    });
    expect(completed).toMatchObject({
      status: "candidate",
      codexCalls: 2,
      startedAt: 1_100,
      completedAt: 1_200,
    });
    expect(listCandidateRuns()).toEqual([completed]);
    expect(() => claimCandidateRun(first.run.id, 1_300)).toThrow(/could not be claimed/);
  });

  it("marks an interrupted run failed on restart for an explicit retry", () => {
    const queued = createOrGetActiveCandidateRun({
      commitmentRunId: "e7f703c8-6537-4b43-a71c-3d4dcc215c51",
      commitmentTitle: "Fix offer parsing",
      now: 2_000,
    }).run;
    expect(recoverInterruptedCandidateRuns(2_100)).toBe(1);
    expect(listCandidateRuns()[0]).toMatchObject({
      id: queued.id,
      status: "failed",
      completedAt: 2_100,
    });
  });
});
