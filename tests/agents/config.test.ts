import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

const repoRoot = path.resolve(__dirname, '../..');
const agentsRoot = path.join(repoRoot, 'agents');
const configPath = path.join(repoRoot, 'opencode.json');
const catalogPath = path.join(__dirname, 'fixtures', 'openrouter-models.json');

const VALID_MODES = ['all', 'subagent', 'primary'];
const VALID_EFFECTS = ['allow', 'ask', 'deny'];
const HOME_PATH_PATTERN = /(?:^|[\s"'(])(?:\/Users\/[^/\s]+|\/home\/[^/\s]+)/;
const VARIANT_PATTERN = /^[a-z0-9-]+$/;

interface AgentConfig {
  description?: unknown;
  mode?: unknown;
  model?: unknown;
  steps?: unknown;
  permissions?: unknown;
}

interface ProviderConfig {
  models?: Record<string, unknown>;
}

interface OpencodeConfig {
  model?: unknown;
  providers?: Record<string, ProviderConfig>;
  agents?: Record<string, AgentConfig>;
  permissions?: AgentConfig['permissions'];
  experimental?: { subagent_depth?: unknown };
  watcher?: { ignore?: unknown };
}

interface ParsedAgent {
  relative: string;
  raw: string;
  frontmatter: Record<string, unknown>;
  body: string;
}

type Validator = (agent: ParsedAgent, allowed: ReadonlySet<string>) => string[];

const config: OpencodeConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
const openrouterCatalog: string[] = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));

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

function splitFrontmatter(raw: string): { source: string; body: string } {
  const lines = raw.split('\n').map((line) => line.replace(/\r$/, ''));
  if (lines[0].trim() !== '---') throw new Error('missing opening frontmatter delimiter');
  const closing = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
  if (closing === -1) throw new Error('missing closing frontmatter delimiter');
  return {
    source: lines.slice(1, closing).join('\n'),
    body: lines.slice(closing + 1).join('\n').trim(),
  };
}

function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAgent(file: string): ParsedAgent {
  const raw = fs.readFileSync(file, 'utf8');
  const relative = path.relative(repoRoot, file);
  const { source, body } = splitFrontmatter(raw);
  const frontmatter = yaml.load(source);
  if (!isMapping(frontmatter)) throw new Error(`${relative} frontmatter is not a mapping`);
  return { relative, raw, frontmatter, body };
}

function stripVariant(model: string): string {
  return model.split('#')[0];
}

function providerModels(cfg: OpencodeConfig): string[] {
  return Object.entries(cfg.providers ?? {}).flatMap(([provider, settings]) =>
    Object.keys(settings.models ?? {}).map((model) => `${provider}/${model}`),
  );
}

function builtinAgentModels(cfg: OpencodeConfig): string[] {
  return Object.values(cfg.agents ?? {}).flatMap((agent) =>
    typeof agent.model === 'string' ? [stripVariant(agent.model)] : [],
  );
}

function catalogModels(models: string[]): string[] {
  return models.map((model) => `openrouter/${model}`);
}

function allowlistFor(cfg: OpencodeConfig, models: string[]): Set<string> {
  return new Set([...providerModels(cfg), ...builtinAgentModels(cfg), ...catalogModels(models)]);
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const substitution = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, substitution);
    }
    previous = current;
  }
  return previous[b.length];
}

function closestModel(target: string, candidates: Iterable<string>): string | undefined {
  let best: { name: string; distance: number } | undefined;
  for (const name of candidates) {
    const distance = editDistance(target, name);
    if (!best || distance < best.distance) best = { name, distance };
  }
  return best?.name;
}

function validateDescription(agent: ParsedAgent): string[] {
  const { description } = agent.frontmatter;
  if (typeof description === 'string' && description.trim() !== '') return [];
  return [`${agent.relative}: description must be a non-empty string`];
}

function validateMode(agent: ParsedAgent): string[] {
  const { mode } = agent.frontmatter;
  if (mode === undefined) return [];
  if (typeof mode === 'string' && VALID_MODES.includes(mode)) return [];
  return [`${agent.relative}: mode must be one of ${VALID_MODES.join(', ')}`];
}

function isPositiveInteger(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function validateSteps(agent: ParsedAgent): string[] {
  const { steps } = agent.frontmatter;
  if (steps === undefined || isPositiveInteger(steps)) return [];
  return [`${agent.relative}: steps must be a positive integer`];
}

function validatePermissionRule(agent: ParsedAgent, rule: unknown, index: number): string[] {
  const where = `${agent.relative}: permissions[${index}]`;
  if (!isMapping(rule)) return [`${where} must be a mapping`];
  const problems: string[] = [];
  if (typeof rule.action !== 'string' || rule.action === '') {
    problems.push(`${where}.action must be a non-empty string`);
  }
  if (typeof rule.resource !== 'string' || rule.resource === '') {
    problems.push(`${where}.resource must be a non-empty string`);
  }
  if (typeof rule.effect !== 'string' || !VALID_EFFECTS.includes(rule.effect)) {
    problems.push(`${where}.effect must be one of ${VALID_EFFECTS.join(', ')}`);
  }
  return problems;
}

function validatePermissions(agent: ParsedAgent): string[] {
  const { permissions } = agent.frontmatter;
  if (permissions === undefined) return [];
  if (!Array.isArray(permissions)) return [`${agent.relative}: permissions must be a list`];
  return permissions.flatMap((rule, index) => validatePermissionRule(agent, rule, index));
}

interface ModelRef {
  readonly raw: string;
  readonly base: string;
  readonly variants: string[];
}

function toModelRef(raw: string): ModelRef {
  const [base, ...variants] = raw.split('#');
  return { raw, base, variants };
}

function validateHomePaths(agent: ParsedAgent): string[] {
  const offending = agent.raw.split('\n').filter((line) => HOME_PATH_PATTERN.test(line));
  if (offending.length === 0) return [];
  return [`${agent.relative}: hardcoded home path(s): ${offending.join(', ')}`];
}

function validateVariants(agent: ParsedAgent, ref: ModelRef): string[] {
  if (ref.variants.length > 1) return [`${agent.relative}: model ${ref.raw} declares more than one variant`];
  if (ref.variants.length === 0 || VARIANT_PATTERN.test(ref.variants[0])) return [];
  return [`${agent.relative}: variant ${ref.variants[0]} must match ${VARIANT_PATTERN}`];
}

function validateAllowlisted(agent: ParsedAgent, ref: ModelRef, allowed: ReadonlySet<string>): string[] {
  if (allowed.has(ref.base)) return [];
  const closest = closestModel(ref.base, allowed);
  const hint = closest ? ` (closest match: ${closest})` : '';
  return [`${agent.relative}: model ${ref.base} is not declared in opencode.json or the OpenRouter catalog${hint}`];
}

function validateModel(agent: ParsedAgent, allowed: ReadonlySet<string>): string[] {
  const { model } = agent.frontmatter;
  if (model === undefined) return [];
  if (typeof model !== 'string') return [`${agent.relative}: model must be a string`];
  const ref = toModelRef(model);
  return [...validateVariants(agent, ref), ...validateAllowlisted(agent, ref, allowed)];
}

const VALIDATORS: Validator[] = [
  validateDescription,
  validateMode,
  validateSteps,
  validatePermissions,
  validateHomePaths,
  validateModel,
];

function collectProblems(agent: ParsedAgent, allowed: ReadonlySet<string>): string[] {
  return VALIDATORS.flatMap((validate) => validate(agent, allowed));
}

function problemsByAgent(agents: ParsedAgent[], allowed: ReadonlySet<string>): Record<string, string[]> {
  return Object.fromEntries(agents.map((agent) => [agent.relative, collectProblems(agent, allowed)]));
}

const allowedModels = allowlistFor(config, openrouterCatalog);
const agents = listAgentFiles(agentsRoot).map(parseAgent);

function syntheticAgent(frontmatter: Record<string, unknown>): ParsedAgent {
  const source = yaml.dump(frontmatter);
  return {
    relative: 'agents/synthetic.md',
    raw: `---\n${source}---\nbody\n`,
    frontmatter,
    body: 'body',
  };
}

function isAllowed(permission: unknown): boolean {
  if (!isMapping(permission)) return false;
  return permission.action === 'external_directory' && permission.effect === 'allow';
}

function allowedExternalPaths(): string[] {
  const permissions = config.permissions;
  if (!Array.isArray(permissions)) return [];
  return permissions.flatMap((permission) =>
    isAllowed(permission) && typeof permission.resource === 'string' ? [permission.resource] : [],
  );
}

describe('agent frontmatter', () => {
  it('discovers agent markdown files', () => {
    expect(agents.length).toBeGreaterThan(0);
  });

  it('every agent satisfies all field validators', () => {
    const problems = problemsByAgent(agents, allowedModels);
    for (const [relative, findings] of Object.entries(problems)) {
      expect(findings, relative).toEqual([]);
    }
  });

  it('every agent model resolves through the allowlist', () => {
    const unresolved = agents
      .flatMap((agent) =>
        typeof agent.frontmatter.model === 'string' ? [stripVariant(agent.frontmatter.model)] : [],
      )
      .filter((base) => !allowedModels.has(base));
    expect(unresolved).toEqual([]);
  });
});

describe('model allowlist', () => {
  it('includes models declared by configured providers', () => {
    expect(providerModels(config)).toContain('openrouter/anthropic/claude-opus-5.5');
  });

  // A provider entry carries routing constraints (e.g. no fallbacks). Declaring a
  // model without one is a lie the config does not need: the catalog already
  // allowlists it, and an empty `body` suggests a binding that is not there.
  it('declares only models that carry provider-specific routing', () => {
    const openrouter = config.providers?.openrouter?.models ?? {};
    for (const [model, settings] of Object.entries(openrouter)) {
      expect(Object.keys(isMapping(settings) ? settings : {}), model).not.toEqual([]);
    }
  });

  it('never assigns a decisions model to an agent', () => {
    const decisionModels = /^openrouter\/(?:~)?typesafe\//;
    const assigned = [...builtinAgentModels(config), ...agents.flatMap((a) =>
      typeof a.frontmatter.model === 'string' ? [stripVariant(a.frontmatter.model)] : [])];
    expect(assigned.filter((model) => decisionModels.test(model))).toEqual([]);
  });

  it('includes models used by built-in agents', () => {
    expect(builtinAgentModels(config)).toContain('openrouter/anthropic/claude-haiku-5.5');
  });

  it('includes catalog models under the openrouter provider', () => {
    expect(catalogModels(openrouterCatalog)).toContain('openrouter/z-ai/glm-5.3-flash');
  });

  it('does not allow catalog models that the catalog does not list', () => {
    expect(allowedModels.has('openrouter/z-ai/glm-5.3-flash-free')).toBe(false);
  });

  it('resolves the configured default model', () => {
    expect(typeof config.model).toBe('string');
    expect(allowedModels.has(stripVariant(config.model as string))).toBe(true);
  });
});

describe('model validation', () => {
  it('rejects a model outside the allowlist and suggests the closest match', () => {
    const agent = syntheticAgent({ description: 'x', model: 'openrouter/z-ai/glm-5.3-flash-free' });
    const problems = collectProblems(agent, allowedModels);
    expect(problems.join('\n')).toContain('z-ai/glm-5.3-flash-free');
    expect(problems.join('\n')).toContain('closest match: openrouter/z-ai/glm-5.3-flash');
  });

  it('rejects malformed variants', () => {
    const agent = syntheticAgent({ description: 'x', model: 'openrouter/anthropic/claude-haiku-5.5#LOW' });
    expect(collectProblems(agent, allowedModels).join('\n')).toContain('variant LOW must match');
  });

  it('rejects multiple variants', () => {
    const agent = syntheticAgent({ description: 'x', model: 'openrouter/anthropic/claude-haiku-5.5#low#high' });
    expect(collectProblems(agent, allowedModels).join('\n')).toContain('more than one variant');
  });

  it('strips the variant to reach the allowlisted model id', () => {
    const variant = 'openrouter/anthropic/claude-haiku-5.5#low';
    expect(stripVariant(variant)).toBe('openrouter/anthropic/claude-haiku-5.5');
    expect(allowedModels.has(stripVariant(variant))).toBe(true);
  });
});

describe('schema validation', () => {
  it('rejects hardcoded home paths', () => {
    const agent = syntheticAgent({ description: 'x', permissions: [{ action: 'edit', resource: '/Users/someone/.opencode/specs/**', effect: 'allow' }] });
    expect(collectProblems(agent, allowedModels).join('\n')).toContain('hardcoded home path');
  });

  it('rejects unknown modes', () => {
    const agent = syntheticAgent({ description: 'x', mode: 'primary-ish' });
    expect(collectProblems(agent, allowedModels).join('\n')).toContain('mode must be one of');
  });

  it('rejects invalid permission effects', () => {
    const agent = syntheticAgent({ description: 'x', permissions: [{ action: 'edit', resource: '*', effect: 'maybe' }] });
    expect(collectProblems(agent, allowedModels).join('\n')).toContain('effect must be one of');
  });

  it('rejects non-list permissions', () => {
    const agent = syntheticAgent({ description: 'x', permissions: 'all' });
    expect(collectProblems(agent, allowedModels).join('\n')).toContain('permissions must be a list');
  });
});

describe('edit distance', () => {
  it('measures single-character changes', () => {
    expect(editDistance('flash', 'flash')).toBe(0);
    expect(editDistance('flash', 'flosh')).toBe(1);
    expect(editDistance('flash', 'flashy')).toBe(1);
  });

  it('picks the nearest candidate', () => {
    expect(closestModel('alpha', ['alpah', 'beta', 'alpha'])).toBe('alpha');
    expect(closestModel('beta', ['alpah', 'beta-1'])).toBe('beta-1');
  });
});

describe('opencode.json', () => {
  it('resolves every configured agent model', () => {
    expect(builtinAgentModels(config).filter((base) => !allowedModels.has(base))).toEqual([]);
  });

  it('allows external directory access to plan and spec folders', () => {
    const allowed = allowedExternalPaths();
    expect(allowed).toContain('~/.opencode/plan/**');
    expect(allowed).toContain('~/.opencode/specs/**');
  });

  it('keeps a subagent depth of at least two', () => {
    const depth = config.experimental?.subagent_depth;
    expect(typeof depth).toBe('number');
    expect(depth as number).toBeGreaterThanOrEqual(2);
  });

  it('ignores atomic install temp files in the watcher', () => {
    const ignore = config.watcher?.ignore;
    expect(Array.isArray(ignore)).toBe(true);
    expect(ignore as string[]).toContain('**/*.tmp.*');
    expect(ignore as string[]).toContain('**/*.old.*');
  });
});


