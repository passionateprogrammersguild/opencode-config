# Agent Instructions

## CodeScene MCP

Code Health is the source of truth for maintainability. Use the CodeScene MCP tools on every code change:

- Run `code_health_review` on changed files. If Code Health drops, refactor and re-run the review until it is restored.
- Use `code_health_score` to confirm the result after refactoring.
- Before finishing, run `pre_commit_code_health_safeguard` on uncommitted/staged changes and only stop when it passes.
- Before opening a PR, run `analyze_change_set` against the base branch.
