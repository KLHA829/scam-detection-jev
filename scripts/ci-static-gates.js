#!/usr/bin/env node
// @ts-check
'use strict';

/**
 * Fast CI checks: verify-skill doc drift, CONTEXT_LLM default consistency, alias redirect.
 * Complements lib/agent-trust.test.js (npm test) with a cheap gate that needs no npm ci.
 */

const fs = require('fs');
const path = require('path');
const { loadAndValidatePolicy } = require('./check-factory-policy');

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

function listMdUnder(dirRel) {
  const dir = path.join(ROOT, dirRel);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith('.md'))
    .map((n) => `${dirRel}/${n}`);
}

const SCORE_PRIMARY_BANNED = [
  { label: 'scripted smoke feature is score archive', re: /scripted smoke feature is score archive/i },
  { label: 'createScoreClient in drivers', re: /createScoreClient/ },
  {
    label: 'live score smoke without lab qualifier',
    re: /primary smoke.*(?:score-archive|POST \/v1\/score)/i,
  },
];

const VERIFY_SKILL = '.cursor/skills/verify-scam-bot';
const VERIFY_ALIAS = '.cursor/skills/verify-scam-detection-jev';

function gateFactoryPolicy() {
  const result = loadAndValidatePolicy(ROOT);
  if (!result.ok) {
    fail(`factory-policy.yaml invalid: ${result.errors.join('; ')}`);
  } else {
    pass('factory-policy.yaml parses and validates');
  }
}

function gateScorePrimaryDocs() {
  const files = [
    `${VERIFY_SKILL}/SKILL.md`,
    ...listMdUnder(`${VERIFY_SKILL}/features`),
  ];

  for (const rel of files) {
    const text = readRepo(rel);
    for (const { label, re } of SCORE_PRIMARY_BANNED) {
      if (re.test(text)) {
        fail(`${rel} matches banned score-primary phrase: ${label}`);
      }
    }
  }
  const labDriver = `${VERIFY_SKILL}/bin/drive-score-archive`;
  if (fs.existsSync(path.join(ROOT, labDriver))) {
    fail(`${labDriver} must stay removed`);
  }
  pass('verify-scam-bot docs/drivers do not teach score-primary live smoke');
}

const CONTEXT_LLM_DEFAULT_OFF = [
  /CONTEXT_LLM_ENABLED[^.\n]{0,80}default\s+off/i,
  /default\s+off[^.\n]{0,80}CONTEXT_LLM_ENABLED/i,
];

function gateContextLlmDefault() {
  const ctx = readRepo('lib/context-llm.js');
  if (!/envFlag\(env,\s*'CONTEXT_LLM_ENABLED',\s*true\)/.test(ctx)) {
    fail('lib/context-llm.js must default CONTEXT_LLM_ENABLED to true via envFlag(..., true)');
  } else {
    pass('lib/context-llm.js defaults CONTEXT_LLM_ENABLED on');
  }

  const docFiles = [
    `${VERIFY_SKILL}/SKILL.md`,
    ...listMdUnder(`${VERIFY_SKILL}/features`),
  ];
  for (const rel of docFiles) {
    const text = readRepo(rel);
    for (const re of CONTEXT_LLM_DEFAULT_OFF) {
      if (re.test(text)) {
        fail(`${rel} claims CONTEXT_LLM_ENABLED defaults off; code defaults on (AGENTS.md)`);
      }
    }
  }
  pass('verify-scam-bot feature docs agree CONTEXT_LLM_ENABLED defaults on');
}

function gateVerifyAliasRedirect() {
  const aliasSkill = readRepo(`${VERIFY_ALIAS}/SKILL.md`);
  if (!/verify-scam-bot/.test(aliasSkill) || !/Canonical verification skill/i.test(aliasSkill)) {
    fail(`${VERIFY_ALIAS}/SKILL.md must redirect to verify-scam-bot`);
  }
  const shim = readRepo(`${VERIFY_ALIAS}/bin/_canonical`);
  if (!/verify-scam-bot\/bin/.test(shim)) {
    fail(`${VERIFY_ALIAS}/bin/_canonical must point at verify-scam-bot/bin`);
  }
  const legacyArtifacts = path.join(ROOT, VERIFY_ALIAS, 'artifacts');
  if (fs.existsSync(legacyArtifacts)) {
    fail(`${VERIFY_ALIAS}/artifacts must not exist (legacy duplicate harness)`);
  }
  const featDir = path.join(ROOT, VERIFY_ALIAS, 'features');
  const md = fs.readdirSync(featDir).filter((n) => n.endsWith('.md')).sort();
  if (md.join(',') !== 'README.md') {
    fail(`${VERIFY_ALIAS}/features must only contain README.md redirect`);
  }
  pass('verify-scam-detection-jev alias still redirects to verify-scam-bot');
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
  /** @type {string[] | null} */
  let cycle = null;

  function dfs(file) {
    if (cycle || visited.has(file)) return;
    if (visiting.has(file)) {
      cycle = stack.slice(stack.indexOf(file)).concat(file);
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

  if (cycle) {
    fail(`circular require() dependency: ${cycle.map((file) => path.relative(ROOT, file)).join(' -> ')}`);
  } else {
    pass('no circular require() dependencies in production JS');
  }
}

gateFactoryPolicy();
gateScorePrimaryDocs();
gateContextLlmDefault();
gateVerifyAliasRedirect();
gateAgentsMdPaths();
gateNoCircularRequires();

if (failures > 0) {
  console.error(`ci-static-gates: ${failures} gate(s) failed`);
  process.exit(1);
}
console.log('ci-static-gates: all gates passed');
