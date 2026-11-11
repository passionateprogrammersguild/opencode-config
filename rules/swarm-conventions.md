# Swarm conventions

## State machine

Specs move through five folder states under `~/.opencode/specs/`, grouped by topic
(`<topic>` namespaces the specs written from one plan):

```
draft ──→ open ──→ active ──→ done
                    │
                    └──→ blocked ──→ open (unblocked)
```

| Transition | Action | Who |
|------------|--------|-----|
| `draft` → `open` | Spec is ready for work | plan-writer, spec-writer, or factory |
| `open` → `active` | Agent claims the spec | orchestrator |
| `active` → `done` | Implementation + review + verify + **evidence verdict pass** | orchestrator |
| `active` → `blocked` | Work cannot continue | swarm-agent or orchestrator |
| `blocked` → `open` | Blocking issue resolved | orchestrator or user |
| `active` → `open` | Review/verify rejects; needs rework | orchestrator |

## File layout

```
~/.opencode/specs/
├── draft/<topic>/      # Not ready
├── open/<topic>/       # Ready to claim
├── active/<topic>/     # Being worked
├── blocked/<topic>/    # Stalled
├── done/<topic>/       # Complete
└── BOARD.md            # Summary table of all specs
```

Each `<topic>/` folder contains `<topic>_overview.md` (scope, spec order, dependency
graph, shared rules) plus one `<name>.md` per spec.

## Atomic moves

Always use `mv` (same filesystem, atomic on Unix). Never copy then delete.

```
mv specs/open/<topic>/<name>.md specs/active/<topic>/<name>.md
```

## Claim conventions

- An agent claims a spec by moving it from `open/<topic>/` to `active/<topic>/`.
- A spec is claimable only if its dependencies (`depends_on` frontmatter) already
  resolved — those specs are in `done/` or were merged.
- Only one spec per agent at a time.
- Before claiming, check `specs/active/<topic>/` — if it contains files, another
  agent is working; do not claim.
- Write the agent name and timestamp into the spec's `## Findings log` at claim time:

```
## Findings log
- CLAIMED by <agent-name> at <timestamp>
```

## Blocked convention

When a spec is blocked, append to its `## Findings log`:

```
## Findings log
- BLOCKED: <reason> (by <agent-name> at <timestamp>)
```

## BOARD.md format

```markdown
# Spec board
| Topic | Spec | State | Agent | Updated |
|-------|------|-------|-------|---------|
| <topic> | <name> | open | — | <date> |
| <topic> | <name> | active | <agent> | <date> |
```

Keep BOARD.md updated on every state change.

## Evidence

A unit's evidence lives outside the spec tree, in the run record:

```
~/.opencode/factory/runs/<run-id>/evidence/<unit-id>/
├── INDEX.md            # criterion → artifact → verdict table
├── manifest.jsonl      # append-only artifact records
└── <CRITERION>-<kind>.<ext>
```

`active → done` requires `factory/evaluator-evidence` to return `VERDICT: pass`.
See `rules/evidence.md` for the artifact kinds and the minimality rules.