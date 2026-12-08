# Evidence contract

Evidence exists to answer one question: **did the unit actually achieve the objectives
it was given?** It is not a progress log, a chat transcript, or a demo reel. Every
artifact must map to a named acceptance criterion and must be checkable by a human or a
judge agent that was not present when it was produced.

## Where evidence lives

Evidence is written **outside the worktree**, into the run record:

```
~/.opencode/factory/runs/<run-id>/evidence/<unit-id>/
├── INDEX.md            # human entry point: one row per criterion, verdict + link
├── manifest.jsonl      # append-only, one JSON object per artifact
├── <criterion>-<kind>.<ext>   # e.g. AC2-cli-transcript.txt
```

Worktrees are deleted after merge; anything written inside one is destroyed and cannot
be inspected later. Never store evidence in the worktree, in `.opencode/**` inside the
repo, or in `/tmp`. `INDEX.md` is the discoverable root: any reader that finds a run
directory finds the verdict table in one hop. `manifest.jsonl` is the machine-readable
form of the same facts.

## Evidence kinds (pick the cheapest that can actually falsify the claim)

| Kind | Artifact | Use when the criterion is about |
|------|----------|--------------------------------|
| `test-log` | captured stdout/stderr of build/test | behavior covered by an automated test |
| `cli-transcript` | plain-text command + output | a CLI/library exit code, stdout, exit status |
| `terminal-shot` | shellwright PNG + `.txt` | human-visible TUI output, prompting, interactive flow |
| `browser-shot` | playwright PNG or accessibility snapshot | a rendered web page, form, route, visual state |
| `http-probe` | status code + body excerpt | an endpoint contract, header, error code |
| `none` | no artifact | criterion is purely internal (e.g. "no public API change") |

Rules of minimality:

1. **One artifact per acceptance criterion.** If one artifact proves two criteria, record
   two manifest entries pointing at the same file — do not take two screenshots.
2. **Text before pixels.** Prefer `test-log` / `cli-transcript` over `terminal-shot`, and
   an accessibility snapshot over a full-page `browser-shot`. A screenshot is justified
   only when a criterion is about what a human sees.
3. **Never both.** Do not capture a terminal screenshot *and* a browser screenshot for
   the same criterion. Do not record a GIF when a still proves the claim.
4. **No evidence is a failure, not a pass.** A criterion with no artifact verdicts as
   `unverifiable`. `unverifiable` blocks merge unless the spec's evidence plan marks the
   criterion `kind: none` with a one-line justification.
5. **Cap:** a unit with more than ~8 artifacts is over-collecting. Fold or drop.

## manifest.jsonl entry

One object per artifact, one line, append-only:

```json
{"criterion":"AC2","kind":"browser-shot","path":"AC2-browser-shot.png","expected":"/checkout shows the total with tax","observed":"Total $21.50 shown; tax line present","command":"playwright: navigate http://localhost:3000/checkout","git_sha":"a1b2c3d","collected_at":"2026-11-11T14:02:11Z","collected_by":"factory/evidence-collector","verdict":"unjudged"}
```

- `expected` comes verbatim from the spec's acceptance criterion. Never restate it.
- `observed` is what the artifact actually shows, in the collector's words. This is the
  one field a judge reads first. Do not claim more than the artifact shows.
- `verdict` is written only by the evidence judge: `met` | `not-met` | `unverifiable`.
  Collectors write `unjudged` and never change it.

## INDEX.md

```markdown
# Evidence — <unit-id> (<spec path>)
| Criterion | Kind | Artifact | Expected | Observed | Verdict |
|---|---|---|---|---|---|
| AC1 | test-log | [AC1-test-log.txt](AC1-test-log.txt) | rate limiter returns 429 after 10 req/s | 429 on request 11 | met |
```

Written by the collector with `verdict: unjudged`, completed by the evidence judge.
A reader must be able to decide "was this met?" from this table alone, without opening
the images.

## Reproducibility

Every artifact records the `git_sha` it was produced at and the `command` that produced
it. If a precondition is needed (dev server, database, fixture), the collector starts it
and records the exact invocation in `INDEX.md` under `## Preconditions`. Evidence that
cannot be reproduced is weaker than evidence that can; when in doubt, prefer the
command-line transcript.

## Separation of duties

- **Producer** (implementor) may attach raw `test-log` output as it works. It never
  judges.
- **Collector** (`factory/evidence-collector`) drives playwright and shellwright, writes
  artifacts, `manifest.jsonl`, and `INDEX.md`. It never edits unit code and never writes
  a verdict.
- **Judge** (`factory/evaluator-evidence`) reads only the spec and the evidence
  directory. It writes verdicts and is the only agent allowed to call a criterion `met`.

An agent never judges the evidence it produced. This is the whole point of the split.

## Staging

playwright and shellwright both stage output in their own temp dirs and expose paths or
`download_url`s. Copy each chosen artifact into the unit's evidence directory
immediately, then record its final relative path in the manifest. Staging paths are not
evidence: they expire, and they are not discoverable from the run record.
