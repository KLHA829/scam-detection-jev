#!/usr/bin/env node
// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const LOCAL_ONLY_PROTECTED_PATHS = new Set(['.env']);
const REQUIRED_PROTECTED_PATHS = [
  'factory-policy.yaml',
  '.github/workflows/**',
  'AGENTS.md',
  'PRODUCT.md',
  'ARCHITECTURE.md',
  'scripts/ci-static-gates.js',
  'scripts/check-factory-policy.js',
  'scripts/check-factory-policy.test.js',
];

/**
 * @param {number} line
 * @param {string} message
 * @returns {Error}
 */
function yamlError(line, message) {
  return new Error(`Line ${line}: ${message}`);
}

/**
 * Strip comments and blank lines while preserving quoted content.
 * @param {string} text
 * @returns {{ line: number, indent: number, content: string }[]}
 */
function preprocessYamlLines(text) {
  const rows = [];
  const rawLines = text.split(/\r?\n/);
  for (let index = 0; index < rawLines.length; index += 1) {
    const lineNumber = index + 1;
    const raw = rawLines[index];
    let output = '';
    let inSingle = false;
    let inDouble = false;
    let escaped = false;

    for (let column = 0; column < raw.length; column += 1) {
      const ch = raw[column];
      if (inDouble) {
        output += ch;
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inDouble = false;
        continue;
      }
      if (inSingle) {
        output += ch;
        if (ch === "'") {
          if (raw[column + 1] === "'") {
            output += raw[column + 1];
            column += 1;
          } else {
            inSingle = false;
          }
        }
        continue;
      }
      if (ch === '\t') throw yamlError(lineNumber, 'tabs are not allowed outside quoted strings or comments');
      const beginsToken = column === 0 || /\s/.test(raw[column - 1]);
      if (ch === "'" && beginsToken) {
        inSingle = true;
        output += ch;
        continue;
      }
      if (ch === '"' && beginsToken) {
        inDouble = true;
        output += ch;
        continue;
      }
      if (ch === '#' && (column === 0 || /\s/.test(raw[column - 1]))) break;
      output += ch;
    }

    const trimmedEnd = output.replace(/\s+$/, '');
    if (trimmedEnd.trim().length === 0) continue;
    const indentMatch = trimmedEnd.match(/^ */);
    const indent = indentMatch ? indentMatch[0].length : 0;
    if (indent % 2 !== 0) throw yamlError(lineNumber, 'indentation must use two-space steps');
    const content = trimmedEnd.slice(indent);
    if (content === '---' || content === '...') throw yamlError(lineNumber, 'YAML document markers are not supported');
    if (content.startsWith('%')) throw yamlError(lineNumber, 'YAML directives are not supported');
    rows.push({ line: lineNumber, indent, content });
  }
  return rows;
}

/**
 * @param {string} raw
 * @param {number} line
 * @returns {string | number | boolean | null}
 */
function parseScalar(raw, line) {
  const value = raw.trim();
  if (value.length === 0) return null;

  if (value.startsWith("'")) {
    let result = '';
    for (let index = 1; index < value.length; index += 1) {
      const ch = value[index];
      if (ch !== "'") {
        result += ch;
        continue;
      }
      if (value[index + 1] === "'") {
        result += "'";
        index += 1;
        continue;
      }
      const trailing = value.slice(index + 1).trim();
      if (trailing.length > 0) throw yamlError(line, 'unexpected text after closing single quote');
      return result;
    }
    throw yamlError(line, 'unclosed single-quoted string');
  }

  if (value.startsWith('"')) {
    let result = '';
    for (let index = 1; index < value.length; index += 1) {
      const ch = value[index];
      if (ch === '"') {
        const trailing = value.slice(index + 1).trim();
        if (trailing.length > 0) throw yamlError(line, 'unexpected text after closing double quote');
        return result;
      }
      if (ch !== '\\') {
        result += ch;
        continue;
      }
      index += 1;
      if (index >= value.length) throw yamlError(line, 'unclosed double-quoted string');
      const esc = value[index];
      const escapes = new Map([
        ['"', '"'],
        ['\\', '\\'],
        ['n', '\n'],
        ['r', '\r'],
        ['t', '\t'],
        ['/', '/'],
        ['b', '\b'],
        ['f', '\f'],
        ['0', '\0'],
      ]);
      if (esc === 'u') {
        const hex = value.slice(index + 1, index + 5);
        if (!/^[0-9A-Fa-f]{4}$/.test(hex)) throw yamlError(line, 'invalid unicode escape in double-quoted string');
        result += String.fromCharCode(parseInt(hex, 16));
        index += 4;
        continue;
      }
      if (!escapes.has(esc)) throw yamlError(line, `invalid escape \\${esc} in double-quoted string`);
      result += escapes.get(esc);
    }
    throw yamlError(line, 'unclosed double-quoted string');
  }

  if (/^[[{|>&*!%@`]/.test(value)) {
    throw yamlError(line, 'flow collections, block scalars, anchors, aliases, tags, and reserved indicators are not supported');
  }
  if (/^-?\d+$/.test(value)) {
    const integer = Number(value);
    if (!Number.isSafeInteger(integer)) throw yamlError(line, 'integer is outside the safe numeric range');
    return integer;
  }
  if (/^-?\d+\.\d+$/.test(value)) return Number(value);
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  return value;
}

/**
 * @param {string} content
 * @returns {boolean}
 */
function isSequenceItem(content) {
  return content === '-' || content.startsWith('- ');
}

/**
 * @param {string} content
 * @param {number} line
 * @returns {{ key: string, value: string | undefined }}
 */
function splitMappingEntry(content, line) {
  const match = content.match(/^([A-Za-z0-9_-]+):(?:\s+(.*))?$/);
  if (!match) throw yamlError(line, 'expected a mapping entry in the form key: value');
  return { key: match[1], value: match[2] };
}

/**
 * @param {{ lines: { line: number, indent: number, content: string }[], index: number }} state
 * @param {number} indent
 * @returns {Record<string, unknown>}
 */
function parseMapping(state, indent) {
  /** @type {Record<string, unknown>} */
  const output = {};
  while (state.index < state.lines.length) {
    const row = state.lines[state.index];
    if (row.indent < indent) break;
    if (row.indent > indent) throw yamlError(row.line, 'unexpected indentation in mapping');
    if (isSequenceItem(row.content)) throw yamlError(row.line, 'sequence item cannot appear directly in a mapping');

    const { key, value } = splitMappingEntry(row.content, row.line);
    if (Object.prototype.hasOwnProperty.call(output, key)) throw yamlError(row.line, `duplicate mapping key "${key}"`);
    state.index += 1;

    if (value !== undefined) {
      output[key] = parseScalar(value, row.line);
      const next = state.lines[state.index];
      if (next && next.indent > indent) throw yamlError(next.line, 'unexpected indentation after a scalar value');
      continue;
    }

    const next = state.lines[state.index];
    if (next && next.indent > indent) {
      if (next.indent !== indent + 2) throw yamlError(next.line, 'nested blocks must indent by exactly two spaces');
      output[key] = parseYamlNode(state, next.indent);
    } else {
      output[key] = null;
    }
  }
  return output;
}

/**
 * @param {{ lines: { line: number, indent: number, content: string }[], index: number }} state
 * @param {number} indent
 * @returns {unknown[]}
 */
function parseSequence(state, indent) {
  const output = [];
  while (state.index < state.lines.length) {
    const row = state.lines[state.index];
    if (row.indent < indent) break;
    if (row.indent > indent) throw yamlError(row.line, 'unexpected indentation in sequence');
    if (!isSequenceItem(row.content)) {
      if (row.content.startsWith('-')) throw yamlError(row.line, 'sequence items require a space after the dash');
      throw yamlError(row.line, 'mapping entry cannot appear directly in a sequence');
    }

    const item = row.content === '-' ? '' : row.content.slice(2).trim();
    if (item.length === 0) throw yamlError(row.line, 'empty sequence items are not supported');
    state.index += 1;

    const startsQuoted = item.startsWith("'") || item.startsWith('"');
    const mappingMatch = startsQuoted ? null : item.match(/^([A-Za-z0-9_-]+):(?:\s+(.*))?$/);
    if (!mappingMatch) {
      output.push(parseScalar(item, row.line));
      const next = state.lines[state.index];
      if (next && next.indent > indent) throw yamlError(next.line, 'unexpected indentation after a scalar sequence item');
      continue;
    }

    /** @type {Record<string, unknown>} */
    const object = {};
    const firstKey = mappingMatch[1];
    const firstValue = mappingMatch[2];
    object[firstKey] = firstValue === undefined ? null : parseScalar(firstValue, row.line);

    while (state.index < state.lines.length) {
      const nested = state.lines[state.index];
      if (nested.indent <= indent) break;
      if (nested.indent !== indent + 2) throw yamlError(nested.line, 'sequence mapping keys must align two spaces after the dash');
      if (isSequenceItem(nested.content)) throw yamlError(nested.line, 'nested sequence items are not supported in sequence mappings');
      const { key, value } = splitMappingEntry(nested.content, nested.line);
      if (Object.prototype.hasOwnProperty.call(object, key)) throw yamlError(nested.line, `duplicate mapping key "${key}"`);
      state.index += 1;
      if (value !== undefined) {
        object[key] = parseScalar(value, nested.line);
        const next = state.lines[state.index];
        if (next && next.indent > indent + 2) throw yamlError(next.line, 'unexpected indentation after a scalar value');
      } else {
        const next = state.lines[state.index];
        if (next && next.indent > indent + 2) {
          if (next.indent !== indent + 4) throw yamlError(next.line, 'nested blocks must indent by exactly two spaces');
          object[key] = parseYamlNode(state, next.indent);
        } else {
          object[key] = null;
        }
      }
    }
    output.push(object);
  }
  return output;
}

/**
 * @param {{ lines: { line: number, indent: number, content: string }[], index: number }} state
 * @param {number} indent
 * @returns {unknown}
 */
function parseYamlNode(state, indent) {
  const row = state.lines[state.index];
  if (!row || row.indent !== indent) throw yamlError(row ? row.line : 1, 'malformed indentation');
  return isSequenceItem(row.content) ? parseSequence(state, indent) : parseMapping(state, indent);
}

/**
 * Parse the strict zero-dependency YAML subset used by factory-policy.yaml.
 * @param {string} text
 * @returns {Record<string, unknown>}
 */
function parsePolicyYaml(text) {
  const lines = preprocessYamlLines(text);
  if (lines.length === 0) throw yamlError(1, 'empty YAML documents are not supported');
  if (lines[0].indent !== 0) throw yamlError(lines[0].line, 'top-level mapping must start at indentation zero');
  const state = { lines, index: 0 };
  const parsed = parseYamlNode(state, 0);
  if (state.index < lines.length) throw yamlError(lines[state.index].line, 'trailing unconsumed YAML tokens');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw yamlError(1, 'top-level YAML value must be a mapping');
  return /** @type {Record<string, unknown>} */ (parsed);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
function isNonEmptyStringArray(value) {
  return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString);
}

/**
 * Validate policy shape and concrete protected-path existence without throwing.
 * @param {unknown} policy
 * @param {string} repoRoot
 * @returns {{ ok: boolean, errors: string[] }}
 */
function validatePolicy(policy, repoRoot) {
  const errors = [];
  if (!isPlainObject(policy)) {
    return { ok: false, errors: ['policy must be a plain object'] };
  }
  if (policy.version !== 1) errors.push('policy.version must be exactly 1');

  if (!isPlainObject(policy.limits)) {
    errors.push('policy.limits must be a mapping');
  } else {
    const { concurrency, repair_attempts: repairAttempts, runtime_minutes: runtimeMinutes } = policy.limits;
    if (!Number.isInteger(concurrency) || /** @type {number} */ (concurrency) <= 0) errors.push('limits.concurrency must be a positive integer');
    if (!Number.isInteger(runtimeMinutes) || /** @type {number} */ (runtimeMinutes) <= 0) errors.push('limits.runtime_minutes must be a positive integer');
    if (!Number.isInteger(repairAttempts) || /** @type {number} */ (repairAttempts) < 0) errors.push('limits.repair_attempts must be a non-negative integer');
  }

  if (!isPlainObject(policy.branches)) {
    errors.push('policy.branches must be a mapping');
  } else {
    const { prefix, base } = policy.branches;
    if (!isNonEmptyString(prefix) || !prefix.endsWith('/')) errors.push('branches.prefix must be a non-empty string ending with /');
    if (!isNonEmptyString(base)) errors.push('branches.base must be a non-empty string');
  }

  if (!isNonEmptyStringArray(policy.protected_paths)) {
    errors.push('protected_paths must be a non-empty array of non-empty strings');
  } else {
    for (const required of REQUIRED_PROTECTED_PATHS) {
      if (!policy.protected_paths.includes(required)) errors.push(`protected_paths is missing required entry ${required}`);
    }
    for (const protectedPath of policy.protected_paths) {
      if (protectedPath.startsWith('!') || protectedPath.includes('*') || protectedPath.includes('?')) continue;
      if (LOCAL_ONLY_PROTECTED_PATHS.has(protectedPath)) continue;
      const diskPath = path.join(repoRoot, protectedPath.replace(/^\/+/, ''));
      if (!fs.existsSync(diskPath)) errors.push(`protected path does not exist on disk: ${protectedPath}`);
    }
  }

  if (!isNonEmptyStringArray(policy.blocked_task_classes)) errors.push('blocked_task_classes must be a non-empty array of non-empty strings');
  if (!isNonEmptyStringArray(policy.owner_approval_required)) errors.push('owner_approval_required must be a non-empty array of non-empty strings');

  if (!isPlainObject(policy.verification)) {
    errors.push('verification must be a mapping');
  } else {
    const verification = policy.verification;
    if (!isNonEmptyStringArray(verification.local_required)) errors.push('verification.local_required must be a non-empty string array');
    if (!isNonEmptyStringArray(verification.local_required_smoke)) errors.push('verification.local_required_smoke must be a non-empty string array');
    if (!isNonEmptyStringArray(verification.github_required)) errors.push('verification.github_required must be a non-empty string array');
    if (!Array.isArray(verification.conditional)) {
      errors.push('verification.conditional must be an array');
    } else {
      for (const [index, gate] of verification.conditional.entries()) {
        if (!isPlainObject(gate) || !isNonEmptyString(gate.when) || !isNonEmptyString(gate.run)) {
          errors.push(`verification.conditional[${index}] must contain non-empty when and run strings`);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Read, parse, and validate factory-policy.yaml.
 * @param {string} repoRoot
 * @returns {{ ok: boolean, policy: Record<string, unknown> | null, errors: string[] }}
 */
function loadAndValidatePolicy(repoRoot) {
  try {
    const text = fs.readFileSync(path.join(repoRoot, 'factory-policy.yaml'), 'utf8');
    const policy = parsePolicyYaml(text);
    const validation = validatePolicy(policy, repoRoot);
    return { ok: validation.ok, policy, errors: validation.errors };
  } catch (error) {
    return { ok: false, policy: null, errors: [error instanceof Error ? error.message : String(error)] };
  }
}

/**
 * Normalize a repository-relative path to POSIX form.
 * @param {string} filePath
 * @returns {string}
 */
function normalizeRepoPath(filePath) {
  let normalized = String(filePath).replace(/\\/g, '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  normalized = normalized.replace(/^\/+/, '');
  return normalized;
}

/**
 * Compile a gitignore glob core into an anchored-ready regex source.
 * @param {string} core
 * @returns {string}
 */
function compileGitignoreCore(core) {
  let collapsed = core;
  while (collapsed.includes('**/**/')) collapsed = collapsed.replace('**/**/', '**/');
  let source = '';
  for (let index = 0; index < collapsed.length;) {
    if (collapsed.startsWith('/**', index) && index + 3 === collapsed.length) {
      source += '/.*';
      index += 3;
    } else if (collapsed.startsWith('**/', index)) {
      source += '(?:.+/)?';
      index += 3;
    } else if (collapsed.startsWith('**', index)) {
      source += '.*';
      index += 2;
    } else {
      const ch = collapsed[index];
      if (ch === '*') source += '[^/]*';
      else if (ch === '?') source += '[^/]';
      else source += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      index += 1;
    }
  }
  return source;
}

/**
 * Match a repo-relative file path with gitignore-style glob semantics.
 * @param {string} filePath
 * @param {string} pattern
 * @returns {boolean}
 */
function matchesGitignorePattern(filePath, pattern) {
  const normPath = normalizeRepoPath(filePath);
  let pat = String(pattern);
  if (pat.startsWith('!')) pat = pat.slice(1);
  const hasLeadingSlash = pat.startsWith('/');
  if (hasLeadingSlash) pat = pat.replace(/^\/+/, '');
  const dirOnly = pat.endsWith('/');
  const core = dirOnly ? pat.slice(0, -1) : pat;
  const anchored = hasLeadingSlash || core.includes('/');
  const source = compileGitignoreCore(core);
  const exact = new RegExp(`^${source}$`);

  if (!anchored) {
    if (dirOnly) {
      const segments = normPath.split('/').slice(0, -1);
      return segments.some((segment) => exact.test(segment));
    }
    const basename = normPath.slice(normPath.lastIndexOf('/') + 1);
    return exact.test(basename);
  }

  if (dirOnly) return new RegExp(`^${source}(?:/.*)?$`).test(normPath);
  return exact.test(normPath);
}

/**
 * Evaluate ordered protected-path patterns; the last matching pattern wins.
 * @param {string[]} changedFiles
 * @param {string[]} patterns
 * @returns {{ path: string, matchedPattern: string }[]}
 */
function evaluateProtectedPaths(changedFiles, patterns) {
  const hits = [];
  for (const file of changedFiles.map(normalizeRepoPath)) {
    /** @type {string | null} */
    let matchedPattern = null;
    for (const pattern of patterns) {
      if (!matchesGitignorePattern(file, pattern)) continue;
      matchedPattern = pattern.startsWith('!') ? null : pattern;
    }
    if (matchedPattern !== null) hits.push({ path: file, matchedPattern });
  }
  return hits;
}

/**
 * Find conditional verification gates triggered by changed files.
 * @param {string[]} changedFiles
 * @param {{ when: string, run: string }[]} conditional
 * @returns {{ when: string, run: string, matchedFiles: string[] }[]}
 */
function matchConditionalGates(changedFiles, conditional) {
  const normalized = changedFiles.map(normalizeRepoPath);
  const triggered = [];
  for (const gate of conditional) {
    if (!gate || typeof gate.when !== 'string' || typeof gate.run !== 'string') continue;
    if (gate.when.startsWith('!')) continue;
    const matchedFiles = normalized.filter((file) => matchesGitignorePattern(file, gate.when));
    if (matchedFiles.length > 0) triggered.push({ when: gate.when, run: gate.run, matchedFiles });
  }
  return triggered;
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function asPolicyObject(value) {
  return isPlainObject(value) ? value : {};
}

/**
 * Evaluate a pull request against branch, protected-path, approval, and conditional-gate policy.
 * @param {{ policy: unknown, repoRoot: string, branch?: string, labels?: string[], changedFiles?: string[], allowProtected?: boolean }} options
 * @returns {{ ok: boolean, policyValid: boolean, isFactoryPr: boolean, branch: string, branchValid: boolean, protectedApproved: boolean, protectedHits: { path: string, matchedPattern: string }[], conditionalGates: { when: string, run: string, matchedFiles: string[] }[], violations: string[] }}
 */
function evaluatePrPolicy(options) {
  const policy = asPolicyObject(options.policy);
  const branch = typeof options.branch === 'string' ? options.branch : '';
  const labels = Array.isArray(options.labels) ? options.labels : [];
  const changedFiles = Array.isArray(options.changedFiles) ? options.changedFiles.map(normalizeRepoPath) : [];
  const validation = validatePolicy(policy, options.repoRoot);
  const baseResult = {
    ok: false,
    policyValid: validation.ok,
    isFactoryPr: false,
    branch,
    branchValid: true,
    protectedApproved: Boolean(options.allowProtected) || labels.includes('factory:protected-approved'),
    protectedHits: /** @type {{ path: string, matchedPattern: string }[]} */ ([]),
    conditionalGates: /** @type {{ when: string, run: string, matchedFiles: string[] }[]} */ ([]),
    violations: /** @type {string[]} */ ([]),
  };

  if (!validation.ok) {
    baseResult.violations = validation.errors.map((error) => `invalid factory policy: ${error}`);
    return baseResult;
  }

  const branches = /** @type {{ prefix: string }} */ (policy.branches);
  const verification = /** @type {{ conditional: { when: string, run: string }[] }} */ (policy.verification);
  const protectedPaths = /** @type {string[]} */ (policy.protected_paths);
  const isFactoryBranch = branch.startsWith(branches.prefix);
  const hasFactoryLabel = labels.some((label) => label.startsWith('factory:'));
  const isFactoryPr = isFactoryBranch || hasFactoryLabel;
  const branchValid = !hasFactoryLabel || isFactoryBranch;
  const conditionalGates = matchConditionalGates(changedFiles, verification.conditional);

  baseResult.isFactoryPr = isFactoryPr;
  baseResult.branchValid = branchValid;
  baseResult.conditionalGates = conditionalGates;

  const violations = [];
  if (!isFactoryPr) {
    baseResult.ok = true;
    baseResult.violations = violations;
    return baseResult;
  }

  if (!branchValid) {
    violations.push(`PRs with factory:* labels must use branch prefix ${branches.prefix} (got ${branch || '<empty>'})`);
  }

  const protectedHits = evaluateProtectedPaths(changedFiles, protectedPaths);
  baseResult.protectedHits = protectedHits;
  if (protectedHits.length > 0 && !baseResult.protectedApproved) {
    const details = protectedHits.map((hit) => `  - ${hit.path} (matched: ${hit.matchedPattern})`).join('\n');
    violations.push(
      `protected factory policy paths require owner approval:\n${details}\n` +
      'Apply the factory:protected-approved PR label or pass --allow-protected for owner-approved changes.'
    );
  }

  baseResult.ok = violations.length === 0;
  baseResult.violations = violations;
  return baseResult;
}

/**
 * List files changed in a git three-dot diff.
 * @param {string} repoRoot
 * @param {string} baseRef
 * @param {string} headRef
 * @returns {string[]}
 */
function getChangedFilesFromGit(repoRoot, baseRef, headRef) {
  const output = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', '--name-only', `${baseRef}...${headRef}`], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

const VALUE_FLAGS = new Set(['--branch', '--labels', '--labels-json', '--changed-files', '--base', '--head', '--repo-root']);
const BOOLEAN_FLAGS = new Set(['--pr-check', '--preflight', '--allow-protected', '--json']);

/**
 * Parse CLI flags, supporting both --flag value and --flag=value forms.
 * @param {string[]} argv
 * @returns {{ prCheck: boolean, preflight: boolean, allowProtected: boolean, json: boolean, branch?: string, labels?: string, labelsJson?: string, changedFiles?: string, base?: string, head?: string, repoRoot?: string }}
 */
function parseCliArgs(argv) {
  /** @type {{ prCheck: boolean, preflight: boolean, allowProtected: boolean, json: boolean, branch?: string, labels?: string, labelsJson?: string, changedFiles?: string, base?: string, head?: string, repoRoot?: string }} */
  const parsed = { prCheck: false, preflight: false, allowProtected: false, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) throw new Error(`unexpected positional argument: ${token}`);
    const equals = token.indexOf('=');
    const flag = equals === -1 ? token : token.slice(0, equals);
    const inlineValue = equals === -1 ? undefined : token.slice(equals + 1);

    if (BOOLEAN_FLAGS.has(flag)) {
      if (inlineValue !== undefined) throw new Error(`${flag} does not accept a value`);
      if (flag === '--pr-check') parsed.prCheck = true;
      if (flag === '--preflight') parsed.preflight = true;
      if (flag === '--allow-protected') parsed.allowProtected = true;
      if (flag === '--json') parsed.json = true;
      continue;
    }

    if (!VALUE_FLAGS.has(flag)) throw new Error(`unknown flag: ${flag}`);
    let value = inlineValue;
    if (value === undefined) {
      index += 1;
      value = argv[index];
    }
    const emptyAllowed = flag === '--labels' || flag === '--changed-files';
    if (value === undefined || value.startsWith('--') || (value.length === 0 && !emptyAllowed)) {
      throw new Error(`missing required value for ${flag}`);
    }
    if (flag === '--branch') parsed.branch = value;
    if (flag === '--labels') parsed.labels = value;
    if (flag === '--labels-json') parsed.labelsJson = value;
    if (flag === '--changed-files') parsed.changedFiles = value;
    if (flag === '--base') parsed.base = value;
    if (flag === '--head') parsed.head = value;
    if (flag === '--repo-root') parsed.repoRoot = value;
  }
  return parsed;
}

/**
 * @param {string} value
 * @returns {string[]}
 */
function parseCommaList(value) {
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

/**
 * @param {string} value
 * @returns {string[]}
 */
function parseLabelsJson(value) {
  const parsed = JSON.parse(value);
  if (!Array.isArray(parsed) || !parsed.every((label) => typeof label === 'string')) {
    throw new Error('labels JSON must be an array of strings');
  }
  return parsed;
}

/**
 * @param {string[]} violations
 * @returns {{ ok: boolean, policyValid: boolean, isFactoryPr: boolean, branch: string, branchValid: boolean, protectedApproved: boolean, protectedHits: { path: string, matchedPattern: string }[], conditionalGates: { when: string, run: string, matchedFiles: string[] }[], violations: string[] }}
 */
function failedPrResult(violations) {
  return {
    ok: false,
    policyValid: false,
    isFactoryPr: false,
    branch: '',
    branchValid: false,
    protectedApproved: false,
    protectedHits: [],
    conditionalGates: [],
    violations,
  };
}

/**
 * @param {unknown} result
 * @param {boolean} json
 */
function emitResult(result, json) {
  if (json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const record = /** @type {{ ok: boolean, violations?: string[], errors?: string[], conditionalGates?: { run: string }[] }} */ (result);
  if (record.ok) {
    process.stdout.write('factory-policy: ok\n');
  } else {
    const problems = record.violations || record.errors || [];
    process.stderr.write(`factory-policy: failed\n${problems.join('\n')}\n`);
  }
  for (const gate of record.conditionalGates || []) {
    process.stdout.write(`conditional gate required: ${gate.run}\n`);
  }
}

/**
 * @param {string[]} argv
 * @returns {number}
 */
function runCli(argv) {
  const wantsJson = argv.includes('--json');
  /** @type {ReturnType<typeof parseCliArgs>} */
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const result = failedPrResult([message]);
    emitResult(result, wantsJson);
    return 1;
  }

  const repoRoot = path.resolve(args.repoRoot || path.join(__dirname, '..'));
  const isPrCheck = args.prCheck || args.preflight;
  if (!isPrCheck) {
    const loaded = loadAndValidatePolicy(repoRoot);
    const result = {
      ok: loaded.ok,
      policyValid: loaded.ok,
      errors: loaded.errors,
    };
    emitResult(result, args.json);
    return loaded.ok ? 0 : 1;
  }

  try {
    let labels = [];
    if (args.labelsJson !== undefined) labels = parseLabelsJson(args.labelsJson);
    else if (args.labels !== undefined) labels = parseCommaList(args.labels);
    else if (process.env.PR_LABELS_JSON) labels = parseLabelsJson(process.env.PR_LABELS_JSON);

    const branch = args.branch !== undefined ? args.branch : (process.env.GITHUB_HEAD_REF || '');
    const base = args.base !== undefined ? args.base : (process.env.GITHUB_BASE_SHA || '');
    const head = args.head !== undefined ? args.head : (process.env.GITHUB_HEAD_SHA || '');
    /** @type {string[]} */
    let changedFiles = [];
    if (args.changedFiles !== undefined) {
      changedFiles = parseCommaList(args.changedFiles);
    } else if (base && head) {
      changedFiles = getChangedFilesFromGit(repoRoot, base, head);
    }

    const loaded = loadAndValidatePolicy(repoRoot);
    if (!loaded.ok || !loaded.policy) {
      const result = failedPrResult(loaded.errors.map((error) => `invalid factory policy: ${error}`));
      result.branch = branch;
      emitResult(result, args.json);
      return 1;
    }

    const result = evaluatePrPolicy({
      policy: loaded.policy,
      repoRoot,
      branch,
      labels,
      changedFiles,
      allowProtected: args.allowProtected,
    });
    emitResult(result, args.json);
    return result.ok ? 0 : 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const result = failedPrResult([message]);
    emitResult(result, args.json);
    return 1;
  }
}

if (require.main === module) {
  process.exit(runCli(process.argv.slice(2)));
}

module.exports = {
  parsePolicyYaml,
  validatePolicy,
  loadAndValidatePolicy,
  normalizeRepoPath,
  matchesGitignorePattern,
  evaluateProtectedPaths,
  matchConditionalGates,
  evaluatePrPolicy,
  getChangedFilesFromGit,
  parseCliArgs,
};
