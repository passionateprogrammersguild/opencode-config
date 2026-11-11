#!/usr/bin/env node
// Verify that every model this config references resolves in `opencode models`.
// A model that does not resolve fails at call time (e.g. a budget/quality gate
// model), so catch it here instead: after install, or before a factory run.
//
// Usage:
//   node tools/checkModels.mjs            # report only, always exit 0
//   node tools/checkModels.mjs --strict    # exit 1 when anything is unresolved

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const agentsRoot = join(repoRoot, 'agents');
const configPath = join(repoRoot, 'opencode.json');
const strict = process.argv.includes('--strict');

const config = JSON.parse(readFileSync(configPath, 'utf8'));

function stripVariant(model) {
  return model.split('#')[0];
}

function agentFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return agentFiles(full);
    return entry.isFile() && entry.name.endsWith('.md') ? [full] : [];
  });
}

function agentModel(file) {
  const frontmatter = readFileSync(file, 'utf8').split(/^---$/m)[1] ?? '';
  const match = frontmatter.match(/^model:\s*(\S+)\s*$/m);
  return match ? match[1] : undefined;
}

function providerModels(cfg) {
  return Object.entries(cfg.providers ?? {}).flatMap(([provider, settings]) =>
    Object.keys(settings.models ?? {}).map((model) => `${provider}/${model}`),
  );
}

function builtinAgentModels(cfg) {
  return Object.values(cfg.agents ?? {}).flatMap((agent) =>
    typeof agent.model === 'string' ? [agent.model] : [],
  );
}

function declaredModels() {
  const all = [
    config.model,
    ...providerModels(config),
    ...builtinAgentModels(config),
    ...agentFiles(agentsRoot).map(agentModel),
  ];
  return [...new Set(all.filter((model) => typeof model === 'string').map(stripVariant))].sort();
}

function registry() {
  const output = execFileSync('opencode', ['models'], { encoding: 'utf8' });
  return new Set(output.split('\n').filter(Boolean));
}

function main() {
  let available;
  try {
    available = registry();
  } catch (error) {
    console.error(`[models] could not run 'opencode models': ${error.message}`);
    process.exit(0);
  }

  const declared = declaredModels();
  const missing = declared.filter((model) => !available.has(model));

  console.log(`[models] ${declared.length} declared, ${declared.length - missing.length} resolved`);
  for (const model of missing) console.log(`[models] ✗ ${model} is not in 'opencode models'`);

  if (missing.length === 0) return;
  console.log('[models] fix the model id/provider entry in opencode.json, or add the provider');
  if (strict) process.exit(1);
}

main();
