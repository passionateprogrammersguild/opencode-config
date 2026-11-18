# Jev in the factory pipeline — evaluation

Reference: docs.typesafe.ai (System One, State, Noul, Score, Confidence, the six patterns).
Audited: `agents/**`, `tools/jev.mjs`, `tools/checkModels.mjs`, `rules/**`,
`tests/tools/jev.test.ts`, `opencode.json`, and the runs under `~/.opencode/factory/runs`.

Status: this records a completed remediation. §1 states what is wired now. §2 records each
finding and what closed it, plus the three notes (N1–N3) raised in the follow-up pass.
§3 lists what is still open.

## 1. What is wired

| Surface | Call | Pattern |
|---|---|---|
| `agents/factory.md` §1 | `jev.mjs --preset tier_routing` on a state carrying `request`, `candidate_files`, `units` | noul-screen: `needs_decomposition` first, then `many_units` + `single_concern` (companion Noul) only on a clear yes |
| `agents/factory.md` §2 | `jev.mjs --preset risk_score` per unit | Score (0–2) with a confidence floor, mapped onto spec frontmatter `normal` / `high` |
| `agents/factory.md` §3 | `jev.mjs --preset unit_independence` over `unit_pairs` | speculative fan-out: every pair in one request; `shared_files` settles a pair, `shared_dependency` is read only after |
| `agents/factory.md` §2 and `agents/factory/reviewer.md` | risk tag → review panel scope | routing by confidence: `review` escalates to `high`; escalation is upward only |
| `agents/factory/prompt-adequacy-gate.md` | `jev.mjs --preset adequacy` over an enumerated `criteria` array | fan-out, one Noul per criterion; the gate builds state and holds no verdict of its own |
| `agents/orchestrator.md` evidence gate | `jev.mjs --preset artifact_screen` per criterion, before the judge | noul-screen: a clear no is `unverifiable` with no judge call; `review` defers to the judge |
| `agents/factory.md` run record | `meta.json.jev`, `.units_independence`, `.units_risk` | calibration: raw answers plus per-answer `detail` (`band`, `p`, `margin`, `confidence`) persisted per run |
| `tools/jev.mjs` | per-question thresholds (`SCREEN`, `HIGH`, `GATE`, `LOW`), exit codes `2/3/4`, bounded retry | probability routing: the cost of a false yes sets the bar per action |
| `tools/checkModels.mjs` | `POST /api/alpha/decisions` probe | correct: decisions models are absent from `/models` |
| `rules/cache-hygiene.md` | out-of-band call through `tools/jev.mjs` | correct: keeps Jev off the chat surface |

## 2. Resolved findings

Each finding is closed by a change in the working tree. The "closed by" column names the
construct that carries the fix, not a commit. F10 is the only partial.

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
| F10 | The highest-stakes gates had no measured judgement | partially open | Artifact screen shipped (`PRESETS.artifact_screen` + `agents/orchestrator.md` evidence gate step 2). The reviewer side is still open — see §3 |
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

## 3. What is still open

### F10 remainder — the reviewer has no composite score

The artifact screen closed the evidence half of F10: `agents/orchestrator.md` step 2 now
screens each criterion's artifact against the criterion and hands only `addresses` to the
judge, with `unrelated` settled as `unverifiable` and `review` deferring to the judge. The
review half is untouched.

`agents/factory/reviewer.md` still emits a flat severity-ordered findings list, and
`meta.json.panel_findings` counts `blocker` / `major` / `minor` across the panel. That
throws away the distinction the equal weights imply. Three separate panels produce three
unordered lists, and the supervisor has no code-side rule for combining them — so the
"panel" is three opinions in a row, not a composite.

The composite-scoring pattern is the missing piece: score each dimension independently,
normalise, and combine with weights in code. The dimensions are already named by the
panel: spec compliance, code health, security, performance. Each should be a Score
question, not a findings list, so the weight vector stays visible and adjustable instead
of living in a reviewer's prose.

Two smaller items fall out of the same gap:

- **`elevated` collapses in the frontmatter.** `risk_score` returns `normal | elevated |
  high`, but the spec schema only allows `risk: normal|high`. The supervisor keeps the
  panel decision, so behaviour is correct, but `agents/factory/reviewer.md` opens with
  "the spec's `risk` frontmatter comes from `risk_score`" while the tag cannot represent
  the middle band. Either widen the frontmatter to three values or state in the reviewer
  prompt that the tag is a lossy projection and the supervisor owns the panel.

**Fix shape.** Widen the tag: `risk: normal|elevated|high` in the schema block, and have
`risk_score`'s decider be the only writer. The panel is already keyed on three values in
`agents/factory.md` §2, so the schema is the only place that flattens it. A lossy-projection
comment is the cheaper option but it keeps two sources of truth for the panel.

- **A merge-time decision is still by impression.** Risk is scored at planning time and
  never re-read before merge, even though the artifact that would settle it — the diff —
  only exists then. A `risk_score` call on the merged diff, compared against the planned
  score, is the natural place for probability routing: a higher bar to merge unreviewed
  than to plan.

**Fix shape.** The docs make the rule concrete: thresholds scale with the cost of being
wrong, and the merge has more at stake than the plan. Add a `risk_score` call in the
integration step with a `HIGH`-style band and a higher `CONFIDENCE_FLOOR`, and route on the
delta rather than the absolute value: `merged_score > planned_score` by more than one band
is an escalation to the full panel even when the absolute score is still `elevated`. This
is the one place the pipeline can catch a unit whose diff turned out to touch more than its
title implied — the reviewer's "risk tag looks wrong" finding is the same signal delivered
late and by impression.

### Other gaps found in the follow-up pass

These four were identified while checking N1–N3 and were not part of the original audit.
None of them is a correctness bug; each is a place where the pipeline is more expensive, or
less informative, than the patterns require.

**G1 — `artifact_screen` is one request per criterion.** `agents/orchestrator.md` step 2
loops over criteria and spawns a separate `jev.mjs` call for each. The docs are explicit
that questions sharing a state belong in one request, and that adding questions is close to
free while a round trip is not; the preset already knows how to fan out (`adequacy` maps
`criteria[]` to `criterion_N`). The fix is the same shape: a preset that takes
`[{ criterion, artifact_kind, artifact_excerpt }]` and emits `criterion_N_addresses`, with
the decider returning one verdict per index and the orchestrator reading a single JSON
object. Note the distinction from the docs' warning: splitting is only wrong when the later
questions read the *same* state. Here each criterion has its own artifact, so this is not
one state asked about twice — it is many states, which the API accepts in one request
because every question carries its own `instructions` fields. Worth confirming against the
model's per-question context limit before shipping a 60-criterion unit.

**G2 — The reviewer has no composite score (F10 remainder).** Restated above; the concrete
work is four Score questions in one request — spec compliance, code health, security,
performance — normalised and weighted in the supervisor, with the weight vector written to
`meta.json`. Findings stay as the evidence behind a score, not as a replacement for it.

**G3 — Review scores are not compared across panels.** Once G2 lands, three panels produce
three composite scores with no rule for combining them. The composite-scoring pattern's
point is that the weights are code, so the integration step needs its own weight vector
(security weighted higher than performance for a `high`-risk unit) and a single number in
`meta.json.panel`, kept alongside the per-dimension scores so a bad run can be traced to a
weight rather than guessed at.

**G4 — `unit_independence` asks the dependency question for every pair.** `shared_dependency`
is read only after `shared_files` clears, but it is *asked* always — which is correct
speculative fan-out and should stay. What is missing is the reverse: a pair with shared
files never reaches the dependency answer, so the recorded `detail` for that pair contains
an answer nobody read. `explain()` reports it as if it mattered. Either drop unread answers
from `detail`, or mark them `read: false`, so the calibration pass does not regress a
dependency threshold against answers that never influenced a decision.


## 4. What not to change

- Do not make Jev an agent `model:` or route it through `chat/completions`. The out-of-band
  `tools/jev.mjs` shape is the only one that works, and it leaves the prompt cache intact.
- Do not let an LLM read a probability and decide. Every finding above keeps the verdict
  in `DECIDERS`; the LLM builds state and reports what the script printed.
- Do not collapse the band to a single threshold. The three-way split, with `review` as
  its own outcome, is what the factory's gates rely on: a mid-band answer must reach a
  human, never a guess.
- Do not turn the adequacy rollup into a weighted average. Criteria are not
  interchangeable — one unmeasurable criterion is a block, and averaging would let a plan
  buy its way past a missing goal. The additive rule belongs in the reviewer, where
  dimensions are genuinely independent.
