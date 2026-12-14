/** Build only the current, explicitly selected next commitment as one verified local code candidate. */
import type { ICandidateRun } from "@steward/contracts/schemas";
import { AppError } from "../../core/app-error.js";
import { ERR_NEXT_COMMITMENT_STATE } from "../../core/error-codes.js";
import type { ILLMProvider } from "../../core/llm/llm-provider.types.js";
import { logError, getRuntimeLogger } from "../../core/logger.js";
import { tryAcquireProjectMutation } from "../../core/project-mutation-gate.js";
import type { IGoalLoopCommitment } from "./goal-loop.agent.js";
import {
  claimCandidateRun,
  createOrGetActiveCandidateRun,
  failCandidateRun,
  finishCandidateRun,
  listCandidateRuns,
} from "./candidate-run-store.js";
import { runGoalLoop } from "./goal-loop-runner.js";

type ICandidateRunnerDeps = {
  projectRoot: string;
  llmProvider: ILLMProvider;
  getLatestCurrentCommitment: () => { id: string; commitment: IGoalLoopCommitment } | null;
  getCodingRules: () => string;
  verify: (worktree: string) => Promise<{ passed: boolean; summary: string }>;
};

export function createCandidateRunner(deps: ICandidateRunnerDeps): {
  list: () => ICandidateRun[];
  start: (commitmentRunId: string) => ICandidateRun;
  process: (candidateRunId: string, commitmentRunId: string) => Promise<ICandidateRun>;
} {
  function requireCurrentCommitment(id: string): { id: string; commitment: IGoalLoopCommitment } {
    const current = deps.getLatestCurrentCommitment();
    if (current?.id === id) {
      return current;
    }
    throw new AppError(
      "Recommendation is no longer current. Find the next commitment again.",
      ERR_NEXT_COMMITMENT_STATE,
      {
        requestedRunId: id,
        currentRunId: current?.id ?? null,
      }
    );
  }

  async function process(candidateRunId: string, commitmentRunId: string): Promise<ICandidateRun> {
    let calls = 0;
    let releaseMutation: (() => void) | null = null;
    try {
      claimCandidateRun(candidateRunId, Date.now());
      releaseMutation = tryAcquireProjectMutation(deps.projectRoot);
      if (releaseMutation === null) {
        return finishCandidateRun({
          id: candidateRunId,
          result: {
            status: "blocked",
            reasonCode: "already_running",
            reason: "Another Steward code-writing run is active. Retry after it finishes.",
          },
          codexCalls: 0,
          now: Date.now(),
        });
      }
      const recommendation = requireCurrentCommitment(commitmentRunId);
      const commitment = recommendation.commitment;
      const codingRules = deps.getCodingRules();
      getRuntimeLogger().info({ event: "candidate_run_started", candidateRunId, commitmentRunId });
      const measuredProvider: ILLMProvider = {
        ...deps.llmProvider,
        runStructured: async (input) => {
          calls += 1;
          return deps.llmProvider.runStructured(input);
        },
        runMutation: async (input) => {
          calls += 1;
          return deps.llmProvider.runMutation(input);
        },
      };
      const result = await runGoalLoop({
        projectRoot: deps.projectRoot,
        llmProvider: measuredProvider,
        quietMs: 0,
        maxChangedFiles: 4,
        commitment,
        codingRules,
        verify: deps.verify,
      });
      const finished = finishCandidateRun({
        id: candidateRunId,
        result,
        codexCalls: calls,
        now: Date.now(),
      });
      getRuntimeLogger().info({
        event: "candidate_run_finished",
        candidateRunId,
        commitmentRunId,
        status: result.status,
        codexCalls: calls,
      });
      return finished;
    } catch (error) {
      const reason =
        error instanceof Error && error.message.trim() !== ""
          ? error.message
          : "Candidate run failed without an error message.";
      const failed = failCandidateRun({
        id: candidateRunId,
        reason,
        codexCalls: calls,
        now: Date.now(),
      });
      logError(error, {
        event: "candidate_run_failed",
        component: "goal-loop",
        candidateRunId,
        commitmentRunId,
      });
      return failed;
    } finally {
      releaseMutation?.();
    }
  }

  function start(commitmentRunId: string): ICandidateRun {
    const recommendation = requireCurrentCommitment(commitmentRunId);
    const commitment = recommendation.commitment;
    const queued = createOrGetActiveCandidateRun({
      commitmentRunId,
      commitmentTitle: commitment.title,
      now: Date.now(),
    });
    if (queued.created) {
      void Promise.resolve()
        .then(() => process(queued.run.id, commitmentRunId))
        .catch((error: unknown) => {
          logError(error, {
            event: "candidate_run_background_failed",
            component: "goal-loop",
            candidateRunId: queued.run.id,
            commitmentRunId,
          });
        });
    }
    return queued.run;
  }

  return { list: listCandidateRuns, start, process };
}
