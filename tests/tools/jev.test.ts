import { describe, it, expect } from 'vitest';
import {
  decide,
  presets,
  read,
  noulConfidence,
  explain,
  reviewWeights,
  floorFor,
  CONFIDENCE_FLOORS,
  presetState,
  REVIEW_DIMENSIONS,
  requestBody,
} from '../../tools/jev.mjs';
const noul = (p) => ({ type: 'noul', noul: p });
const score = (value, confidence = 1) => ({ type: 'score', score: value, confidence });

describe('presets', () => {
  it('builds one Noul per criterion for the adequacy gate', () => {
    const { questions } = presets.adequacy({ criteria: ['a', 'b'] });
    expect(Object.keys(questions)).toEqual(['criterion_0', 'criterion_1']);
    expect(questions.criterion_0.instructions.criterion).toBe('a');
    expect(questions.criterion_0.type).toBe('noul');
  });

  // One request for every pair, not one request per pair.
  it('asks every unit pair in a single request', () => {
    const { questions } = presets.unit_independence({
      unit_pairs: [[['a.ts'], ['b.ts']], [['c.ts'], ['d.ts']]],
    });
    expect(Object.keys(questions)).toEqual([
      'pair_0_shared_files',
      'pair_0_shared_dependency',
      'pair_1_shared_files',
      'pair_1_shared_dependency',
    ]);
  });

  // The pair data travels as its own field, never spliced into the question text.
  it('keeps the question text fixed and the pair in a field', () => {
    const { questions } = presets.unit_independence({ unit_pairs: [[['a.ts'], ['b.ts']]] });
    expect(questions.pair_0_shared_files.instructions.left).toEqual(['a.ts']);
    expect(questions.pair_0_shared_files.instructions.right).toEqual(['b.ts']);
  });

  it('screens before it decomposes', () => {
    const { questions } = presets.tier_routing({ request: 'fix the typo' });
    expect(Object.keys(questions)).toEqual(['needs_decomposition']);
  });
});

describe('read', () => {
  it('reports margin and confidence alongside the band', () => {
    const yes = read({ q: noul(0.9) }, 'q');
    expect(yes).toMatchObject({ band: 'yes', p: 0.9 });
    expect(yes.margin).toBeCloseTo(0.2);
    expect(yes.confidence).toBeCloseTo(0.8);
  });

  it('gives a negative margin inside the uncertain band', () => {
    expect(read({ q: noul(0.5) }, 'q').margin).toBeLessThan(0);
  });

  it('puts a Noul on the same confidence scale as a Choice', () => {
    expect(noulConfidence(1)).toBe(1);
    expect(noulConfidence(0.5)).toBe(0);
  });

  it('treats an absent answer as unsure, never as a pass', () => {
    expect(read({}, 'q').band).toBe('unsure');
  });
});

describe('tier_routing — screen', () => {
  it('sends a single small edit straight to trivial', () => {
    expect(decide('tier_routing', { needs_decomposition: noul(0.04) })).toBe('trivial');
  });

  it('pays for a second request only on a clear yes', () => {
    expect(decide('tier_routing', { needs_decomposition: noul(0.93) })).toBe('decompose');
  });

  it('asks for review on a mid-band screen', () => {
    expect(decide('tier_routing', { needs_decomposition: noul(0.4) })).toBe('review');
  });

  // The expensive false yes here is trivial: it skips the whole quality pipeline.
  it('does not call a 0.3 screen trivial', () => {
    expect(decide('tier_routing', { needs_decomposition: noul(0.3) })).toBe('review');
  });
});

describe('tier_routing — decomposition', () => {
  it('routes disjoint multi-unit work to large', () => {
    expect(decide('tier_routing', { many_units: noul(0.93), single_concern: noul(0.9) })).toBe('large');
  });

  it('keeps one coherent concern in the sequential pipeline', () => {
    expect(decide('tier_routing', { many_units: noul(0.2), single_concern: noul(0.9) })).toBe('standard');
  });

  // The companion Noul: nothing fit, so a human decides how to split it.
  it('refuses to call both-clear-nos standard', () => {
    expect(decide('tier_routing', { many_units: noul(0.1), single_concern: noul(0.1) })).toBe('review');
  });

  // large puts agents in parallel worktrees, so a mid-band yes is not enough.
  it('demands a high bar before parallelising', () => {
    expect(decide('tier_routing', { many_units: noul(0.8), single_concern: noul(0.9) })).toBe('standard');
  });

  it('treats 0.85 as the yes boundary for many_units', () => {
    expect(decide('tier_routing', { many_units: noul(0.85), single_concern: noul(0.95) })).toBe('large');
  });
});

describe('unit_independence', () => {
  it('runs shared-file units sequentially without reading the dependency answer', () => {
    expect(decide('unit_independence', {
      pair_0_shared_files: noul(0.99),
      pair_0_shared_dependency: noul(0.5),
    })).toBe('sequential');
  });

  it('runs disjoint, independent units in parallel', () => {
    expect(decide('unit_independence', {
      pair_0_shared_files: noul(0.02),
      pair_0_shared_dependency: noul(0.02),
    })).toBe('parallel');
  });

  it('serialises a pair whose order matters', () => {
    expect(decide('unit_independence', {
      pair_0_shared_files: noul(0.02),
      pair_0_shared_dependency: noul(0.95),
    })).toBe('sequential');
  });

  // One unsafe pair makes the whole plan sequential.
  it('takes the slowest verdict across pairs', () => {
    expect(decide('unit_independence', {
      pair_0_shared_files: noul(0.02),
      pair_0_shared_dependency: noul(0.02),
      pair_1_shared_files: noul(0.98),
      pair_1_shared_dependency: noul(0.02),
    })).toBe('sequential');
  });

  it('defers to review on a mid-band answer', () => {
    expect(decide('unit_independence', {
      pair_0_shared_files: noul(0.02),
      pair_0_shared_dependency: noul(0.5),
    })).toBe('review');
  });

  it('never returns parallel with no pairs', () => {
    expect(decide('unit_independence', {})).toBe('review');
  });
});

describe('adequacy', () => {
  it('passes when every criterion clears the gate threshold', () => {
    expect(decide('adequacy', { criterion_0: noul(0.9), criterion_1: noul(0.86) })).toBe('adequate');
  });

  it('fails on one vague criterion', () => {
    expect(decide('adequacy', { criterion_0: noul(0.95), criterion_1: noul(0.06) })).toBe('inadequate');
  });

  it('reports review rather than inadequate on an ambiguous criterion', () => {
    expect(decide('adequacy', { criterion_0: noul(0.9), criterion_1: noul(0.5) })).toBe('review');
  });

  // A clear no on one criterion is a block; a 0.4 is not clear either way.
  it('calls a low but unsettled criterion review', () => {
    expect(decide('adequacy', { criterion_0: noul(0.9), criterion_1: noul(0.4) })).toBe('review');
    expect(decide('adequacy', { criterion_0: noul(0.9), criterion_1: noul(0.3) })).toBe('review');
  });

  // GATE.no is 0.25: block needs a clear no, not a merely low answer.
  it('blocks only at or below the no threshold', () => {
    expect(decide('adequacy', { criterion_0: noul(0.9), criterion_1: noul(0.25) })).toBe('inadequate');
    expect(decide('adequacy', { criterion_0: noul(0.9), criterion_1: noul(0.2) })).toBe('inadequate');
  });

  // A gate may not pass on the docs' generic 0.7; it needs a clear read.
  it('does not pass a criterion sitting at 0.7', () => {
    expect(decide('adequacy', { criterion_0: noul(0.7) })).not.toBe('adequate');
  });

  // `every` over [] is vacuously true. An empty enumeration means the state
  // builder found no criteria, which is a plan with no measurable goal, not a pass.
  it('fails a gate with no criteria to judge', () => {
    expect(decide('adequacy', {})).toBe('inadequate');
  });
});

describe('artifact_screen', () => {
  it('lets a judge read an artifact that shows the outcome', () => {
    expect(decide('artifact_screen', { addresses_criterion: noul(0.92) })).toBe('addresses');
  });

  it('settles an unrelated artifact without a judge call', () => {
    expect(decide('artifact_screen', { addresses_criterion: noul(0.03) })).toBe('unrelated');
  });

  it('escalates a mid-band artifact', () => {
    expect(decide('artifact_screen', { addresses_criterion: noul(0.5) })).toBe('review');
  });
});

describe('risk_score', () => {
  const score = (value, confidence = 1) => ({ type: 'score', score: value, confidence });

  it('reads a contained change as normal', () => {
    expect(decide('risk_score', { risk: score(0.1) })).toBe('normal');
  });

  it('reads shared-code work as elevated', () => {
    expect(decide('risk_score', { risk: score(1.0) })).toBe('elevated');
  });

  it('reads auth or migration work as high', () => {
    expect(decide('risk_score', { risk: score(2.1) })).toBe('high');
  });

  // Routing by confidence: an unsettled score goes to a person, not a panel skip.
  it('sends an unsettled score to review', () => {
    expect(decide('risk_score', { risk: score(1.0, 0.3) })).toBe('review');
  });

  // A Score answer carries `confidence`, not `noul`. Reading it with the Noul
  // reader reported {band:'unsure', confidence:0} in the recorded detail, so
  // calibration saw a wrong number in the one field it reads.
  it('explains a settled Score with its own confidence', () => {
    expect(explain('risk_score', { risk: score(1.0, 0.9) }).risk).toMatchObject({
      band: 'settled',
      p: 1.0,
      confidence: 0.9,
    });
  });
});

describe('review_panel', () => {
  const score = (value, confidence = 1) => ({ type: 'score', score: value, confidence });
  const clean = {
    spec_compliance: score(0),
    code_health: score(0),
    security: score(0),
    performance: score(0),
  };

  it('asks four Scores in one request', () => {
    const { questions } = presets.review_panel({ risk: 'normal' });
    expect(Object.keys(questions)).toEqual([
      'spec_compliance',
      'code_health',
      'security',
      'performance',
    ]);
    expect(questions.spec_compliance.type).toBe('score');
  });

  it('reads a clean panel as accept', () => {
    expect(decide('review_panel', clean, { risk: 'normal' }).decision).toBe('accept');
  });

  it('reads a panel where everything fails as reject', () => {
    const bad = (value) => ({ type: 'score', score: value, confidence: 1 });
    const result = decide('review_panel', {
      spec_compliance: bad(3),
      code_health: bad(3),
      security: bad(3),
      performance: bad(3),
    }, { risk: 'normal' });
    expect(result.decision).toBe('reject');
    expect(result.composite).toBeCloseTo(1);
  });

  it('normalises each score by the top level before weighting', () => {
    const result = decide('review_panel', {
      ...clean,
      spec_compliance: score(3),
    }, { risk: 'normal' });
    // 0.35 weight on one fully failed dimension, nothing else.
    expect(result.composite).toBeCloseTo(0.35);
    expect(result.dimensions[0].normalised).toBeCloseTo(1);
  });

  it('applies the high-risk weight vector so security dominates', () => {
    const result = decide('review_panel', {
      ...clean,
      security: score(3),
    }, { risk: 'high' });
    expect(result.composite).toBeCloseTo(0.45);
    expect(result.weights.security).toBeCloseTo(0.45);
  });

  it('refuses to score an unsettled dimension', () => {
    const result = decide('review_panel', {
      ...clean,
      security: score(3, 0.2),
    }, { risk: 'normal' });
    expect(result.composite).toBeUndefined();
    expect(result.decision).toBe('review');
  });

  it('keeps every weight vector normalised', () => {
    for (const risk of ['normal', 'elevated', 'high']) {
      const weights = reviewWeights(risk);
      expect(Object.keys(weights).sort()).toEqual([...REVIEW_DIMENSIONS].sort());
      const total = REVIEW_DIMENSIONS.reduce((sum, key) => sum + weights[key], 0);
      expect(total).toBeCloseTo(1);
      expect(REVIEW_DIMENSIONS.every((key) => weights[key] >= 0)).toBe(true);
    }
  });

  it('records a score for every dimension in the detail', () => {
    const detail = explain('review_panel', clean);
    expect(detail.security).toMatchObject({ band: 'settled', confidence: 1 });
  });
});

describe('panel_composite', () => {
  it('asks nothing and decides from state alone', () => {
    expect(Object.keys(presets.panel_composite({}).questions)).toEqual([]);
  });

  it('rejects a run whose panels average above the reject line', () => {
    const result = decide('panel_composite', {}, {
      panel_delta: [{ composite: 0.9 }, { composite: 0.8 }],
    });
    expect(result.decision).toBe('reject');
    expect(result.composite).toBeCloseTo(0.85);
  });

  it('weights a panel twice without changing its dimensions', () => {
    const result = decide('panel_composite', {}, {
      panel_delta: [{ composite: 0, weight: 1 }, { composite: 0.9, weight: 3 }],
    });
    expect(result.composite).toBeCloseTo(0.675);
    expect(result.weights).toEqual([0.25, 0.75]);
  });

  it('sends an empty panel set to review rather than accept', () => {
    expect(decide('panel_composite', {}, { panel_delta: [] }).decision).toBe('review');
  });

  it('sends a panel with a missing composite to review', () => {
    const result = decide('panel_composite', {}, {
      panel_delta: [{ composite: 0 }, {}],
    });
    expect(result.decision).toBe('review');
    expect(result.composite).toBeUndefined();
  });
});

describe('artifact_batch', () => {
  it('asks one question per item in a single request', () => {
    const { questions } = presets.artifact_batch({
      items: [
        { criterion: 'a', artifact_kind: 'test-log', artifact_excerpt: 'ok' },
        { criterion: 'b', artifact_kind: 'cli-transcript', artifact_excerpt: 'ok' },
      ],
    });
    expect(Object.keys(questions)).toEqual([
      'criterion_0_addresses',
      'criterion_1_addresses',
    ]);
  });

  it('puts each criterion in its own field, never in one shared instruction', () => {
    const { questions } = presets.artifact_batch({
      items: [{ criterion: 'emits 429', artifact_kind: 'http-probe', artifact_excerpt: '429' }],
    });
    expect(questions.criterion_0_addresses.instructions.criterion).toBe('emits 429');
  });

  it('screens all-addresses as addresses', () => {
    expect(decide('artifact_batch', {
      criterion_0_addresses: noul(0.95),
      criterion_1_addresses: noul(0.9),
    })).toBe('addresses');
  });

  it('marks an unrelated criterion so the judge can skip it', () => {
    expect(decide('artifact_batch', {
      criterion_0_addresses: noul(0.95),
      criterion_1_addresses: noul(0.02),
    })).toBe('unrelated');
  });

  it('defers the whole batch to the judge when any answer is mid-band', () => {
    expect(decide('artifact_batch', {
      criterion_0_addresses: noul(0.95),
      criterion_1_addresses: noul(0.5),
    })).toBe('review');
  });

  it('never reports addresses with no criteria', () => {
    expect(decide('artifact_batch', {})).toBe('review');
  });
});

describe('confidence floors', () => {
  // One floor for the whole script made a merge read as settled as a planning
  // read, even though the merge is the last chance to catch a grown diff.
  it('demands a clearer merge read than a panel read', () => {
    expect(CONFIDENCE_FLOORS.merge_risk).toBeGreaterThan(CONFIDENCE_FLOORS.review_panel);
    expect(CONFIDENCE_FLOORS.merge_risk).toBeGreaterThan(floorFor('risk_score'));
  });

  it('reads an unnamed preset against the documented default', () => {
    expect(floorFor('no_such_preset')).toBe(CONFIDENCE_FLOORS.review_panel);
  });

  // The split that makes the table worth having: 0.6 clears the panel floor
  // (0.5) and fails the merge floor (0.65).
  it('settles a panel at 0.6 but not a merge', () => {
    const panel = decide('review_panel', {
      spec_compliance: score(1),
      code_health: score(1),
      security: score(1),
      performance: score(1),
    }, { risk: 'normal' });
    expect(panel.dimensions.every((d) => d.settled)).toBe(true);
    expect(panel.composite).toBeCloseTo(1 / 3);

    expect(decide('merge_risk', { risk: score(1, 0.6) })).toBe('review');
    expect(decide('merge_risk', { risk: score(1, 0.7) })).toBe('elevated');
  });

  // The recorded detail must agree with the decider about which floor applied.
  it('explains a merge read against the merge floor', () => {
    const detail = explain('merge_risk', { risk: score(1, 0.6) });
    expect(detail.risk).toMatchObject({ band: 'unsure', p: 1, confidence: 0.6 });
    expect(detail.risk.margin).toBeCloseTo(0.6 - floorFor('merge_risk'));
    expect(explain('merge_risk', { risk: score(1, 0.7) }).risk.band).toBe('settled');
  });
});

describe('merge_risk', () => {
  it('asks the same three levels as the planning read', () => {
    const { questions } = presets.merge_risk({ diffstat: '1 file changed' });
    expect(Object.keys(questions)).toEqual(['risk']);
    expect(questions.risk.criteria).toHaveLength(3);
  });

  // The merged diff is scored on its own; the planned number would anchor it.
  it('excludes the planned score from the state the model reads', () => {
    expect(presetState('merge_risk')).not.toContain('planned_score');
    expect(presetState('merge_risk')).toContain('diffstat');
  });

  it('reads a contained merged diff as normal', () => {
    expect(decide('merge_risk', { risk: score(0.2) })).toBe('normal');
  });

  it('sends a merged read below the merge floor to review', () => {
    expect(decide('merge_risk', { risk: score(2.4, 0.55) })).toBe('review');
  });
});

describe('merge_delta', () => {
  // No questions: both numbers are already in the supervisor's hands.
  it('asks nothing and decides from state alone', () => {
    expect(Object.keys(presets.merge_delta({}).questions)).toEqual([]);
  });

  it('escalates when the merged band climbed', () => {
    const result = decide('merge_delta', {}, {
      planned_score: 0.2,
      merged_score: 0.8,
      merged_confidence: 0.9,
    });
    expect(result).toMatchObject({
      planned_decision: 'normal',
      decision: 'elevated',
      escalate: true,
    });
    expect(result.delta).toBeCloseTo(0.6);
  });

  it('does not escalate a flat read below the band', () => {
    const result = decide('merge_delta', {}, {
      planned_score: 0.1,
      merged_score: 0.2,
      merged_confidence: 0.9,
    });
    expect(result).toMatchObject({ decision: 'normal', escalate: false });
  });

  it('escalates a full-band delta', () => {
    const result = decide('merge_delta', {}, {
      planned_score: 0.4,
      merged_score: 1.4,
      merged_confidence: 0.9,
    });
    expect(result.delta).toBeCloseTo(1);
    expect(result.escalate).toBe(true);
  });

  // An unsettled merged read is never a guess in either direction.
  it('escalates and reviews an unsettled merged read', () => {
    const result = decide('merge_delta', {}, {
      planned_score: 0.1,
      merged_score: 0.2,
      merged_confidence: 0.6,
    });
    expect(result).toMatchObject({ decision: 'review', escalate: true });
  });

  it('escalates when the planned band is review', () => {
    const result = decide('merge_delta', {}, {
      planned_score: undefined,
      merged_score: 0.2,
      merged_confidence: 0.9,
    });
    expect(result).toMatchObject({ planned_decision: 'review', decision: 'review', escalate: true });
  });

  it('escalates when the merged score is not a number', () => {
    const result = decide('merge_delta', {}, {
      planned_score: 0.1,
      merged_score: undefined,
      merged_confidence: 0.9,
    });
    expect(result).toMatchObject({ decision: 'review', escalate: true });
    expect(result.delta).toBeUndefined();
  });

  it('does not escalate a merged read that dropped a band', () => {
    const result = decide('merge_delta', {}, {
      planned_score: 1.2,
      merged_score: 0.2,
      merged_confidence: 0.9,
    });
    expect(result).toMatchObject({ planned_decision: 'elevated', decision: 'normal', escalate: false });
  });
});

describe('unit_independence — unread answers', () => {  // G4: shared files settle the pair, so the dependency answer never influenced
  // the decision and must not be presented as if it had.
  it('marks the dependency answer unread when files settle the pair', () => {
    const detail = explain('unit_independence', {
      pair_0_shared_files: noul(0.99),
      pair_0_shared_dependency: noul(0.02),
    });
    expect(detail.pair_0_shared_dependency.read).toBe(false);
  });

  it('leaves the dependency answer read when the pair reaches it', () => {
    const detail = explain('unit_independence', {
      pair_0_shared_files: noul(0.02),
      pair_0_shared_dependency: noul(0.9),
    });
    expect(detail.pair_0_shared_dependency.read).toBeUndefined();
  });
});

describe('transport — request envelope', () => {
  // The decisions API accepts one shape: `{ model, state, questions }`. Both
  // request paths spread the question set beside `state` instead of nesting it,
  // which the API rejected with a 400 on every preset. Unit tests never saw it
  // because they call `decide()`/`presets.*` directly and build no body.
  it('nests the question set under `questions`', () => {
    const { questions } = presets.risk_score({ title: 'x' });
    const body = requestBody({ title: 'x' }, questions);
    expect(Object.keys(body).sort()).toEqual(['questions', 'state']);
    expect(body.state.title).toBe('x');
    expect(Object.keys(body.questions)).toEqual(['risk']);
  });

  it('does not leak a question id to the top level', () => {
    const { questions } = presets.review_panel({ risk: 'normal' });
    const body = requestBody({ risk: 'normal' }, questions);
    expect(body).not.toHaveProperty('spec_compliance');
    expect(body.questions.spec_compliance.type).toBe('score');
  });
});



