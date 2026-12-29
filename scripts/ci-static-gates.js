#!/usr/bin/env node
// @ts-check
'use strict';

/**
 * Fast CI checks: CONTEXT_LLM default consistency, AGENTS.md paths, require cycles,
 * chat API chokepoint, and egress boundaries.
 * Complements lib/agent-trust.test.js (npm test) with a cheap gate that needs no npm ci.
 */

const fs = require('fs');
const path = require('path');
const {
  LAYERS,
  SQLITE_OWNER,
  CHAT_API_OWNER,
  EGRESS_MODULE_FILES,
  EGRESS_FETCH_FILES,
  NETWORK_MODULE_NAMES,
} = require('./boundaries');

const ROOT = path.join(__dirname, '..');
let failures = 0;

function fail(message) {
  console.error(`ci-static-gates: ${message}`);
  failures += 1;
}

function pass(message) {
  console.log(`ok: ${message}`);
}

function readRepo(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function gateContextLlmDefault() {
  const ctx = readRepo('lib/pipeline/context-llm.js');
  if (!/envFlag\(env,\s*'CONTEXT_LLM_ENABLED',\s*true\)/.test(ctx)) {
    fail('lib/pipeline/context-llm.js must default CONTEXT_LLM_ENABLED to true via envFlag(..., true)');
  } else {
    pass('lib/pipeline/context-llm.js defaults CONTEXT_LLM_ENABLED on');
  }
}

function gateAgentsMdPaths() {
  const text = readRepo('AGENTS.md');
  const missing = [];

  for (const match of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    let target = match[1];
    if (/^https?:\/\//.test(target) || target.startsWith('#')) continue;
    target = target.split('#')[0];
    if (target && !fs.existsSync(path.join(ROOT, target))) {
      missing.push(`link target ${target}`);
    }
  }

  const tableSection = text.split('## Where things live')[1];
  const table = tableSection ? tableSection.split(/\r?\n## /)[0] : '';
  const cells = [];
  for (const line of table.split(/\r?\n/)) {
    if (!line.startsWith('|') || /^\|[\s-|]*\|$/.test(line)) continue;
    const first = line.split('|')[1] || '';
    if (first.trim() === 'Path') continue;
    for (const part of first.split(',')) {
      const ticked = part.trim().match(/^`(.+)`$/);
      if (ticked) cells.push(ticked[1]);
    }
  }

  const enforcementLine = text.split(/\r?\n/).find((line) => line.includes('Enforcement:'));
  if (enforcementLine) {
    for (const match of enforcementLine.matchAll(/`([^`]+)`/g)) {
      cells.push(match[1]);
    }
  }

  for (const cell of cells) {
    if (!fs.existsSync(path.join(ROOT, cell))) {
      missing.push(`file map path ${cell}`);
    }
  }

  if (missing.length > 0) {
    fail(`AGENTS.md references missing paths: ${missing.join(', ')}`);
  } else {
    pass('AGENTS.md file map and links resolve on disk');
  }
}

function gateFormalSkillAndClaudePaths() {
  const docs = [
    '.cursor/skills/verify-formal-invariants/SKILL.md',
    '.cursor/skills/scam-bot-dev-workflow/SKILL.md',
    'formal/lean/README.md',
    'CLAUDE.md',
  ];
  const staleFlatRx = /\blib\/(?:handle-incoming|block-policy|context-llm|llm-review|link-rules|pii-xxx|url-extract|lookalike|malicious-hosts)\.js\b/g;
  const missing = [];

  for (const rel of docs) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) {
      missing.push(`missing doc ${rel}`);
      continue;
    }
    const text = fs.readFileSync(abs, 'utf8');
    for (const m of text.matchAll(staleFlatRx)) {
      missing.push(`${rel} references stale flat path ${m[0]}`);
    }
    for (const m of text.matchAll(/`((?:lib|scripts|formal|\.cursor\/skills)\/[A-Za-z0-9._/-]+\.(?:js|py|sh|md|lean))`/g)) {
      const target = m[1];
      if (target.includes('*')) continue;
      if (!fs.existsSync(path.join(ROOT, target))) {
        missing.push(`${rel} references missing path ${target}`);
      }
    }
  }

  if (missing.length > 0) {
    fail(`skill/CLAUDE doc drift: ${missing.join(', ')}`);
  } else {
    pass('formal verification skill, formal/lean/README.md, and CLAUDE.md paths resolve with zero stale flat lib/ paths');
  }
}

function walkProductionJs(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkProductionJs(file));
    } else if (entry.isFile() && entry.name.endsWith('.js') && !entry.name.endsWith('.test.js')) {
      out.push(path.normalize(file));
    }
  }
  return out;
}

function resolveRequireTarget(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.js`, path.join(base, 'index.js')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return path.normalize(candidate);
    }
  }
  return null;
}

function gateChatApiChokepoint() {
  const owner = path.normalize(path.join(ROOT, CHAT_API_OWNER));
  const files = [
    path.normalize(path.join(ROOT, 'whatsapp-bot.js')),
    ...walkProductionJs(path.join(ROOT, 'lib')),
  ];
  const banned = /\bpostChat(?:Completions|Json)\b|chat\/completions/;
  let bad = 0;
  for (const file of files) {
    if (file === owner) continue;
    if (banned.test(fs.readFileSync(file, 'utf8'))) {
      fail(`${path.relative(ROOT, file)} must reach the chat API only through requestMaskedChat (${CHAT_API_OWNER})`);
      bad += 1;
    }
  }
  if (!bad) pass('chat API is reached only through requestMaskedChat');
}

const NETWORK_MODULES = new RegExp(
  `require\\(\\s*['"](?:node:)?(?:${NETWORK_MODULE_NAMES.join('|')})['"]\\s*\\)`,
);
const NETWORK_CALLS = /\bfetch(?:Impl)?\s*\(|\bnew\s+(?:EventSource|WebSocket|XMLHttpRequest)\b/;
const EGRESS = {
  modules: [...EGRESS_MODULE_FILES],
  calls: [...EGRESS_FETCH_FILES],
};
const PY_NETWORK = /^\s*(?:import|from)\s+(?:requests|httpx|aiohttp|socket|urllib\.request|http\.client)\b/m;

function gateSqliteOwner() {
  const owner = path.normalize(path.join(ROOT, SQLITE_OWNER));
  const files = [
    path.normalize(path.join(ROOT, 'whatsapp-bot.js')),
    ...walkProductionJs(path.join(ROOT, 'lib')),
  ];
  const banned = /require\(\s*['"](?:node:)?sqlite['"]\s*\)/;
  let bad = 0;
  for (const file of files) {
    if (file === owner) continue;
    if (banned.test(fs.readFileSync(file, 'utf8'))) {
      fail(`${path.relative(ROOT, file)} must not require SQLite (owner: ${SQLITE_OWNER})`);
      bad += 1;
    }
  }
  if (!bad) pass('SQLite is required only by lib/store/db.js');
}

function gateEgress() {
  let bad = 0;
  const files = [
    path.normalize(path.join(ROOT, 'whatsapp-bot.js')),
    ...walkProductionJs(path.join(ROOT, 'lib')),
  ];
  for (const file of files) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    const text = fs.readFileSync(file, 'utf8');
    if (NETWORK_MODULES.test(text) && !EGRESS.modules.includes(rel)) {
      fail(`${rel} must not require network modules (offline-only; allowed: ${EGRESS.modules.join(', ')})`);
      bad += 1;
    }
    if (NETWORK_CALLS.test(text) && !EGRESS.calls.includes(rel)) {
      fail(`${rel} must not make network calls (only the mask worker, LLM, wa-bridge clients and caregiver alerts may: ${EGRESS.calls.join(', ')})`);
      bad += 1;
    }
  }
  const rootPyFiles = fs
    .readdirSync(ROOT)
    .filter((name) => name.endsWith('.py') && !name.startsWith('test_'))
    .sort();
  for (const rel of rootPyFiles) {
    if (PY_NETWORK.test(readRepo(rel))) {
      fail(`${rel} must not import network client modules`);
      bad += 1;
    }
  }
  if (!bad) pass('live code reaches the network only via mask worker, LLM, wa-bridge clients and caregiver alerts');
}

function gateNoCircularRequires() {
  const files = [
    path.normalize(path.join(ROOT, 'whatsapp-bot.js')),
    ...walkProductionJs(path.join(ROOT, 'lib')),
  ];
  const fileSet = new Set(files);
  const edges = new Map();

  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const targets = [];
    for (const match of text.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      const target = resolveRequireTarget(file, match[1]);
      if (target && fileSet.has(target)) targets.push(target);
    }
    edges.set(file, targets);
  }

  const visiting = new Set();
  const visited = new Set();
  const stack = [];
  /** @type {{ cycle: string[] | null }} */
  const state = { cycle: null };

  function dfs(file) {
    if (state.cycle || visited.has(file)) return;
    if (visiting.has(file)) {
      state.cycle = stack.slice(stack.indexOf(file)).concat(file);
      return;
    }
    visiting.add(file);
    stack.push(file);
    for (const target of edges.get(file) || []) dfs(target);
    stack.pop();
    visiting.delete(file);
    visited.add(file);
  }

  for (const file of files) dfs(file);

  if (state.cycle) {
    fail(`circular require() dependency: ${state.cycle.map((file) => path.relative(ROOT, file)).join(' -> ')}`);
  } else {
    pass('no circular require() dependencies in production JS');
  }
}

function gateLibRootProductionFiles() {
  const libDir = path.join(ROOT, 'lib');
  const offenders = fs.readdirSync(libDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js') && !entry.name.endsWith('.test.js'))
    .map((entry) => `lib/${entry.name}`)
    .sort();
  if (offenders.length > 0) {
    fail(`production JS must live inside lib/{${Object.keys(LAYERS).join(',')}}/ (found: ${offenders.join(', ')})`);
    return;
  }
  const layerDirs = new Set(Object.values(LAYERS).map((layer) => layer.dir));
  const stray = walkProductionJs(libDir)
    .map((file) => path.relative(ROOT, file).split(path.sep).join('/'))
    .filter((rel) => ![...layerDirs].some((dir) => rel.startsWith(`${dir}/`)));
  if (stray.length > 0) {
    fail(`production JS outside the five lib layers: ${stray.join(', ')}`);
    return;
  }
  pass('lib/ root contains no production JS and every lib file is inside a layer');
}

gateContextLlmDefault();
gateAgentsMdPaths();
gateFormalSkillAndClaudePaths();
gateNoCircularRequires();
gateChatApiChokepoint();
gateEgress();
gateSqliteOwner();
gateLibRootProductionFiles();

if (failures > 0) {
  console.error(`ci-static-gates: ${failures} gate(s) failed`);
  process.exit(1);
}
console.log('ci-static-gates: all gates passed');
