# Jev in the factory pipeline — evaluation

Reference: docs.typesafe.ai (System One, State, Noul, Score, Confidence, the six patterns).
Audited: `agents/**`, `tools/jev.mjs`, `tools/checkModels.mjs`, `rules/**`,
`tests/tools/jev.test.ts`, `tests/agents/prompts.test.ts`, `opencode.json`, and the runs
under `~/.opencode/factory/runs`.

Status: this records a completed remediation. §1 states what is wired now. §2 records each
finding and what closed it, the three notes (N1–N3) raised in the follow-up pass, the four
second-pass gaps (G1–G4), and the two notes that followed (N4, out of closing N3; N5, out of
closing N4). §3 records the final open item — merge-time `risk_score` — now resolved.

## 1. What is wired

| Surface | Call | Pattern |
|---|---|---|
| `agents/factory.md` §1 | `jev.mjs --preset tier_routing` on a state carrying `request`, `candidate_files`, `units` | noul-screen: `needs_decomposition` first, then `many_units` + `single_concern` (companion Noul) only on a clear yes |
| `agents/factory.md` §2 | `jev.mjs --preset risk_score` per unit | Score (0–2) with a confidence floor, mapped onto spec frontmatter `normal` / `high` |
| `agents/factory.md` §3 | `jev.mjs --preset unit_independence` over `unit_pairs` | speculative fan-out: every pair in one request; `shared_files` settles a pair, `shared_dependency` is read only after |
| `agents/factory.md` §2 and `agents/factory/reviewer.md` | risk tag → review panel scope | routing by confidence: `review` escalates to `high`; escalation is upward only |
| `agents/factory/prompt-adequacy-gate.md` | `jev.mjs --preset adequacy` over an enumerated `criteria` array | fan-out, one Noul per criterion; the gate builds state and holds no verdict of its own |
| `agents/orchestrator.md` evidence gate | `jev.mjs --preset artifact_batch` over `items[]`, before the judge | fan-out: every criterion's artifact in one request; a clear no is `unverifiable` with no judge call |
| `agents/factory.md` §5.5 and `agents/factory/reviewer.md` | `jev.mjs --preset review_panel` over `spec_excerpt`, `diffstat`, `findings`, `risk` | composite scoring: four Scores in one request, normalised by `REVIEW_TOP_LEVEL` and weighted by the unit's risk vector in code |
| `agents/factory.md` §5.5 step 4 | `jev.mjs --preset panel_composite` over `panel_delta` | composite scoring at run level: per-panel weights, one accept/review/reject line shared with the per-unit panel |
| `agents/factory.md` §5.6 | `jev.mjs --preset merge_risk` on the merged diff, then `--preset merge_delta` | delta routing: the merged read never sees the planned score; `merge_delta` escalates on a climbed band, a full-band delta, or an unsettled read |
| `agents/factory.md` run record | `meta.json.jev`, `.units_independence`, `.units_risk`, `.merge_risk` | calibration: raw answers plus per-answer `detail` (`band`, `p`, `margin`, `confidence`) persisted per run |
| `tools/jev.mjs` | per-question thresholds (`SCREEN`, `HIGH`, `GATE`, `LOW`), exit codes `2/3/4`, bounded retry | probability routing: the cost of a false yes sets the bar per action |
| `tools/checkModels.mjs` | `POST /api/alpha/decisions` probe | correct: decisions models are absent from `/models` |
| `rules/cache-hygiene.md` | out-of-band call through `tools/jev.mjs` | correct: keeps Jev off the chat surface |

## 2. Resolved findings

Each finding is closed by a change in the working tree. The "closed by" column names the
construct that carries the fix, not a commit.

| # | Finding | Status | Closed by |
|---|---|---|---|
| F1 | Tiering decided from one unconstrained request string | resolved | `tools/jev.mjs` `PRESETS.tier_routing`: a `needs_decomposition` screen runs on the bare state, and `many_units` / `single_concern` read `units` only on a clear yes |
| F2 | No companion Noul, so `standard` was the dump bin | resolved | `single_concern` is the companion Noul; both-clear-nos now returns `review`, not `standard` (`DECIDERS.tier_routing`, test `refuses to call both-clear-nos standard`) |
| F3 | `unit_independence` was dead code; no parallelism decision | resolved | `agents/factory.md` §3 calls the preset per candidate pair and lets `parallel` / `sequential` / `review` set `depends_on` |
| F4 | One request per pair instead of one request per state | resolved | `PRESETS.unit_independence` takes `unit_pairs` and emits `pair_N_shared_files` / `pair_N_shared_dependency` in a single request |
| F5 | No Score, so nothing was rankable or weightable | resolved | `PRESETS.risk_score` (Score 0–2) replaces the boolean risk switch; it feeds the panel and the spec tag. The adequacy rollup stays all-or-nothing on purpose — see §4 |
| F6 | `jev-decision` was an unused agent adding a model hop | resolved | `agents/jev-decision.md` deleted; all callers invoke `tools/jev.mjs` inline |
| F7 | The adequacy gate had three decision authorities | resolved | `prompt-adequacy-gate.md` step 3 is a state builder with no verdict; `decide('adequacy', answers)` is the sole authority and disagreement is a `NOTE:`, not a veto |
| F8 | Thresholds were global; docs require per-action scaling | resolved | `SCREEN` / `HIGH` / `GATE` / `LOW` bands live per question, and `thresholdFor` reports each answer against the band its decider used |
| F9 | Confidence was never read | resolved | `read()` returns `{band, p, margin, confidence}`; `explain()` writes it per answer and `meta.json.jev.detail` persists it |
| F10 | The highest-stakes gates had no measured judgement | resolved | Both halves shipped. Evidence: `PRESETS.artifact_batch` + `agents/orchestrator.md` step 2. Review: `PRESETS.review_panel` + `agents/factory.md` §5.5, with the per-dimension weights in `REVIEW_WEIGHTS` and the verdict from `panelDecision` |
| F11 | No fallback calibration; degradation was invisible | resolved | `meta.json.jev` carries `preset`, `model`, `answers`, `detail`, `decision`, `source`, and `reason` when `source` is `fallback` |
| F12 | Missing operational guardrails in `jev.mjs` | resolved | Exit codes `2/3/4`, one bounded retry with backoff on 429/5xx, and a 3 s timeout on the stored-key probe |

### N1–N3 — notes from the verification pass

These are corrections to the remediation itself, found while testing it. Unlike F1–F12 they
were not in the original audit; each one is a place where the new code was silently wrong
in a way no test covered.

| # | Note | Status | Closed by |
|---|---|---|---|
| N1 | The adequacy gate passed on an empty enumeration | resolved | `DECIDERS.adequacy` returns `inadequate` when `reads.length === 0`. `every` over `[]` is vacuously true, so a state builder that produced no criteria — the exact failure the gate exists to catch — used to pass. Test: `fails a gate with no criteria to judge` |
| N2 | `explain()` reported every Score answer as unsettled | resolved | `explainOne` dispatches on `score` to `readScore(answer, CONFIDENCE_FLOOR)`. Before, `read()` looked for `.noul`, found none, and wrote `{band:'unsure', p:undefined, confidence:0}` into `meta.json.units_risk` for a settled Score — the one field a calibration pass reads was wrong. Test: `explains a settled Score with its own confidence` |
| N3 | `jev.mjs` failed Code Health on a Complex Method | resolved | Presets, deciders, readers and transport split into named helpers; `tools/jev.mjs` now scores 10.0 with no findings (9.68 before). Markdown agent prompts remain unscoreable by CodeScene, so their review stays manual |

N1 and N2 both share a shape worth naming: a function that summarises an answer was
written for the Noul case and then reused for a type it did not understand. The fix is the
same in both — dispatch on the answer's shape, and make the empty case an explicit verdict
rather than a fold over nothing.

N3 raised a second point that turned out to matter more than its own fix: the reviewer
prompt is not scoreable by CodeScene, so nothing but a test can hold it honest. N4 is the
first consequence of that.

### G1–G4 — gaps found in the follow-up pass

Identified while checking N1–N3; none was part of the original audit. G1–G3 were
expense-or-visibility gaps, not correctness bugs, and are now closed. G4 was already
closed by the time it was written up.

| # | Gap | Status | Closed by |
|---|---|---|---|
| G1 | `artifact_screen` was one request per criterion | resolved | `PRESETS.artifact_batch` takes `items[]` and emits `criterion_N_addresses` for all of them; `DECIDERS.artifact_batch` returns one verdict per index. `agents/orchestrator.md` step 2 sends one call per unit and reads `detail` per index. Each criterion carries its own artifact, so this is many states in one request — fan-out, not one state asked twice |
| G2 | The reviewer had no composite score (F10 remainder) | resolved | `PRESETS.review_panel` asks four Scores in one request; `compositeScores` normalises by `REVIEW_TOP_LEVEL` and weights by `REVIEW_WEIGHTS[risk]`. `agents/factory/reviewer.md` emits the four `Score:` lines as evidence and no verdict |
| G3 | Review scores were not compared across panels | resolved | `PRESETS.panel_composite` takes `panel_delta` of `{ composite, weight }` and returns one composite plus the normalised per-panel weights, through the same `panelDecision` line as the per-unit panel. `agents/factory.md` §5.5 step 4 records it in `meta.json.panel` |
| G4 | `unit_independence` recorded answers nobody read | resolved | `explain()` calls `markUnreadDependencies`, which writes `read: false` on a `shared_dependency` whose pair had shared files. A calibration pass can no longer regress a dependency threshold against an answer that never reached a decider |

G3 is the one that made the weights worth writing down. Two panels with identical
composites and different dimensions are the same number for different reasons, and only the
weight vector distinguishes them. `meta.json.panels[]` keeps `weights` and `dimensions`
beside the composite so a disputed verdict resolves to a weight or a reading, not to a guess.

### N4 — the evaluator prompts inherited a format they no longer fit

`evaluator-security.md` and `evaluator-performance.md` both said "same format as the
per-unit reviewer". That was accurate when the reviewer emitted a flat findings list. Once
the reviewer emitted four `Score:` lines, the same sentence told an evaluator that owns one
dimension to produce four — and the two it does not own would have been either absent or a
fabricated `0`. Downstream, a missing dimension reads as "not scored by this agent" while a
`0` reads as "checked and clean", so the failure mode was a silent false pass on exactly the
dimensions the panel escalates for.

This is N1/N2's shape in prose rather than code: a prompt reused for a shape it does not
own. Each prompt now emits the single `Score:` line for its own dimension, and carries the
same "the supervisor decides" paragraph the reviewer does.

**A judgement call on `normaliseWeights`.** The earlier fix would have split that function
into `isWeightVector` and `isNonNegativeWeight` predicates. It turned out to be dead code —
`reviewWeights` returns the constant table and `panel_composite` normalises inline — so the
predicates would have validated nothing at runtime. They are expressed as a test instead
(`keeps every weight vector normalised`), because `REVIEW_WEIGHTS` is a constant table: a
runtime guard could only fire on a hand-edit, which the test catches earlier and louder. The
invariant that matters is that each vector sums to 1, since the composite is already a 0..1
number and a vector summing to 0.95 would cap a fully-failed panel below the reject line.
Same protection, no dead code, no illusion of validation that is not running.

### N5 — the N4 rule had no guard

N4 ended with an instruction: a prompt that owns one dimension states its own line. Nothing
enforced it. Markdown prompts are not scoreable by CodeScene, and no test read `agents/`, so
the rule lived in §4 as advice a future editor could break without a failure. That is the
same position N4 was in before it was found — the defect was only visible by reading two
files that disagreed.

`tests/agents/prompts.test.ts` turns the rule into a guard. It walks every `agents/**/*.md`
and fails on the phrasings that delegate an output shape — "same format as", "format matches
the", "as the *agent* emits" — so a prompt cannot inherit a sibling's shape by reference
without the suite naming the file and line. Three parts matter:

- It matches the **delegation phrase**, not any mention of another agent. "Apply the same
  checks as the reviewer" is legitimate and passes; the test's own benign cases assert this,
  so tightening the rule later cannot quietly start flagging prose.
- It keeps the exact sentence N4 shipped as a positive case, so the rule is proven to fire on
  the defect it was written for, not just to pass on the current tree.
- It is the one test in the suite whose subject is a prompt, which is why it lives beside the
  prompts rather than in `tests/tools`.

This closes the detectable half. The half it could not reach is a prompt whose stated format is
internally wrong — a single `Score:` line labelled with the wrong dimension, or a scale that
disagrees with `REVIEW_TOP_LEVEL`. That is a consistency question between two files that both
parse fine, so it needed a different test: one that reads the `Score:` lines and compares them
to the constants the decider reads. That test shipped with U2 — it parses every `Score:` line
against `REVIEW_DIMENSIONS` and `REVIEW_TOP_LEVEL`, asserts each prompt's ownership, and carries
negative cases so the check is proven to fire. The "manual review" caveat below is what this
replaced.

## 3. Merge-time `risk_score` — resolved

Risk was scored at planning time and never re-read before merge, even though the artifact
that would settle it — the diff — only exists then. This was the last open item.

**What shipped.** `PRESETS.merge_risk` asks the same three Score levels as `risk_score` on the
merged diff. Its API state excludes `planned_score` on purpose: a model shown the number it is
meant to challenge tends to return it. `PRESETS.merge_delta` is the comparison, and it asks no
questions — its input is `{ planned_score, merged_score, merged_confidence }` and its output
`{ decision, planned_decision, delta, escalate }`. The arithmetic lives in `DECIDERS.merge_delta`,
so no LLM ever compares the two numbers.

**The delta rule as shipped.** `escalate` is true when the merged band is higher than the
planned band, when the delta crosses a full band (`RISK_BAND_WIDTH = 1`), or when the merged
read did not settle against `CONFIDENCE_FLOORS.merge_risk` (0.65, above the planning floor of
0.5). An unsettled read always returns `escalate: true` and decision `review` — never a guess in
either direction. A dropped band is recorded as a note and does not de-escalate: escalation is
upward only. `agents/factory.md` §5.6 routes on `escalate` and records the pair under the
additive `meta.json.merge_risk` key, leaving `units_risk` (the planning read) unchanged so the
delta stays reconstructable.

This is the one place the pipeline catches a unit whose diff turned out to touch more than its
title implied. The reviewer's "risk tag looks wrong" finding is the same signal delivered late
and by impression; a merged-diff score makes it a number, and the delta makes the number a
decision.

## 4. What not to change

- Do not make Jev an agent `model:` or route it through `chat/completions`. The out-of-band
  `tools/jev.mjs` shape is the only one that works, and it leaves the prompt cache intact.
- Do not let an LLM read a probability and decide. Every finding above keeps the verdict
  in `DECIDERS`; the LLM builds state and reports what the script printed.
- Do not let a prompt inherit a sibling's output format by reference. N4 is the case: "same
  format as the per-unit reviewer" was correct until the reviewer's format changed. N5's test
  catches the phrasing *and* checks each stated `Score:` line against `REVIEW_DIMENSIONS` and
  `REVIEW_TOP_LEVEL`, so a prompt that disagrees with the code now fails the suite.
- Do not assume the N5 test makes a prompt correct. It proves a prompt's `Score:` lines name a
  known dimension on the decider's scale, and that each prompt states only the dimensions it
  owns. It cannot read how an evaluator *reaches* its score, or whether its findings justify
  it — that remains prose and stays with the reviewer.
- Do not collapse the band to a single threshold. The three-way split, with `review` as
  its own outcome, is what the factory's gates rely on: a mid-band answer must reach a
  human, never a guess.
- Do not turn the adequacy rollup into a weighted average. Criteria are not
  interchangeable — one unmeasurable criterion is a block, and averaging would let a plan
  buy its way past a missing goal. The additive rule belongs in the reviewer, where
  dimensions are genuinely independent.
- Do not read a Noul's `confidence` as a calibrated probability. A Noul answer has no
  confidence field of its own; `noulConfidence(p) = |2p - 1|` (see `tools/jev.mjs`) is a
  *separation* number that puts it on the same 0..1 scale as a Score or Choice so one
  comparable value can be recorded per answer. At `p = 1` it is 1 because the Noul is
  maximally clear, not because it is 100% likely to be right; at `p = 0.5` it is 0 because
  the question has no answer, not because the model is unconfident. `meta.json.jev.detail[]`
  stores it as `confidence` for Noul presets, so a calibration pass must not compare or
  average it against a Score or Choice `confidence` — a classifier that separates cleanly
  and is often wrong still prints a high number here. Tune Noul thresholds against the
  band decisions they produced, not against this value.
