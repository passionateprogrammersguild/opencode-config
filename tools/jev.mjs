#!/usr/bin/env node
// Call Jev (TypeSafe System One) through OpenRouter's Decisions API.
//
// Jev is a decisions model, not a chat model: it cannot be an agent `model:`.
// Agents call this script and branch on the typed answers it prints.
//
//   node tools/jev.mjs --preset tier_routing < state.json
//   node tools/jev.mjs --request req.json     # full {state, questions} body
//
// stdout: { model, answers, decision, usage }; exit 0.
// exit 2: unavailable/unauthenticated/rate-limited -> caller reports `blocked`.

import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ENDPOINT = 'https://openrouter.ai/api/alpha/decisions';
// jev-latest was removed from OpenRouter (404 on /models and the decisions API);
// pin the concrete version and let checkModels.mjs probe it for real.
export const DEFAULT_MODEL = 'typesafe/jev-1.14';
const MODEL = process.env.JEV_MODEL ?? DEFAULT_MODEL;
// The docs' band: 0.70 and above reads as yes, 0.30 and below as no, and only
// the open interval in between is uncertain (`NO < p < YES` in the reference
// code). The boundaries are the whole point of a gate, so match them exactly
// rather than rounding into a guess.
const YES = 0.7;
const NO = 0.3;

const noul = (q, t, f) => ({ type: 'noul', instructions: q, criteria: { true: t, false: f } });

const PRESETS = {
  tier_routing: () => ({
    questions: {
      one_file: noul('Can `request` be met by editing exactly one file?',
        'One file changes; nothing else', 'Two or more files change'),
      many_units: noul('Does `request` need two or more units with disjoint files?',
        'At least two disjoint pieces of work', 'One piece, or the pieces overlap'),
    },
  }),
  unit_independence: () => ({
    questions: {
      shared_files: noul('Do `unit_a` and `unit_b` change any of the same files?',
        'At least one path appears in both lists', 'No path appears in both lists'),
      shared_dependency: noul('Does `unit_b` depend on code `unit_a` introduces?',
        'Order matters', 'Either order works'),
    },
  }),
  // One request, one Noul per criterion: the fan-out pattern. The state carries
  // `criteria` (an array of strings); every criterion is judged independently.
  adequacy: (state) => ({
    questions: Object.fromEntries(
      (state.criteria ?? []).map((criterion, index) => [
        `criterion_${index}`,
        {
          type: 'noul',
          // Structure, not string-splicing: the criterion travels as its own field
          // and the question text stays fixed, as the docs recommend.
          instructions: {
            criterion,
            question: 'Can an outside judge decide whether `criterion` is met from one artifact?',
          },
          criteria: {
            true: 'States an observable outcome: exit code, file content, HTTP status, rendered state',
            false: 'A vague aspiration such as "works well"; no artifact could settle it',
          },
        },
      ]),
    ),
  }),
};

const band = (p) => (p >= YES ? 'yes' : p <= NO ? 'no' : 'unsure');

// One decider per preset, keyed like PRESETS so a preset cannot exist without a
// way to read its answers.
const DECIDERS = {
  tier_routing(answers) {
    // The middle band is a no on one_file plus a mid-band many_units: the change
    // spans several files but may not decompose into disjoint units, so a human
    // must look before it becomes a standard sequential pipeline.
    const single = band(answers.one_file.noul);
    const multi = band(answers.many_units.noul);
    if (single === 'yes') return 'trivial';
    if (multi === 'yes') return 'large';
    if (single === 'unsure' || multi === 'unsure') return 'review';
    return 'standard';
  },

  unit_independence(answers) {
    // Fan-out: both questions are always asked; code decides which one matters.
    // Shared files settle it; the dependency question only decides the rest.
    const files = band(answers.shared_files.noul);
    if (files === 'yes') return 'sequential';
    const dep = band(answers.shared_dependency.noul);
    if (files === 'unsure' || dep === 'unsure') return 'review';
    return dep === 'yes' ? 'sequential' : 'parallel';
  },

  adequacy(answers) {
    const bands = Object.values(answers).map((a) => band(a.noul));
    const weak = bands.filter((b) => b !== 'yes');
    // A gate may not guess: any criterion below the yes threshold blocks.
    if (weak.length === 0) return 'adequate';
    return bands.includes('unsure') ? 'review' : 'inadequate';
  },
};

export function decide(preset, answers) {
  const decider = DECIDERS[preset];
  return decider ? decider(answers) : undefined;
}

// Resolve the OpenRouter key: environment first, then the key opencode already stores.
// Agents inside opencode do not inherit a shell export, so the stored credential keeps
// the presets usable without duplicating secrets into a dotfile.
function storedKey() {
  try {
    const db = join(homedir(), '.local/share/opencode/opencode.db');
    const value = execFileSync('sqlite3', [
      db,
      "select value from credential where label='OpenRouter' and active=1 limit 1;",
    ], { encoding: 'utf8' });
    return JSON.parse(value).key;
  } catch {
    return undefined;
  }
}

function apiKey() {
  const key = process.env.OPENROUTER_API_KEY ?? storedKey();
  if (!key) {
    throw new Error('no OpenRouter key: export OPENROUTER_API_KEY, or `opencode auth login`');
  }
  return key;
}

export const openrouterKey = apiKey;

export const presets = PRESETS;

export async function main() {
  const argv = process.argv.slice(2);
  const flag = argv[0];
  const arg = argv[1];
  const raw = await new Promise((res) => {
    let s = '';
    process.stdin.on('data', (d) => (s += d)).on('end', () => res(s));
  });

  let body;
  let preset;
  if (flag === '--request') {
    body = JSON.parse(raw);
  } else if (flag === '--preset') {
    preset = arg;
    const build = PRESETS[preset];
    if (!build) throw new Error(`unknown preset: ${preset}`);
    const state = JSON.parse(raw);
    body = { model: MODEL, state, ...build(state) };
  } else {
    throw new Error('usage: jev.mjs --preset <name> | --request <file>  (JSON on stdin)');
  }

  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey()}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: body.model ?? MODEL, ...body }),
  });

  if (!res.ok) {
    console.error(`[jev] ${res.status} ${(await res.text()).slice(0, 300)}`);
    process.exit(2);
  }

  const json = await res.json();
  const out = { model: json.model, answers: json.answers, usage: json.usage };
  if (preset) Object.assign(out, { decision: decide(preset, json.answers) });
  console.log(JSON.stringify(out, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[jev] ${err.message}`);
    process.exit(2);
  });
}
