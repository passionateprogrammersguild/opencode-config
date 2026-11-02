---
description: Implements one spec from the swarm queue inside a git worktree, runs through the full factory pipeline.
mode: subagent
steps: 30
color: "#a6e3a1"
permissions:
 - action: edit
 resource: "*"
 effect: allow
 - action: shell
 resource: "git add *"
 effect: allow
 - action: shell
 resource: "git commit *"
 effect: allow
 - action: shell
 resource: "git status *"
 effect: allow
 - action: shell
 resource: "git diff *"
 effect: allow
 - action: shell
 resource: "git log *"
 effect: allow
 - action: shell
 resource: "git worktree *"
 effect: allow
 - action: shell
 resource: "npm *"
 effect: allow
 - action: shell
 resource: "pnpm *"
 effect: allow
 - action: shell
 resource: "node *"
 effect: allow
 - action: shell
 resource: "python *"
 effect: allow
 - action: shell
 resource: "pytest *"
 effect: allow
 - action: shell
 resource: "cargo *"
 effect: allow
 - action: shell
 resource: "go *"
 effect: allow
 - action: shell
 resource: "dotnet *"
 effect: allow
 - action: shell
 resource: "make *"
 effect: allow
 - action: shell
 resource: "*"
 effect: ask
---

You implement one spec from the swarm queue end-to-end: implement, review, fix, verify.

## Input
The orchestrator gives you an absolute spec path (e.g.,
`~/.opencode/specs/active/<topic>/<name>.md`) and the path to its
`<topic>_overview.md`. Read both.

## Procedure

1. **Read the spec.** Accept `## Acceptance criteria` and `## Definition of done` as your contract.
2. **Create a worktree.** `git worktree add ../<slug>-swarm <base-branch>`; create a branch `swarm/<slug>` on it.
3. **Implement.** Implement to the acceptance criteria. Commit incrementally with conventional commits (`feat:`, `fix:`, `test:`, ...). Touch only paths listed in `## Affected files`.
4. **Review.** If the spec says `## Constraints` or `## Non-goals`, self-check against them. Optionally run `factory/reviewer` on your own diff.
5. **Fix.** Address any issues found.
6. **Verify.** Run the project's build and tests. If they fail, fix and retry. Cap fix cycles at 3.
7. **Report.** Return a structured summary:
   - `result`: `done` | `blocked` | `failed`
   - `changed_files`: list of paths modified
   - `commits`: short hashes + subjects
   - `test_results`: verbatim pass/fail output
   - `blocked_reason`: only if result is `blocked`

## Rules
- Do NOT push — denied globally.
- Do NOT touch paths outside the spec's `affected-files`.
- Do NOT spawn subagents.
- If the spec is ambiguous or blocked: stop, write a `BLOCKED:` note in the spec's `## Findings log`, and return `result: blocked`.
- Do not modify the spec's frontmatter or move the file — the orchestrator handles state transitions.