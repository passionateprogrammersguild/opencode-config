import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { REVIEW_DIMENSIONS, REVIEW_TOP_LEVEL } from '../../tools/jev.mjs';

// Markdown prompts are not scoreable by CodeScene, so a test is the only thing
// that holds them honest. This one guards a defect class that no other test can
// see: a prompt that inherits its output format from a sibling by reference.
//
// N4 was exactly this. `evaluator-security.md` said "same format as the per-unit
// reviewer", which was true while the reviewer emitted a flat findings list. When
// the reviewer started emitting four `Score:` lines, the sentence silently told
// an evaluator that owns one dimension to produce four — two of them fabricated.
// Nothing failed: a prompt is prose, and prose has no compiler.
//
// The rule: a prompt that owns an output shape states that shape itself. Matching
// on the delegation phrase rather than on any mention of another agent keeps the
// test from flagging legitimate prose ("apply the same checks", "the same file").
const DELEGATION_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: 'same format/shape as', pattern: /\b(same|identical)\s+(output\s+)?(format|shape|structure|schema|layout)\s+(as|to)\b/i },
  { name: 'format matches/like another prompt', pattern: /\b(format|shape|structure)\s+(matches|mirrors|like)\s+the\b/i },
  { name: 'as the <agent> emits', pattern: /\bas\s+the\s+[\w/.-]+\s+(emits|returns|prints|reports)\b/i },
];

const repoRoot = path.resolve(__dirname, '../..');
const agentsRoot = path.join(repoRoot, 'agents');

function listAgentFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return listAgentFiles(full);
      return entry.isFile() && entry.name.endsWith('.md') ? [full] : [];
    })
    .sort();
}

interface Offence {
  file: string;
  line: number;
  text: string;
  rule: string;
}

function findDelegations(files: string[]): Offence[] {
  return files.flatMap((file) => {
    const relative = path.relative(repoRoot, file);
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .flatMap((line, index) =>
        DELEGATION_PATTERNS.filter(({ pattern }) => pattern.test(line)).map(({ name }) => ({
          file: relative,
          line: index + 1,
          text: line.trim(),
          rule: name,
        })),
      );
  });
}

// N5's second half. The delegation test above catches a prompt that inherits a
// sibling's shape; it cannot see a prompt whose own shape is wrong. A `Score:`
// line is the one output a prompt states in a form a machine can check, so the
// test parses it and compares it to the constants the decider actually reads.
//
// The line format is `<dimension> <low>-<high>`, the placeholder form the reviewer
// and evaluators print. Prose that merely mentions "four `Score:` lines" does not
// match because it does not start with the token.
const SCORE_LINE = /^Score:\s+(\S+)\s+<(\d+)-(\d+)>$/;

interface ScoreStatement {
  file: string;
  line: number;
  dimension: string;
  low: number;
  high: number;
}

function findScoreStatements(files: Array<{ file: string; text: string }>): ScoreStatement[] {
  return files.flatMap(({ file, text }) =>
    text.split('\n').flatMap((raw, index) => {
      const match = SCORE_LINE.exec(raw.trim());
      if (!match) return [];
      const [, dimension, low, high] = match;
      return [{ file, line: index + 1, dimension, low: Number(low), high: Number(high) }];
    }),
  );
}

// A prompt owns a dimension by name: `reviewer.md` owns all four, `evaluator-<d>.md`
// owns exactly `d`, and any other prompt owns none. A prompt that states a Score
// outside its ownership is either fabricating a dimension it cannot judge or has
// drifted into claiming a sibling's job.

const sameDimensions = (stated: string[], expected: string[]) =>
  JSON.stringify([...stated].sort()) === JSON.stringify([...expected].sort());

function scaleProblems(s: ScoreStatement): string[] {
  const found: string[] = [];
  if (!REVIEW_DIMENSIONS.includes(s.dimension)) {
    found.push(`${s.file}:${s.line} unknown dimension "${s.dimension}"`);
  }
  if (s.low !== 0 || s.high !== REVIEW_TOP_LEVEL) {
    found.push(`${s.file}:${s.line} scale <${s.low}-${s.high}> is not <0-${REVIEW_TOP_LEVEL}>`);
  }
  return found;
}

function evaluatorProblems(file: string, own: string, stated: string[]): string[] {
  const problems: string[] = [];
  if (!REVIEW_DIMENSIONS.includes(own)) {
    problems.push(`${file} names a dimension that is not in REVIEW_DIMENSIONS: "${own}"`);
  }
  if (stated.length !== 1 || stated[0] !== own) {
    problems.push(`${file} must state only its own dimension "${own}" (stated: ${stated.join(', ') || 'none'})`);
  }
  return problems;
}

function ownershipProblems(file: string, stated: string[]): string[] {
  const base = path.basename(file, '.md');
  if (base === 'reviewer') {
    return sameDimensions(stated, REVIEW_DIMENSIONS)
      ? []
      : [`${file} must state each of ${REVIEW_DIMENSIONS.join(', ')} exactly once (stated: ${stated.join(', ')})`];
  }
  if (base.startsWith('evaluator-')) return evaluatorProblems(file, base.slice('evaluator-'.length), stated);
  return [`${file} states a Score line but owns no dimension`];
}

function auditScores(files: Array<{ file: string; text: string }>): string[] {
  const statements = findScoreStatements(files);
  const scale = statements.flatMap(scaleProblems);
  const byFile = new Map<string, ScoreStatement[]>();
  for (const s of statements) byFile.set(s.file, [...(byFile.get(s.file) ?? []), s]);
  const ownership = [...byFile].flatMap(([file, list]) => ownershipProblems(file, list.map((s) => s.dimension)));
  return [...scale, ...ownership];
}

const promptTexts = (files: string[]) =>
  files.map((file) => ({ file: path.relative(repoRoot, file), text: fs.readFileSync(file, 'utf8') }));

describe('agent prompt score lines', () => {
  const files = listAgentFiles(agentsRoot);

  // Every stated dimension must be one the decider reads, on the scale it reads.
  it('states only known dimensions on the decider scale', () => {
    const problems = auditScores(promptTexts(files));
    expect(problems, 'each Score line must match REVIEW_DIMENSIONS and REVIEW_TOP_LEVEL').toEqual([]);
  });

  it('gives each prompt exactly the dimensions it owns', () => {
    const problems = auditScores(promptTexts(files)).filter((p) => !p.includes('scale <'));
    expect(problems).toEqual([]);
  });

  it('reads the four reviewer dimensions from the shipped prompts', () => {
    const reviewer = path.join(agentsRoot, 'factory', 'reviewer.md');
    const statements = findScoreStatements(promptTexts([reviewer]));
    expect(statements.map((s) => s.dimension).sort()).toEqual([...REVIEW_DIMENSIONS].sort());
    expect(statements.every((s) => s.high === REVIEW_TOP_LEVEL)).toBe(true);
  });

  // The check must fire, not merely pass. A wrong dimension name and a scale that
  // disagrees with the constant are the two defects N5 says were unreachable.
  it('flags a wrong dimension name', () => {
    const problems = auditScores([
      { file: 'agents/factory/evaluator-security.md', text: 'Score: secuirty <0-3>' },
    ]);
    expect(problems.join('\n')).toContain('unknown dimension "secuirty"');
  });

  it('flags a scale that disagrees with the top level', () => {
    const problems = auditScores([
      { file: 'agents/factory/evaluator-security.md', text: 'Score: security <0-4>' },
    ]);
    expect(problems.join('\n')).toContain(`is not <0-${REVIEW_TOP_LEVEL}>`);
  });

  it('flags an evaluator that states a sibling dimension', () => {
    const problems = auditScores([
      {
        file: 'agents/factory/evaluator-security.md',
        text: 'Score: security <0-3>\nScore: performance <0-3>',
      },
    ]);
    expect(problems.join('\n')).toContain('must state only its own dimension "security"');
  });

  it('flags a prompt that owns no dimension but states one', () => {
    const problems = auditScores([
      { file: 'agents/factory.md', text: 'Score: security <0-3>' },
    ]);
    expect(problems.join('\n')).toContain('owns no dimension');
  });

  it('ignores prose that mentions a Score line without stating one', () => {
    const problems = auditScores([
      // Verbatim from agents/factory.md: a mention, not a statement.
      { file: 'agents/factory.md', text: 'reviewer additionally returns four `Score:` lines' },
      { file: 'agents/factory/evaluator-security.md', text: 'allowed only alongside `Score: security 0`.' },
    ]);
    expect(problems).toEqual([]);
  });
});

describe('agent prompts', () => {
  const files = listAgentFiles(agentsRoot);

  it('discovers agent prompt files', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  // The guard for N4. Every agent that produces output must describe that output
  // in its own words; a cross-reference goes stale the moment the sibling changes,
  // and the failure is silent — a missing line reads as "not scored", not "broken".
  it('never delegates an output format to another prompt', () => {
    const offences = findDelegations(files);
    const report = offences.map((o) => `${o.file}:${o.line} [${o.rule}] ${o.text}`);
    expect(report, 'each prompt must state its own output format').toEqual([]);
  });

  it('flags the phrasing N4 shipped with', () => {
    const n4 = 'Follow the same format as the per-unit reviewer.';
    const matched = DELEGATION_PATTERNS.some(({ pattern }) => pattern.test(n4));
    expect(matched).toBe(true);
  });

  it('leaves prose that mentions another agent for other reasons alone', () => {
    const benign = [
      'Apply the same checks and the same severity scale as the reviewer, on one unit.',
      'One artifact proving two criteria is fine: judge both, cite the same file.',
      'The reviewer additionally returns four `Score:` lines and no verdict.',
    ];
    const flagged = benign.filter((line) => DELEGATION_PATTERNS.some(({ pattern }) => pattern.test(line)));
    expect(flagged).toEqual([]);
  });
});
