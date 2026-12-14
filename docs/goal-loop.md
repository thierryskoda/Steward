# Code candidates and goal loop

Steward can build one code candidate from a specific **Next commitment** recommendation. In the menubar Settings panel, select a running project, ask Steward to find its next commitment, review the recommendation, then click **Build code candidate**. That click starts one bounded attempt. The agent may select one small code step within the recommendation, implement it in a temporary project copy, run the project's tests, and repair a test failure once. It receives the project's configured coding rules during selection, implementation, and repair. If the exact patch passes, Steward applies it as uncommitted edits to the selected checkout. It does not create a branch, commit, or pull request.

The candidate panel records each attempt in the project's `.steward/state.db`: status, elapsed time, AI call count, changed paths, verification summary, and the exact patch. It also records when the agent abstains or is blocked. A runtime restart marks an interrupted attempt failed so the user can review the checkout and retry. The recommendation is checked again immediately before the attempt; stale recommendations cannot start. Candidates are limited to four changed files and protected project files cannot be edited.

The built-in verifier selects `pnpm verify:fast`, `make steward-verify`, or `make test`, in that order. It runs in a temporary checkout with network access blocked. Projects without one of those commands stop before an AI call. A passing baseline is required. Projects may need a narrower `steward-verify` target when their full suite needs external services.

The CLI commands below remain available for standalone experiments, including the finite Grocery watcher. They do not appear in the candidate history and are not started by the menubar action.

Run one candidate from this repository:

```bash
pnpm goal-loop --quiet-minutes 5
```

Use `--project /absolute/path/to/repository` for another Git checkout. Existing committed, modified, and untracked files can be present. `--max-files` defaults to 8. This prototype runs on macOS, uses the signed-in Codex CLI account, and requires a working `pnpm verify:fast`, `make steward-verify`, or `make test` command and Git ignore rules for dependency artifacts. It blocks projects with `.codex/config.toml`, which can configure additional Codex tools.

Verification must pass in the temporary copy before any Codex call. The named Grocery command below uses a narrower fixed task area and focused tests for an experimental run. It limits candidate edits to pricing and catalogue-match validation plus their focused tests, and runs the related Python tests in a network and filesystem sandbox. Steward's own full suite still fails inside the generic verifier sandbox because it needs native SQLite code and local test sockets.

```bash
pnpm goal-loop:grocery --project /absolute/path/to/grocery
```

This Grocery command makes one candidate per invocation, waits for five minutes of file-tree quiet, and leaves verified changes unstaged for review. Its fixed area is a trial boundary, not a general Grocery verifier. Update the scope and test set only after reviewing live results.

For an unattended two-hour trial, keep the terminal open and run:

```bash
pnpm goal-loop:grocery --project /absolute/path/to/grocery --watch-minutes 120
```

The Grocery watcher runs sequentially, with at most 10 verified candidates. Each new candidate starts from the current checkout, including earlier candidates, after the five-minute quiet check. The terminal prints selection, implementation, and verification progress; a result after each session; and a final summary with session durations, Codex CLI call count, changed files, and stop reason. It stops when time or the candidate cap is reached, when the selector finds no worthwhile task, or on a non-quiet-window failure. The time limit prevents starting a new session after the deadline; one already running may finish later. Leave the terminal open to read the report, because this experimental command does not persist it or appear in the Steward UI.

The runner copies the project's current Git-visible files into a temporary repository under `.steward/tmp/runs/`. It runs the project's verification command on that baseline before calling Codex; an already failing baseline stops the run. Codex then reads and edits the copy. The runner checks the changed paths and patch size, then tests the exact patch in a temporary detached Git worktree with cached dependencies and a macOS sandbox that blocks network access. If candidate verification fails, Codex gets the selected task and failure summary for one repair attempt. The runner checks the repaired patch and verifies it again; a second failure stops the run. Protected-file edits and project conflicts stop without repair. Before applying the verified patch to your checkout, it checks that the affected files still match the snapshot. Existing changes in other files stay intact. No branch or commit is created in your project. The candidate remains unstaged and uncommitted for review. Failed or protected-file candidates are discarded with the temporary copy, leaving your checkout untouched.

Review the result with `git diff` and `git status`. Commit, revise, or discard it using your normal Git workflow. The runner never pushes, merges, deploys, or sends messages. Codex model calls use the signed-in account, so run this only for projects you trust the agent to inspect. The snapshot includes Git-visible files, not ignored local data or dependencies; projects whose verification needs ignored data require an explicit project-specific setup. The snapshot is capped at 10,000 files and 1 GiB.

A finite watch window waits for a quiet checkout and can resume after a candidate:

```bash
pnpm goal-loop --watch-minutes 60 --max-candidates 3 --poll-seconds 30
```

The watcher retries only the quiet-window condition. It stops on a selector no-op, implementation or verification failure, the candidate cap, or the deadline. A quiet file tree does not prove a person or another agent has ended a coding session; unsaved editor work is invisible. Start the loop manually when you have handed off the project, and stop it if someone is still working there.

An interrupted process can leave `.steward/tmp/goal-loop.lock`. If a later run reports that the lock is unavailable, read its `pid` file and check that PID with `ps -p <pid> -o pid=,command=`. Only after confirming the process has exited, remove the `pid` file and use `rmdir` on the lock directory.

The CLI experiment performs one candidate by default or a finite number during a watch window. The menubar action performs one candidate for one reviewed recommendation.
