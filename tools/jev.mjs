#!/usr/bin/env node
// Call Jev (TypeSafe System One) through OpenRouter's Decisions API.
//
// Jev is a decisions model, not a chat model: it cannot be an agent `model:`.
// Agents call this script and branch on the typed answers it prints.
//
//   node tools/jev.mjs --preset tier_routing      < state.json
//   node tools/jev.mjs --preset unit_independence < state.json
//   node tools/jev.mjs --request body.json        # full {state, questions} body
//
// stdout: { model, answers, decision, detail, usage }; exit 0.
// exit 2: unavailable/model failure.  3: no credential.  4: rate-limited (retried).

import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ENDPOINT = 'https://openrouter.ai/api/alpha/decisions';
// jev-latest was removed from OpenRouter (404 on /models and the decisions API);
// pin the concrete version and let checkModels.mjs probe it for real.
export const DEFAULT_MODEL = 'typesafe/jev-1.14';
const MODEL = process.env.JEV_MODEL ?? DEFAULT_MODEL;

// The docs' starting band: 0.70 and above reads as yes, 0.30 and below as no, and
// only the open interval in between is uncertain. Those are defaults, not policy:
// thresholds scale with the cost of being wrong for each action, so every question
// below may override them. `yes` is the probability that must be reached to act;
// `no` is the probability that must be reached *downward*. Lowering `yes` makes yes
// easier; lowering `no` makes no harder. Bias toward the safe branch by moving the
// threshold away from it.
const BAND = { yes: 0.7, no: 0.3 };

const noul = (q, t, f) => ({ type: 'noul', instructions: q, criteria: { true: t, false: f } });

const score = (q, levels) => ({ type: 'score', instructions: q, criteria: levels });

const band = (p, t = BAND) => (p >= t.yes ? 'yes' : p <= t.no ? 'no' : 'unsure');

// A Noul has no confidence field: |2p - 1| puts it on the same 0..1 scale as a
// Choice or Score so callers can record one comparable number per answer.
export const noulConfidence = (p) => Math.abs(2 * p - 1);

// One read per answer: the band, the raw probability, and how far it sat from the
// threshold it landed on. `margin` is what a calibration pass compares against the
// eventual outcome; without it every 0.71 and 0.99 look identical downstream.
export function read(answers, id, t = BAND) {
  const p = answers?.[id]?.noul;
  if (typeof p !== 'number') return { band: 'unsure', p: undefined, margin: 0, confidence: 0 };
  const b = band(p, t);
  const margin = b === 'yes' ? p - t.yes : b === 'no' ? t.no - p : -Math.min(Math.abs(p - t.yes), Math.abs(p - t.no));
  return { band: b, p, margin, confidence: noulConfidence(p) };
}

// ---------------------------------------------------------------------------
// Presets. Each exports `state` (the fields the questions read) and
// `questions(state)`. `state` is documentation the caller can print; the script
// only reads the JSON it is handed.
//
// Thresholds live per question, because the cost of a false yes differs per
// action. `trivial` skips specs, evidence, review and worktrees, so it demands a
// high yes. `sequential` is cheap and safe, so it is easy to reach. A gate that
// can block a run is held high enough that a mid-band answer stays out.
// ---------------------------------------------------------------------------

const HIGH = { yes: 0.85, no: 0.3 };   // acting here skips real work
const GATE = { yes: 0.85, no: 0.25 };  // pass needs a clear yes; block needs a clear no
// The screen's risky answer is its NO: a clear no on decomposition sends the run
// down the trivial path, which skips specs, evidence and review. Requiring p <= 0.2
// before calling something trivial is the whole point of the screen.
const SCREEN = { yes: 0.6, no: 0.2 };
const LOW = BAND;                      // acting here costs only time
// Score answers report their own confidence; below this the answer is unsettled
// and goes to a person. Kept as one constant so the decider and the recorded
// `detail` cannot disagree about what "settled" meant.
const CONFIDENCE_FLOOR = 0.5;

// The reviewer's four dimensions, one Score each, answered in one request and
// combined here. Weight vectors are code, per the composite-scoring pattern, so
// a ranking that disagrees with the team is fixed by editing a number rather
// than rewriting a reviewer's prose. Higher score = more defect, on a 0..3 scale
// that is normalised by the top level before weighting.
const REVIEW_TOP_LEVEL = 3;
const REVIEW_DIMENSIONS = ['spec_compliance', 'code_health', 'security', 'performance'];

// A `normal` unit is reviewed for correctness first; a `high` unit is one where
// a security miss is the expensive failure, so security outweighs the other
// three and performance is nearly irrelevant next to it.
//
// The vectors are the validation: each must cover exactly REVIEW_DIMENSIONS and
// sum to 1, because the composite is already a 0..1 number and a vector summing
// to 0.95 would cap a fully-failed panel below `reject`. That is asserted in
// `tests/tools/jev.test.ts` rather than checked at runtime — a typo should fail
// the suite, not silently rescale the accept/reject line at review time.
const REVIEW_WEIGHTS = {
  normal: { spec_compliance: 0.35, code_health: 0.35, security: 0.2, performance: 0.1 },
  elevated: { spec_compliance: 0.3, code_health: 0.3, security: 0.3, performance: 0.1 },
  high: { spec_compliance: 0.25, code_health: 0.25, security: 0.45, performance: 0.05 },
};

export const reviewWeights = (risk) => REVIEW_WEIGHTS[risk] ?? REVIEW_WEIGHTS.normal;
export { REVIEW_DIMENSIONS, REVIEW_TOP_LEVEL };

const PRESETS = {
  // Screen first, then decompose — the noul-screen pattern. A request that is
  // plainly one small edit never pays for the decomposition questions, and the
  // questions that do run read a state carrying the files and units they ask
  // about, not a bare sentence.
  tier_routing: {
    state: ['request', 'candidate_files', 'units'],
    // A clear no on the screen goes straight to `trivial` without a second
    // request; the follow-up questions only run when the screen says yes.
    questions: () => ({
      questions: {
        needs_decomposition: noul(
          'Does `request` require changes to more than one file, or work that must be split into separately reviewable pieces?',
          'Two or more files, or clearly separable pieces of work',
          'A single coherent edit that one agent can finish in one pass',
        ),
      },
    }),
    // Asked only when the screen said yes. `single_concern` is the companion
    // Noul: without it, a clear no on both questions is indistinguishable from
    // "the questions did not apply", and both currently fall through to standard.
    followUp: () => ({
      questions: {
        many_units: noul(
          'Can `units` be executed as two or more units that touch disjoint files?',
          'At least two units whose file lists do not overlap',
          'One unit, or every unit shares a file with another',
        ),
        single_concern: noul(
          'Is `request` a single coherent concern that one agent can implement end to end?',
          'One feature, fix, or change with one definition of done',
          'Several independent concerns that could ship separately',
        ),
      },
    }),
  },

  // One request per candidate pair set: `unit_pairs` is [[files_a, files_b], ...]
  // and every pair is judged in the same call, the way `adequacy` maps criteria.
  // Asking a shared-file question is the cheap way to find an unsafe schedule;
  // dependency only matters once files are known to be disjoint.
  unit_independence: {
    state: ['unit_pairs'],
    questions: (state) => ({
      questions: Object.fromEntries(
        (state.unit_pairs ?? []).flatMap(([a, b], index) => [
          [`pair_${index}_shared_files`, noul(
            { left: a, right: b, question: 'Do `left` and `right` contain any of the same file paths?' },
            'At least one path appears in both lists',
            'The two lists are disjoint',
          )],
          [`pair_${index}_shared_dependency`, noul(
            { left: a, right: b, question: 'Does the work in `right` depend on code that `left` introduces?' },
            'Order matters: right cannot start until left lands',
            'Either order works; no introduced symbol is used',
          )],
        ]),
      ),
    }),
  },

  // One Noul per criterion: the fan-out pattern. The state carries `criteria` (an
  // array of strings); every criterion is judged independently and none of them
  // sees another's answer.
  adequacy: {
    state: ['criteria'],
    questions: (state) => ({
      questions: Object.fromEntries(
        (state.criteria ?? []).map((criterion, index) => [
          `criterion_${index}`,
          noul(
            { criterion, question: 'Can an outside judge decide whether `criterion` is met from one artifact?' },
            'States an observable outcome: exit code, file content, HTTP status, rendered state',
            'A vague aspiration such as "works well"; no artifact could settle it',
          ),
        ]),
      ),
    }),
  },

  // Artifact screen: asked before a judge spends tokens reading a file. A clear
  // no is `unverifiable` with no further model work.
  //
  // The orchestrator's evidence gate uses `artifact_batch`, which is this question
  // repeated per item in one request. This single-criterion form stays as the
  // path for a standalone check — one artifact pasted by hand, or a re-screen of
  // a criterion whose evidence was replaced — so that case does not need a
  // one-element `items[]` to say one thing.
  artifact_screen: {
    state: ['criterion', 'artifact_kind', 'artifact_excerpt'],
    questions: () => ({
      addresses_criterion: noul(
        { criterion: '`criterion`', kind: '`artifact_kind`', artifact: '`artifact_excerpt`' },
        'The artifact shows the outcome the criterion names',
        'The artifact is unrelated, empty, or shows a different behavior',
      ),
    }),
  },

  // Batch artifact screen: one request for every criterion on the unit. Each
  // question carries its own criterion and excerpt, so this is many states in
  // one request, which is what the fan-out pattern allows. A per-criterion loop
  // would pay a round trip per criterion for the same total state.
  artifact_batch: {
    state: ['items'],
    questions: (state) => ({
      questions: Object.fromEntries(
        (state.items ?? []).map((item, index) => [
          `criterion_${index}_addresses`,
          noul(
            {
              criterion: item.criterion,
              kind: item.artifact_kind,
              artifact: item.artifact_excerpt,
            },
            'The artifact shows the outcome the criterion names',
            'The artifact is unrelated, empty, or shows a different behavior',
          ),
        ]),
      ),
    }),
  },

  // One request for the whole panel: four Scores, one per dimension, all read
  // against the same `spec_excerpt`, `diffstat` and `findings`. Findings are the
  // evidence behind each score, not a replacement for it — this is the
  // composite-scoring pattern's "score each dimension separately" half.
  review_panel: {
    state: ['spec_excerpt', 'diffstat', 'findings', 'risk'],
    questions: () => ({
      questions: {
        spec_compliance: score('How far does `diffstat` and `findings` fall short of `spec_excerpt`?', [
          'Nothing missing: every acceptance criterion and definition-of-done item is met',
          'Minor gaps: a criterion is partially met, or a convention is bent',
          'Major gaps: a criterion is unmet, or the change does something the spec forbids',
          'Does not implement the spec, or the diff contradicts it',
        ]),
        code_health: score('How unhealthy is the code in `findings`?', [
          'Clean: no Code Health degradation, nothing a reviewer would call back',
          'Localized: a naming, duplication, or complexity problem confined to the change',
          'Broad: Code Health regressed, or the structure forces the next change to fight it',
          'Unmaintainable: the change makes the file worse than it was, or Code Health dropped hard',
        ]),
        security: score('How much security risk does `findings` evidence?', [
          'None observed: no input, auth, secret, or injection surface touched unsafely',
          'Low: a hardening opportunity, no exploitable path',
          'Serious: a plausible path to data exposure, privilege, or injection',
          'Critical: an exploitable vulnerability, or a secret committed in the clear',
        ]),
        performance: score('How much performance risk does `findings` evidence?', [
          'None observed: no hot path, no per-item work added',
          'Low: a measurable but harmless cost',
          'Serious: a hot path or N+1 that users would feel',
          'Critical: an unbounded or quadratic cost on a user-facing path',
        ]),
      },
    }),
  },

  // No questions: the composite is arithmetic on the per-panel results the
  // supervisor already holds. Keeping it as a preset rather than a prompt step
  // makes the weights and the accept/review/reject line the same code path for
  // one unit and for the run. The decider reads `panel_delta` from the state.
  panel_composite: {
    state: ['panel_delta'],
    questions: () => ({ questions: {} }),
  },

  // Risk scales the review panel. A Score rather than a Noul, so thresholds on
  // `risk` can move without re-asking the question.
  risk_score: {
    state: ['title', 'affected_files', 'goal'],
    questions: () => ({
      risk: score('How risky is `title` to merge unreviewed?', [
        { what: 'Contained: additive, covered by tests, easy to revert' },
        { what: 'Elevated: touches shared code, config, or a public contract' },
        { what: 'High: auth, payments, migrations, or something hard to undo' },
      ]),
    }),
  },
};

export const presets = Object.fromEntries(
  Object.entries(PRESETS).map(([name, p]) => [name, p.questions]),
);

export const presetState = (name) => PRESETS[name]?.state ?? [];

// ---------------------------------------------------------------------------
// Deciders. Code makes the call; Jev supplies the probabilities. A decider may
// not invent a probability, and may never round a mid-band answer into a guess:
// `review` is a real outcome that asks for a human.
// ---------------------------------------------------------------------------

// A dimension is settled when its Score clears the confidence floor. Normalising
// by the top level puts every dimension on one 0..1 scale, so a weight means the
// same thing whichever question it multiplies.
function panelScores(answers) {
  return REVIEW_DIMENSIONS.map((dimension) => {
    const answer = answers?.[dimension];
    const settled = typeof answer?.score === 'number' && (answer.confidence ?? 0) >= CONFIDENCE_FLOOR;
    return {
      dimension,
      settled,
      score: settled ? answer.score : undefined,
      normalised: settled ? answer.score / REVIEW_TOP_LEVEL : undefined,
      confidence: answer?.confidence ?? 0,
    };
  });
}

// Composite in 0..1 where 0 is clean and 1 is as bad as every dimension allows.
// An unsettled dimension makes the composite undefined rather than averaging a
// guess into it: a panel that could not read a score has no verdict.
export function compositeScores(answers, weights = reviewWeights('normal')) {
  const dimensions = panelScores(answers);
  const composite = dimensions.every((d) => d.settled)
    ? dimensions.reduce((sum, d) => sum + weights[d.dimension] * d.normalised, 0)
    : undefined;
  return { composite, dimensions, weights };
}

const ACCEPT_BELOW = 1 / 3;
const REJECT_ABOVE = 2 / 3;

// One line for both the per-unit panel and the run-level composite, so a unit
// and a run cannot disagree about what "accept" meant.
export function panelDecision(composite) {
  if (typeof composite !== 'number' || !Number.isFinite(composite)) return 'review';
  if (composite > REJECT_ABOVE) return 'reject';
  if (composite > ACCEPT_BELOW) return 'review';
  return 'accept';
}

const DECIDERS = {
  // Stage one is the screen. Only a clear yes pays for the second request.
  tier_routing(answers) {
    if ('needs_decomposition' in answers) {
      const screen = read(answers, 'needs_decomposition', SCREEN);
      if (screen.band === 'yes') return 'decompose';
      if (screen.band === 'no') return 'trivial';
      return 'review';
    }
    const multi = read(answers, 'many_units', HIGH);
    const single = read(answers, 'single_concern', LOW);
    if (multi.band === 'yes') return 'large';
    if (single.band === 'yes') return 'standard';
    if (multi.band === 'no' && single.band === 'no') return 'review';
    return 'standard';
  },

  // Shared files settle a pair. `parallel` puts two agents in two worktrees, so
  // both questions must clear HIGH before it is allowed; `sequential` is free.
  unit_independence(answers) {
    const pairs = Object.keys(answers)
      .filter((key) => key.endsWith('_shared_files'))
      .map((key) => key.slice(0, -'_shared_files'.length))
      .sort();
    if (pairs.length === 0) return 'review';

    const schedules = pairs.map((pair) => {
      const files = read(answers, `${pair}_shared_files`, HIGH);
      if (files.band === 'yes') return 'sequential';
      if (files.band === 'unsure') return 'review';
      const dep = read(answers, `${pair}_shared_dependency`, HIGH);
      if (dep.band === 'yes') return 'sequential';
      if (dep.band === 'unsure') return 'review';
      return 'parallel';
    });

    if (schedules.includes('review')) return 'review';
    return schedules.includes('sequential') ? 'sequential' : 'parallel';
  },

  // A gate with nothing to judge is not a pass: an empty enumeration means the
  // state builder produced no criteria, and `every` on [] is vacuously true.
  // `inadequate` is the honest verdict — the plan has no measurable criteria.
  adequacy(answers) {
    const reads = Object.values(answers ?? {}).map((answer) => read({ answer }, 'answer', GATE));
    if (reads.length === 0) return 'inadequate';
    if (reads.some((r) => r.band === 'unsure')) return 'review';
    return reads.every((r) => r.band === 'yes') ? 'adequate' : 'inadequate';
  },

  artifact_screen(answers) {
    const r = read(answers, 'addresses_criterion', HIGH);
    if (r.band === 'yes') return 'addresses';
    if (r.band === 'no') return 'unrelated';
    return 'review';
  },

  // Every criterion is its own state, so this is many states in one request, not
  // one state asked about twice. Returns one verdict per index, in index order;
  // the caller zips them against its own criteria list.
  artifact_batch(answers) {
    const indices = Object.keys(answers ?? {})
      .map((key) => /^criterion_(\d+)_addresses$/.exec(key)?.[1])
      .filter((index) => index !== undefined)
      .map(Number)
      .sort((a, b) => a - b);
    if (indices.length === 0) return 'review';
    const verdicts = indices.map((index) => {
      const r = read(answers, `criterion_${index}_addresses`, HIGH);
      if (r.band === 'yes') return 'addresses';
      if (r.band === 'no') return 'unrelated';
      return 'review';
    });
    if (verdicts.includes('review')) return 'review';
    return verdicts.includes('unrelated') ? 'unrelated' : 'addresses';
  },

  // The composite-scoring pattern's second half. `state.risk` picks the weight
  // vector, so a high-risk unit weights security 45% without changing any prompt.
  // `decision` is the same `panelDecision` line the run-level composite uses: one
  // panel must not be able to call a composite `accept` that a run would `review`.
  review_panel(answers, state) {
    const result = compositeScores(answers, reviewWeights(state?.risk));
    return { ...result, decision: panelDecision(result.composite) };
  },

  // Cross-panel combination (G3). Each entry is { composite, weight }, so one
  // panel can count double without touching the dimensions it scored. Weights
  // default to 1 and are normalised here, not by the caller.
  panel_composite(_answers, state) {
    const panels = Array.isArray(state?.panel_delta) ? state.panel_delta : [];
    const weighted = panels
      .filter((panel) => typeof panel?.composite === 'number' && Number.isFinite(panel.composite))
      .map((panel) => ({ composite: panel.composite, weight: Number.isFinite(panel.weight) && panel.weight > 0 ? panel.weight : 1 }));
    if (weighted.length === 0 || weighted.length !== panels.length) {
      return { decision: 'review', composite: undefined, weights: [] };
    }
    const total = weighted.reduce((sum, panel) => sum + panel.weight, 0);
    const composite = weighted.reduce((sum, panel) => sum + panel.weight * panel.composite, 0) / total;
    return {
      decision: panelDecision(composite),
      composite,
      weights: weighted.map((panel) => panel.weight / total),
      panels: weighted.length,
    };
  },

  // A Score answer's position is `score`; confidence says whether it is settled.
  risk_score(answers) {
    const answer = answers?.risk;
    if (typeof answer?.score !== 'number') return 'review';
    if ((answer.confidence ?? 0) < CONFIDENCE_FLOOR) return 'review';
    if (answer.score < 0.5) return 'normal';
    if (answer.score < 1.5) return 'elevated';
    return 'high';
  },
};

export function decide(preset, answers, state) {
  const decider = DECIDERS[preset];
  return decider ? decider(answers, state) : undefined;
}

// Score and Choice answers carry `confidence` directly and have no `noul`, so
// reading them with `read()` reported every Score as {band:'unsure', confidence:0}
// — the risk_score entry in meta.json was wrong in exactly the field a calibration
// pass reads. This keeps the same {band, p, margin, confidence} shape.
export function readScore(answer, floor) {
  const confidence = answer?.confidence;
  const score = answer?.score;
  if (typeof score !== 'number' || typeof confidence !== 'number') {
    return { band: 'unsure', p: undefined, margin: 0, confidence: 0 };
  }
  const settled = confidence >= floor;
  return { band: settled ? 'settled' : 'unsure', p: score, margin: confidence - floor, confidence };
}

// Every answer as {band, p, margin, confidence}, so callers can persist the
// numbers a calibration pass needs instead of the bare verdict.
export function explain(preset, answers) {
  const entries = Object.entries(answers ?? {});
  const detail = Object.fromEntries(
    entries.map(([id, answer]) => [id, explainOne(preset, id, answer)]),
  );
  // A pair with shared files never reaches its dependency answer, so that answer
  // never influenced the decision. Recording it as if it had would let a
  // calibration pass regress a threshold against a value nothing read.
  if (preset === 'unit_independence') markUnreadDependencies(answers, detail);
  return detail;
}

function markUnreadDependencies(answers, detail) {
  for (const id of Object.keys(detail)) {
    if (!id.endsWith('_shared_dependency')) continue;
    const files = read(answers, id.replace('_shared_dependency', '_shared_files'), HIGH);
    if (files.band !== 'no') detail[id].read = false;
  }
}

function explainOne(preset, id, answer) {
  if (typeof answer?.score === 'number') return readScore(answer, CONFIDENCE_FLOOR);
  return read({ [id]: answer }, id, thresholdFor(preset, id));
}

// Read each answer against the band its decider actually used. Reporting every
// answer against one pair would make the recorded margin disagree with the
// verdict, and margin is the value a calibration pass compares to outcomes.
function thresholdFor(preset, id) {
  if (preset === 'tier_routing') {
    if (id === 'needs_decomposition') return SCREEN;
    if (id === 'single_concern') return LOW;
    return HIGH;
  }
  if (preset === 'adequacy') return GATE;
  // The batch screen asks the same question as the single screen, per criterion,
  // so it must report against the same band its decider used.
  if (preset === 'artifact_batch') return HIGH;
  // review_panel answers are Scores, so explainOne routes them through readScore
  // and never reaches here; the branch is named so a future non-Score addition
  // does not silently inherit HIGH.
  if (preset === 'review_panel') return CONFIDENCE_FLOOR;
  // panel_composite has no answers of its own; the composite is arithmetic over
  // state.panel_delta and is reported by the decider, not by explain().
  if (preset === 'panel_composite') return CONFIDENCE_FLOOR;
  return HIGH;
}

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

// Resolve the OpenRouter key: environment first, then the key opencode already stores.
// Agents inside opencode do not inherit a shell export, so the stored credential keeps
// the presets usable without duplicating secrets into a dotfile.
function storedKey() {
  try {
    const db = join(homedir(), '.local/share/opencode/opencode.db');
    const value = execFileSync('sqlite3', [
      db,
      "select value from credential where label='OpenRouter' and active=1 limit 1;",
    ], { encoding: 'utf8', timeout: 3000 });
    return JSON.parse(value).key;
  } catch {
    return undefined;
  }
}

function apiKey() {
  const key = process.env.OPENROUTER_API_KEY ?? storedKey();
  if (!key) {
    const error = new Error('no OpenRouter key: export OPENROUTER_API_KEY, or `opencode auth login`');
    error.code = 3;
    throw error;
  }
  return key;
}

export const openrouterKey = apiKey;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One bounded retry with backoff on the two transient failure classes. A locked
// sqlite or a blip should not turn into a blocked run; a real model failure should.
async function post(body) {
  const payload = JSON.stringify({ model: body.model ?? MODEL, ...body });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey()}`, 'content-type': 'application/json' },
      body: payload,
    });
    if (res.ok) return res.json();
    const text = (await res.text()).slice(0, 300);
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt === 2) {
      console.error(`[jev] ${res.status} ${text}`);
      const error = new Error(`upstream ${res.status}`);
      error.code = res.status === 429 ? 4 : 2;
      throw error;
    }
    await sleep(400 * 2 ** attempt);
  }
  throw new Error('unreachable');
}

async function readStdin() {
  let s = '';
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

// The screen returns `decompose` and nothing else: the caller sends the state
// back with the follow-up answered in a second call, so the cheap screen never
// pays for the expensive questions.
async function runFollowUp(preset, state, first, out) {
  const second = await post({ state, ...PRESETS[preset].followUp().questions });
  out.followup = { answers: second.answers, detail: explain(preset, second.answers) };
  out.decision = decide(preset, second.answers, state);
  out.answers = { ...first.answers, ...second.answers };
  out.usage = {
    input_tokens: (first.usage?.input_tokens ?? 0) + (second.usage?.input_tokens ?? 0),
    output_tokens: (first.usage?.output_tokens ?? 0) + (second.usage?.output_tokens ?? 0),
  };
  return out;
}

export async function main() {
  const argv = process.argv.slice(2);
  const flag = argv[0];
  const preset = argv[1];
  const raw = await readStdin();

  if (flag === '--request') {
    const body = JSON.parse(raw);
    const json = await post(body);
    console.log(JSON.stringify({ model: json.model, answers: json.answers, usage: json.usage }, null, 2));
    return;
  }

  if (flag !== '--preset' || !PRESETS[preset]) {
    throw new Error('usage: jev.mjs --preset <name> | --request <file>  (JSON on stdin)');
  }

  const state = JSON.parse(raw);
  const build = PRESETS[preset].questions;
  const questionSet = build(state).questions;

  // A preset with no questions asks nothing: its decision is arithmetic over the
  // state the caller already holds. Posting an empty request would bill a round
  // trip and return no answers to record.
  if (Object.keys(questionSet).length === 0) {
    const decision = decide(preset, {}, state);
    console.log(JSON.stringify({ model: undefined, preset, answers: {}, detail: {}, decision, usage: undefined }, null, 2));
    return;
  }

  const first = await post({ state, ...questionSet });
  const out = {
    model: first.model,
    preset,
    answers: first.answers,
    detail: explain(preset, first.answers),
    usage: first.usage,
  };
  out.decision = decide(preset, first.answers, state);

  console.log(JSON.stringify(out.decision === 'decompose' ? await runFollowUp(preset, state, first, out) : out, null, 2));
}


if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[jev] ${err.message}`);
    process.exit(err.code ?? 2);
  });
}
