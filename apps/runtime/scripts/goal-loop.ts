/**
 * One bounded, reviewable goal-loop candidate for a Git project.
 * Run manually after development has gone quiet; verified edits remain uncommitted.
 */
import "./load-env.js";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { createGoalLoopCodexCliLlmProvider } from "../src/core/llm/codex-cli-llm-provider.js";
import { runGoalLoop } from "../src/features/goal-loop/goal-loop-runner.js";
import { verifyGoalLoopProject } from "../src/features/goal-loop/goal-loop-verifier.js";

const cliArgsSchema = z
  .object({
    projectRoot: z.string().min(1),
    quietMinutes: z.number().int().min(0).max(1_440),
    maxFiles: z.number().int().min(1).max(20),
    watchMinutes: z.number().int().min(0).max(1_440),
    pollSeconds: z.number().int().min(5).max(3_600),
    maxCandidates: z.number().int().min(1).max(10),
  })
  .strict();

function parseArgs(argv: string[]): z.infer<typeof cliArgsSchema> {
  const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  let projectRoot = defaultRoot;
  let quietMinutes = 5;
  let maxFiles = 8;
  let watchMinutes = 0;
  let pollSeconds = 30;
  let maxCandidates = 1;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`Missing value for ${flag}`);
    if (flag === "--project") {
      projectRoot = resolve(value);
    } else if (flag === "--quiet-minutes") {
      quietMinutes = Number(value);
    } else if (flag === "--max-files") {
      maxFiles = Number(value);
    } else if (flag === "--watch-minutes") {
      watchMinutes = Number(value);
    } else if (flag === "--poll-seconds") {
      pollSeconds = Number(value);
    } else if (flag === "--max-candidates") {
      maxCandidates = Number(value);
    } else {
      throw new Error(`Unknown option: ${flag}`);
    }
    index += 1;
  }
  return cliArgsSchema.parse({
    projectRoot,
    quietMinutes,
    maxFiles,
    watchMinutes,
    pollSeconds,
    maxCandidates,
  });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const llmProvider = createGoalLoopCodexCliLlmProvider();
  const run = async (): ReturnType<typeof runGoalLoop> =>
    runGoalLoop({
      projectRoot: args.projectRoot,
      llmProvider,
      quietMs: args.quietMinutes * 60_000,
      maxChangedFiles: args.maxFiles,
      commitment: undefined,
      codingRules: undefined,
      verify: verifyGoalLoopProject,
    });

  if (args.watchMinutes === 0) {
    const result = await run();
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (result.status === "blocked") process.exitCode = 2;
    return;
  }

  const deadline = Date.now() + args.watchMinutes * 60_000;
  let candidateCount = 0;
  let previousBlock: string | null = null;
  while (Date.now() < deadline && candidateCount < args.maxCandidates) {
    const result = await run();
    if (result.status !== "blocked" || result.reasonCode !== previousBlock) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    }
    if (result.status === "none") return;
    if (result.status === "candidate") candidateCount += 1;
    if (result.status === "blocked") {
      previousBlock = result.reasonCode;
      if (result.reasonCode !== "not_quiet") {
        process.exitCode = 2;
        return;
      }
    }
    if (candidateCount >= args.maxCandidates) return;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await new Promise<void>((resolveSleep) => {
      setTimeout(resolveSleep, Math.min(args.pollSeconds * 1_000, remainingMs));
    });
  }
  process.stdout.write(`${JSON.stringify({ status: "blocked", reasonCode: "watch_timeout" })}\n`);
  process.exitCode = 2;
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
