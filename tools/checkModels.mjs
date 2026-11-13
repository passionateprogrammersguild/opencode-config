#!/usr/bin/env node
// Verify that every model this config references actually resolves upstream.
// A model that does not resolve fails at call time (a budget/quality gate model,
// a subagent, the default model), so catch it here instead: after install, or
// before a factory run.
//
// Two validation paths, because the two kinds of model are served differently:
//
//   chat models      GET  /api/v1/models/{id}/endpoints  -> at least one endpoint
//   decisions models POST /api/alpha/decisions           -> typed answer for a real probe
//
// Decisions models (typesafe/*) are invisible to the models list, so no amount of
// grepping `opencode models` proves they work. Only a real decisions call does.
//
// Usage:
//   node tools/checkModels.mjs            # report only, always exit 0
//   node tools/checkModels.mjs --strict    # exit 1 when anything is unresolved

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_MODEL, openrouterKey } from './jev.mjs';

const API = 'https://openrouter.ai/api/v1';
const DECISIONS_ENDPOINT = 'https://openrouter.ai/api/alpha/decisions';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const agentsRoot = join(repoRoot, 'agents');
const configPath = join(repoRoot, 'opencode.json');
const strict = process.argv.includes('--strict');

const config = JSON.parse(readFileSync(configPath, 'utf8'));

// A decisions model is any id served by the decisions API: `typesafe/*` on
// OpenRouter. It cannot be probed through the chat endpoints path.
const DECISIONS = /^(?:openrouter\/)?(?:~)?typesafe\//;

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

function agentModels(file) {
  const frontmatter = readFileSync(file, 'utf8').split(/^---$/m)[1] ?? '';
  return [...frontmatter.matchAll(/^model:\s*(\S+)\s*$/gm)].map((match) => match[1]);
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

// Declared = everything the config points at, plus the Jev default, which the
// config reaches only through tools/jev.mjs.
function declaredModels() {
  const all = [
    config.model,
    ...providerModels(config),
    ...builtinAgentModels(config),
    ...agentFiles(agentsRoot).flatMap(agentModels),
    `openrouter/${process.env.JEV_MODEL ?? DEFAULT_MODEL}`,
  ];
  return [...new Set(all.filter((model) => typeof model === 'string').map(stripVariant))].sort();
}

// `openrouter/anthropic/claude-haiku-5.5` -> `anthropic/claude-haiku-5.5`.
// Ids under another provider are not OpenRouter ids and cannot be probed here.
function openrouterId(model) {
  const [provider, ...rest] = model.split('/');
  if (provider !== 'openrouter' || rest.length === 0) return undefined;
  return rest.join('/').replace(/^~/, '');
}

async function endpointsOk(id) {
  const res = await fetch(`${API}/models/${id}/endpoints`);
  if (!res.ok) return { ok: false, detail: `HTTP ${res.status}` };
  const json = await res.json();
  const endpoints = json.data?.endpoints ?? [];
  if (endpoints.length === 0) {
    // Router aliases (`~provider/model-latest`) resolve elsewhere; a bare 0 is not
    // proof of a live model, so report it rather than passing it silently.
    return { ok: false, detail: 'no endpoints listed' };
  }
  return { ok: true, detail: `${endpoints.length} endpoints` };
}

async function decisionsOk(id) {
  const key = openrouterKey();
  const res = await fetch(DECISIONS_ENDPOINT, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: id,
      state: { probe: 'model availability check' },
      questions: {
        reachable: {
          type: 'noul',
          instructions: 'Is this request a model availability probe?',
          criteria: { true: 'A probe is running', false: 'Something else' },
        },
      },
    }),
  });
  const text = await res.text();
  if (!res.ok) return { ok: false, detail: `HTTP ${res.status} ${text.slice(0, 160)}` };
  const json = JSON.parse(text);
  if (typeof json.answers?.reachable?.noul !== 'number') {
    return { ok: false, detail: 'no typed answer in the response' };
  }
  return { ok: true, detail: `answered via ${json.model ?? id}` };
}

async function check(model) {
  const id = openrouterId(model);
  if (!id) return { ok: false, detail: 'not an openrouter model id; cannot probe' };
  try {
    return DECISIONS.test(model) ? await decisionsOk(id) : await endpointsOk(id);
  } catch (error) {
    // Unverified is not unresolved: a missing key or a dead network is reported
    // but never fails --strict, so an offline machine does not look like a bad config.
    return { ok: undefined, detail: `unverified: ${error.message}` };
  }
}

async function main() {
  const declared = declaredModels();
  const results = await Promise.all(declared.map(async (model) => [model, await check(model)]));

  const failed = results.filter(([, result]) => result.ok === false);
  const unverified = results.filter(([, result]) => result.ok === undefined);

  console.log(`[models] ${declared.length} declared, ${declared.length - failed.length - unverified.length} resolved`);
  for (const [model, result] of failed) console.log(`[models] ✗ ${model}: ${result.detail}`);
  for (const [model, result] of unverified) console.log(`[models] ? ${model}: ${result.detail}`);

  if (failed.length === 0) return;
  console.log('[models] fix the model id/provider entry in opencode.json, or add the provider');
  if (strict) process.exit(1);
}

main().catch((error) => {
  console.error(`[models] ${error.message}`);
  if (strict) process.exit(1);
});
