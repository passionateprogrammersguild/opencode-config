import { describe, it, expect } from 'vitest';
import { decide, presets } from '../../tools/jev.mjs';

const noul = (p) => ({ type: 'noul', noul: p });

describe('jev presets', () => {
  it('builds one Noul per criterion for the adequacy gate', () => {
    const { questions } = presets.adequacy({ criteria: ['a', 'b'] });
    expect(Object.keys(questions)).toEqual(['criterion_0', 'criterion_1']);
    expect(questions.criterion_0.instructions.criterion).toBe('a');
    expect(questions.criterion_0.type).toBe('noul');
  });
});

describe('tier_routing', () => {
  it('routes a single-file change to trivial', () => {
    expect(decide('tier_routing', { one_file: noul(0.95), many_units: noul(0.05) })).toBe('trivial');
  });

  it('routes disjoint multi-unit work to large', () => {
    expect(decide('tier_routing', { one_file: noul(0.02), many_units: noul(0.93) })).toBe('large');
  });

  it('routes the middle case to standard', () => {
    expect(decide('tier_routing', { one_file: noul(0.1), many_units: noul(0.1) })).toBe('standard');
  });

  it('never guesses when a Noul is mid-band', () => {
    expect(decide('tier_routing', { one_file: noul(0.5), many_units: noul(0.05) })).toBe('review');
  });

  // 0.70 is the documented yes boundary, not the start of the uncertain band.
  it('treats 0.70 as yes, not uncertain', () => {
    expect(decide('tier_routing', { one_file: noul(0.7), many_units: noul(0.05) })).toBe('trivial');
  });

  // 0.30 is the documented no boundary, so a low one_file answer stays a no.
  it('treats 0.30 as no, not uncertain', () => {
    expect(decide('tier_routing', { one_file: noul(0.3), many_units: noul(0.1) })).toBe('standard');
  });
});

describe('unit_independence', () => {
  it('runs shared-file units sequentially without asking the dependency band', () => {
    expect(decide('unit_independence', { shared_files: noul(0.99), shared_dependency: noul(0.52) }))
      .toBe('sequential');
  });

  it('runs disjoint, independent units in parallel', () => {
    expect(decide('unit_independence', { shared_files: noul(0.05), shared_dependency: noul(0.04) }))
      .toBe('parallel');
  });

  it('defers to review on a mid-band dependency answer', () => {
    expect(decide('unit_independence', { shared_files: noul(0.06), shared_dependency: noul(0.5) }))
      .toBe('review');
  });
});

describe('adequacy', () => {
  it('passes when every criterion clears the yes threshold', () => {
    expect(decide('adequacy', { criterion_0: noul(0.9), criterion_1: noul(0.85) })).toBe('adequate');
  });

  it('fails on one vague criterion', () => {
    expect(decide('adequacy', { criterion_0: noul(0.9), criterion_1: noul(0.06) })).toBe('inadequate');
  });

  it('reports review rather than inadequate on an ambiguous criterion', () => {
    expect(decide('adequacy', { criterion_0: noul(0.9), criterion_1: noul(0.5) })).toBe('review');
  });
});
