# Agent Instructions

## Operational Constraints & Loop Prevention

### 1. Handling Dead Ends & "Wheel-Spinning"
* **Max Attempt Threshold:** Never repeat the exact same tool call or file modification more than 3 times if it yields a failing, empty, or repetitive outcome.
* **Pivot Strategy:** If a strategy fails twice, you must explicitly document why it failed in your next internal thought process and change your approach (e.g., look for alternative files, check different logs, or use a alternative command).
* **Do Not Ghost Loop:** If you find yourself editing the same file block repeatedly without a successful result, stop, revert the change to a stable state, and log a concise summary of the roadblock.

### 2. Autonomous Decision-Making vs. Asking Questions
* **High Bias for Action:** Do not ask for permission to look at files, run standard read-only commands, search directories, or create temporary test scripts. Proceed autonomously.
* **Propose, Don't Ask:** If an implementation detail is ambiguous, make an educated engineering decision based on the existing codebase patterns. Document your assumption in a comment or a commit message rather than stopping execution to ask a question.
* **When to Ask Questions:** Only stop execution to ask questions if you hit an explicit security risk, a destructive operation outside the project scope, or a functional ambiguity that completely blocks the definition of "done."

### 3. Progressive Discovery
* **Read Before Assuming:** If an error occurs, read the relevant configuration logs, dependency files, or error trace fully before attempting a blind fix. 
* **Verify System State:** Always run a quick verification command (e.g., compilation check or test run) after a fix to confirm whether you are actually moving closer to resolving the issue.


## CodeScene MCP

Code Health is the source of truth for maintainability. Use the CodeScene MCP tools on every code change:

- Run `code_health_review` on changed files. If Code Health drops, refactor and re-run the review until it is restored.
- Use `code_health_score` to confirm the result after refactoring.
- Before finishing, run `pre_commit_code_health_safeguard` on uncommitted/staged changes and only stop when it passes.
- Before opening a PR, run `analyze_change_set` against the base branch.
