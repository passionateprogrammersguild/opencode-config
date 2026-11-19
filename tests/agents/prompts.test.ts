import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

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
