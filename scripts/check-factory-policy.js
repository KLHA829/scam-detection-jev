#!/usr/bin/env node
// @ts-check
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const LOCAL_ONLY_PROTECTED_PATHS = new Set(['.env']);
const CORE_REQUIRED_PROTECTED_PATHS = [
  'factory-policy.yaml',
  '.github/workflows/**',
  'AGENTS.md',
  'PRODUCT.md',
  'ARCHITECTURE.md',
  'scripts/ci-static-gates.js',
];
const SELF_REQUIRED_PROTECTED_PATHS = [
  'scripts/check-factory-policy.js',
  'scripts/check-factory-policy.test.js',
];
const REQUIRED_PROTECTED_PATHS = [
  ...CORE_REQUIRED_PROTECTED_PATHS,
  ...SELF_REQUIRED_PROTECTED_PATHS,
];
const CORE_REQUIRED_REPRESENTATIVES = [
  'factory-policy.yaml',
  '.github/workflows/test.yml',
  '.github/workflows/factory-policy.yml',
  'AGENTS.md',
  'PRODUCT.md',
  'ARCHITECTURE.md',
  'scripts/ci-static-gates.js',
];
const SELF_REQUIRED_REPRESENTATIVES = [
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
  if (/:(?:\s|$)/.test(value)) {
    throw yamlError(line, 'unquoted scalar cannot contain ": " or trailing ":" (quote the value)');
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
  if (match[1] === '__proto__') throw yamlError(line, 'reserved mapping key "__proto__" is not allowed');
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
    if (firstKey === '__proto__') throw yamlError(row.line, 'reserved mapping key "__proto__" is not allowed');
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
 * @param {{ existingFiles?: Set<string> | null, checkDisk?: boolean, requireSelfEntries?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
function validatePolicy(policy, repoRoot, options = {}) {
  const errors = [];
  const existingFiles = options.existingFiles === undefined ? null : options.existingFiles;
  const checkDisk = options.checkDisk !== false;
  const requireSelfEntries = options.requireSelfEntries !== false;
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
    const requiredEntries = requireSelfEntries ? REQUIRED_PROTECTED_PATHS : CORE_REQUIRED_PROTECTED_PATHS;
    for (const required of requiredEntries) {
      if (!policy.protected_paths.includes(required)) errors.push(`protected_paths is missing required entry ${required}`);
    }

    const requiredRepresentatives = requireSelfEntries
      ? [...CORE_REQUIRED_REPRESENTATIVES, ...SELF_REQUIRED_REPRESENTATIVES]
      : CORE_REQUIRED_REPRESENTATIVES;
    const effectivelyProtected = new Set(
      evaluateProtectedPaths(requiredRepresentatives, policy.protected_paths).map((hit) => hit.path)
    );
    for (const representative of requiredRepresentatives) {
      if (!effectivelyProtected.has(representative)) {
        errors.push(`protected_paths does not effectively protect required path ${representative}`);
      }
    }

    for (const protectedPath of policy.protected_paths) {
      if (protectedPath.startsWith('!') || protectedPath.includes('*') || protectedPath.includes('?')) continue;
      const segments = String(protectedPath).replace(/\\/g, '/').split('/');
      if (segments.includes('..')) {
        errors.push(`protected path must not contain path traversal: ${protectedPath}`);
        continue;
      }
      if (LOCAL_ONLY_PROTECTED_PATHS.has(protectedPath)) continue;
      const normalizedConcrete = normalizeRepoPath(protectedPath).replace(/\/+$/, '');
      if (existingFiles instanceof Set) {
        const existsInTree = existingFiles.has(normalizedConcrete)
          || Array.from(existingFiles).some((file) => file.startsWith(`${normalizedConcrete}/`));
        if (!existsInTree) errors.push(`protected path does not exist in git tree: ${protectedPath}`);
      } else if (checkDisk) {
        const resolvedRoot = path.resolve(repoRoot);
        const diskPath = path.resolve(resolvedRoot, normalizedConcrete);
        const relative = path.relative(resolvedRoot, diskPath);
        if (relative.startsWith('..') || path.isAbsolute(relative)) {
          errors.push(`protected path must not contain path traversal: ${protectedPath}`);
          continue;
        }
        if (!fs.existsSync(diskPath)) errors.push(`protected path does not exist on disk: ${protectedPath}`);
      }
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
 * @param {{ rawPosix?: boolean }} [options]
 * @returns {string}
 */
function normalizeRepoPath(filePath, options = {}) {
  let normalized = String(filePath);
  if (!options.rawPosix) normalized = normalized.replace(/\\/g, '/');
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
    const atSegmentStart = index === 0 || collapsed[index - 1] === '/';
    if (collapsed.startsWith('/**', index) && index + 3 === collapsed.length) {
      source += '/[\\s\\S]*';
      index += 3;
    } else if (atSegmentStart && collapsed.startsWith('**/', index)) {
      source += '(?:[\\s\\S]+/)?';
      index += 3;
    } else if (atSegmentStart && collapsed.startsWith('**', index) && index + 2 === collapsed.length) {
      source += '[\\s\\S]*';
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
 * Return leading ancestor directory prefixes of a normalized repo path, top-down.
 * @param {string} normPath
 * @returns {string[]}
 */
function getAncestorDirPrefixes(normPath) {
  const parts = normPath.split('/');
  const prefixes = [];
  let current = '';
  for (let index = 0; index < parts.length - 1; index += 1) {
    current = index === 0 ? parts[index] : `${current}/${parts[index]}`;
    prefixes.push(current);
  }
  return prefixes;
}

/**
 * Match a single normalized path (directory prefix or file) against a gitignore pattern.
 * @param {string} normPath
 * @param {string} pattern
 * @param {boolean} isDir
 * @returns {boolean}
 */
function matchesGitignoreSinglePath(normPath, pattern, isDir) {
  let pat = String(pattern);
  if (pat.startsWith('!')) pat = pat.slice(1);
  const hasLeadingSlash = pat.startsWith('/');
  if (hasLeadingSlash) pat = pat.replace(/^\/+/, '');
  const dirOnly = pat.endsWith('/');
  if (dirOnly && !isDir) return false;
  const core = dirOnly ? pat.slice(0, -1) : pat;
  const anchored = hasLeadingSlash || core.includes('/');
  const source = compileGitignoreCore(core);
  const exact = new RegExp(`^${source}$`);

  if (!anchored) {
    const basename = normPath.slice(normPath.lastIndexOf('/') + 1);
    return exact.test(basename);
  }

  return exact.test(normPath);
}

/**
 * Match a repo-relative file path with gitignore-style glob semantics.
 * @param {string} filePath
 * @param {string} pattern
 * @param {{ rawPosixPaths?: boolean }} [options]
 * @returns {boolean}
 */
function matchesGitignorePattern(filePath, pattern, options = {}) {
  const normPath = normalizeRepoPath(filePath, { rawPosix: Boolean(options.rawPosixPaths) });
  for (const dirPrefix of getAncestorDirPrefixes(normPath)) {
    if (matchesGitignoreSinglePath(dirPrefix, pattern, true)) return true;
  }
  return matchesGitignoreSinglePath(normPath, pattern, false);
}

/**
 * Evaluate ordered protected-path patterns; the last matching pattern wins.
 * @param {string[]} changedFiles
 * @param {string[]} patterns
 * @param {{ rawPosixPaths?: boolean }} [options]
 * @returns {{ path: string, matchedPattern: string }[]}
 */
function evaluateProtectedPaths(changedFiles, patterns, options = {}) {
  const rawPosix = Boolean(options.rawPosixPaths);
  const hits = [];
  for (const rawFile of changedFiles) {
    const file = normalizeRepoPath(rawFile, { rawPosix });
    /** @type {string | null} */
    let matchedPattern = null;
    for (const dirPrefix of getAncestorDirPrefixes(file)) {
      /** @type {string | null} */
      let dirMatch = null;
      for (const pattern of patterns) {
        if (!matchesGitignoreSinglePath(dirPrefix, pattern, true)) continue;
        dirMatch = pattern.startsWith('!') ? null : pattern;
      }
      if (dirMatch !== null) {
        matchedPattern = dirMatch;
        break;
      }
    }
    if (matchedPattern === null) {
      for (const pattern of patterns) {
        if (!matchesGitignoreSinglePath(file, pattern, false)) continue;
        matchedPattern = pattern.startsWith('!') ? null : pattern;
      }
    }
    if (matchedPattern !== null) hits.push({ path: file, matchedPattern });
  }
  return hits;
}

/**
 * Find conditional verification gates triggered by changed files.
 * @param {string[]} changedFiles
 * @param {{ when: string, run: string }[]} conditional
 * @param {{ rawPosixPaths?: boolean }} [options]
 * @returns {{ when: string, run: string, matchedFiles: string[] }[]}
 */
function matchConditionalGates(changedFiles, conditional, options = {}) {
  const rawPosixPaths = Boolean(options.rawPosixPaths);
  const normalized = changedFiles.map((file) => normalizeRepoPath(file, { rawPosix: rawPosixPaths }));
  const triggered = [];
  for (const gate of conditional) {
    if (!gate || typeof gate.when !== 'string' || typeof gate.run !== 'string') continue;
    if (gate.when.startsWith('!')) continue;
    const matchedFiles = normalized.filter((file) => matchesGitignorePattern(file, gate.when, { rawPosixPaths }));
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
 * Reject git refs that are empty, option-like, or whitespace/NUL contaminated.
 * @param {unknown} ref
 * @param {string} label
 * @returns {string}
 */
function assertSafeGitRef(ref, label) {
  if (typeof ref !== 'string' || ref.length === 0) throw new Error(`${label} git ref must be a non-empty string`);
  if (ref.startsWith('-')) throw new Error(`${label} git ref must not start with '-': ${ref}`);
  for (const ch of ref) {
    if (ch.charCodeAt(0) === 0 || /\s/.test(ch)) throw new Error(`${label} git ref must not contain whitespace or NUL`);
  }
  return ref;
}

/**
 * @param {string} repoRoot
 * @param {string} ref
 * @param {string} filePath
 * @returns {boolean}
 */
function gitRefHasFile(repoRoot, ref, filePath) {
  const safeRef = assertSafeGitRef(ref, 'policy');
  try {
    execFileSync('git', ['cat-file', '-e', `${safeRef}:${filePath}`], { cwd: repoRoot, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} repoRoot
 * @param {string} ref
 * @returns {Set<string>}
 */
function listFilesFromGitRef(repoRoot, ref) {
  const safeRef = assertSafeGitRef(ref, 'tree');
  const output = execFileSync('git', ['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', '-z', safeRef], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return new Set(
    output
      .split('\0')
      .filter((entry) => entry.length > 0)
      .map((entry) => normalizeRepoPath(entry, { rawPosix: true }))
  );
}

/**
 * Load and validate factory-policy.yaml from a git object without checking out the ref.
 * @param {string} repoRoot
 * @param {string} ref
 * @param {{ checkDisk?: boolean, requireSelfEntries?: boolean, checkTreeFiles?: boolean }} [options]
 * @returns {{ ok: boolean, policy: Record<string, unknown> | null, errors: string[], existingFiles: Set<string> | null }}
 */
function loadAndValidatePolicyFromGitRef(repoRoot, ref, options = {}) {
  try {
    const safeRef = assertSafeGitRef(ref, 'policy');
    const text = execFileSync('git', ['show', `${safeRef}:factory-policy.yaml`], { cwd: repoRoot, encoding: 'utf8' });
    const policy = parsePolicyYaml(text);
    const shouldCheckTree = options.checkTreeFiles !== undefined ? Boolean(options.checkTreeFiles) : options.checkDisk !== false;
    const existingFiles = shouldCheckTree ? listFilesFromGitRef(repoRoot, safeRef) : null;
    const validation = validatePolicy(policy, repoRoot, {
      existingFiles,
      checkDisk: false,
      requireSelfEntries: options.requireSelfEntries,
    });
    return { ok: validation.ok, policy, errors: validation.errors, existingFiles };
  } catch (error) {
    return { ok: false, policy: null, errors: [error instanceof Error ? error.message : String(error)], existingFiles: null };
  }
}

/**
 * Parse label events either as a flat array or gh api --paginate --slurp page arrays.
 * @param {string} text
 * @returns {unknown[]}
 */
function parseLabelEventsJson(text) {
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error('label events JSON must be an array');
  /** @type {unknown[]} */
  const events = [];
  for (const item of parsed) {
    if (Array.isArray(item)) {
      for (const nested of item) {
        if (!isPlainObject(nested)) throw new Error('label events JSON pages must contain only objects');
        events.push(nested);
      }
    } else {
      if (!isPlainObject(item)) throw new Error('label events JSON must contain only objects');
      events.push(item);
    }
  }
  return events;
}

/**
 * Parse GitHub check-runs JSON from a single response object, --paginate --slurp pages, or a flat array.
 * @param {string} text
 * @returns {Record<string, unknown>[]}
 */
function parseCheckRunsJson(text) {
  const parsed = JSON.parse(text);
  /** @type {Record<string, unknown>[]} */
  const runs = [];
  if (isPlainObject(parsed)) {
    if (!Array.isArray(parsed.check_runs)) throw new Error('check-runs JSON object must contain a check_runs array');
    for (const entry of parsed.check_runs) {
      if (!isPlainObject(entry)) throw new Error('check-runs JSON must contain only objects');
      runs.push(entry);
    }
    return runs;
  }
  if (!Array.isArray(parsed)) throw new Error('check-runs JSON must be an object or array');
  for (const item of parsed) {
    if (!isPlainObject(item)) throw new Error('check-runs JSON must contain only objects');
    if (Object.prototype.hasOwnProperty.call(item, 'check_runs')) {
      if (!Array.isArray(item.check_runs)) throw new Error('check-runs JSON page check_runs must be an array');
      for (const entry of item.check_runs) {
        if (!isPlainObject(entry)) throw new Error('check-runs JSON pages must contain only objects');
        runs.push(entry);
      }
    } else {
      runs.push(item);
    }
  }
  return runs;
}

/**
 * @param {Record<string, unknown>} run
 * @returns {number}
 */
function checkRunTimestamp(run) {
  if (typeof run.completed_at !== 'string') return 0;
  const ts = Date.parse(run.completed_at);
  return Number.isFinite(ts) ? ts : 0;
}

/**
 * @param {Record<string, unknown>} run
 * @returns {number}
 */
function checkRunId(run) {
  return typeof run.id === 'number' && Number.isFinite(run.id) ? run.id : 0;
}

/**
 * Find the most recent completed GitHub Actions factory-policy check-run for a head commit.
 * @param {unknown[]} checkRuns
 * @param {string} headSha
 * @returns {Record<string, unknown> | null}
 */
function findLatestCompletedPolicyCheckRun(checkRuns, headSha) {
  /** @type {Record<string, unknown> | null} */
  let latest = null;
  for (const run of checkRuns) {
    if (!isPlainObject(run)) continue;
    if (run.name !== 'factory-policy') continue;
    if (run.status !== 'completed') continue;
    const app = run.app;
    if (app && (!isPlainObject(app) || app.slug !== 'github-actions')) continue;
    if (headSha && run.head_sha !== headSha) continue;
    if (!latest) {
      latest = run;
      continue;
    }
    const runTs = checkRunTimestamp(run);
    const latestTs = checkRunTimestamp(latest);
    if (runTs > latestTs || (runTs === latestTs && checkRunId(run) > checkRunId(latest))) {
      latest = run;
    }
  }
  return latest;
}

/**
 * Verify the current protected-approval label using the latest active labeled event and head-commit context.
 * @param {unknown} labels
 * @param {unknown} events
 * @param {unknown} repoOwner
 * @param {{ eventAction?: string, eventLabel?: string, eventSender?: string, headSha?: string, liveHeadSha?: string, checkRuns?: unknown[] | null }} [context]
 * @returns {{ approved: boolean, actor: string | null, reason: string | null }}
 */
function verifyProtectedApprovalFromEvents(labels, events, repoOwner, context = {}) {
  if (!Array.isArray(labels) || !labels.includes('factory:protected-approved')) {
    return { approved: false, actor: null, reason: null };
  }
  const ctx = isPlainObject(context) ? context : {};
  const headSha = typeof ctx.headSha === 'string' ? ctx.headSha.trim() : '';
  const liveHeadSha = typeof ctx.liveHeadSha === 'string' ? ctx.liveHeadSha.trim() : '';
  if (liveHeadSha && headSha && liveHeadSha !== headSha) {
    return {
      approved: false,
      actor: null,
      reason: `PR head moved from ${headSha} to ${liveHeadSha}; approval cannot apply to a stale commit`,
    };
  }

  const owner = typeof repoOwner === 'string' ? repoOwner.trim() : '';
  /** @type {string | null} */
  let activeActor = null;
  if (owner) {
    if (!Array.isArray(events)) {
      return {
        approved: false,
        actor: null,
        reason: 'label events are required to verify repository owner approval for factory:protected-approved',
      };
    }

    for (const entry of events) {
      if (!isPlainObject(entry)) continue;
      const label = isPlainObject(entry.label) ? entry.label : {};
      if (label.name !== 'factory:protected-approved') continue;
      if (entry.event === 'labeled') {
        const actor = isPlainObject(entry.actor) ? entry.actor : {};
        activeActor = typeof actor.login === 'string' && actor.login.trim() ? actor.login.trim() : null;
      } else if (entry.event === 'unlabeled') {
        activeActor = null;
      }
    }

    if (!activeActor) {
      return {
        approved: false,
        actor: null,
        reason: `factory:protected-approved requires an active labeled event by repository owner ${owner}, but none was found`,
      };
    }
    if (activeActor.toLowerCase() !== owner.toLowerCase()) {
      return {
        approved: false,
        actor: activeActor,
        reason: `factory:protected-approved was applied by ${activeActor}, but repository owner ${owner} approval is required`,
      };
    }
  }

  const eventAction = typeof ctx.eventAction === 'string' ? ctx.eventAction.trim() : '';
  const eventLabel = typeof ctx.eventLabel === 'string' ? ctx.eventLabel.trim() : '';
  const eventSender = typeof ctx.eventSender === 'string' ? ctx.eventSender.trim() : '';

  if (eventAction) {
    if (eventAction === 'opened' || eventAction === 'synchronize' || eventAction === 'reopened') {
      return {
        approved: false,
        actor: activeActor,
        reason: `factory:protected-approved is not bound to this ${eventAction} head commit${headSha ? ` (${headSha})` : ''}; remove and re-apply factory:protected-approved as repository owner after reviewing this commit`,
      };
    }

    if (eventAction === 'labeled' && eventLabel === 'factory:protected-approved') {
      if (owner && (!eventSender || eventSender.toLowerCase() !== owner.toLowerCase())) {
        return {
          approved: false,
          actor: eventSender || activeActor,
          reason: `factory:protected-approved labeled event sender ${eventSender || '<missing>'} does not match repository owner ${owner}`,
        };
      }
      return { approved: true, actor: activeActor || eventSender || null, reason: null };
    }

    if (eventAction === 'labeled' || eventAction === 'unlabeled') {
      const checkRuns = Array.isArray(ctx.checkRuns) ? ctx.checkRuns : null;
      const latestRun = checkRuns ? findLatestCompletedPolicyCheckRun(checkRuns, headSha) : null;
      if (latestRun && latestRun.conclusion === 'success') {
        return { approved: true, actor: activeActor, reason: null };
      }
      return {
        approved: false,
        actor: activeActor,
        reason: `no prior passing factory-policy approval check exists for commit ${headSha || '<unknown>'}; remove and re-apply factory:protected-approved as repository owner`,
      };
    }

    return {
      approved: false,
      actor: activeActor,
      reason: `unsupported pull_request_target action "${eventAction}" for factory:protected-approved verification`,
    };
  }

  return { approved: true, actor: activeActor, reason: null };
}

/**
 * Evaluate a pull request against branch, protected-path, approval, and conditional-gate policy.
 * @param {{ policy: unknown, repoRoot: string, branch?: string, labels?: string[], changedFiles?: string[], rawPosixPaths?: boolean, allowProtected?: boolean, basePolicy?: unknown, policyValidationOptions?: { existingFiles?: Set<string> | null, checkDisk?: boolean, requireSelfEntries?: boolean }, basePolicyValidationOptions?: { existingFiles?: Set<string> | null, checkDisk?: boolean, requireSelfEntries?: boolean }, labelEvents?: unknown[] | null, repoOwner?: string, headSha?: string, liveHeadSha?: string, eventAction?: string, eventLabel?: string, eventSender?: string, checkRuns?: unknown[] | null }} options
 * @returns {{ ok: boolean, policyValid: boolean, isFactoryPr: boolean, branch: string, branchValid: boolean, protectedApproved: boolean, protectedHits: { path: string, matchedPattern: string }[], conditionalGates: { when: string, run: string, matchedFiles: string[] }[], violations: string[] }}
 */
function evaluatePrPolicy(options) {
  const policy = asPolicyObject(options.policy);
  const hasBasePolicy = options.basePolicy !== undefined && options.basePolicy !== null;
  const basePolicy = hasBasePolicy ? asPolicyObject(options.basePolicy) : null;
  const branch = typeof options.branch === 'string' ? options.branch : '';
  const labels = Array.isArray(options.labels) ? options.labels : [];
  const rawPosixPaths = Boolean(options.rawPosixPaths);
  const pathOptions = { rawPosixPaths };
  const changedFiles = Array.isArray(options.changedFiles)
    ? options.changedFiles.map((file) => normalizeRepoPath(file, { rawPosix: rawPosixPaths }))
    : [];
  const validation = validatePolicy(policy, options.repoRoot, options.policyValidationOptions);
  const baseValidation = basePolicy
    ? validatePolicy(basePolicy, options.repoRoot, options.basePolicyValidationOptions || { checkDisk: false, requireSelfEntries: false })
    : null;
  const labelApproval = verifyProtectedApprovalFromEvents(labels, options.labelEvents, options.repoOwner, {
    eventAction: options.eventAction,
    eventLabel: options.eventLabel,
    eventSender: options.eventSender,
    headSha: options.headSha,
    liveHeadSha: options.liveHeadSha,
    checkRuns: options.checkRuns,
  });
  const baseResult = {
    ok: false,
    policyValid: validation.ok && (baseValidation === null || baseValidation.ok),
    isFactoryPr: false,
    branch,
    branchValid: true,
    protectedApproved: Boolean(options.allowProtected) || labelApproval.approved,
    protectedHits: /** @type {{ path: string, matchedPattern: string }[]} */ ([]),
    conditionalGates: /** @type {{ when: string, run: string, matchedFiles: string[] }[]} */ ([]),
    violations: /** @type {string[]} */ ([]),
  };

  if (!validation.ok || (baseValidation && !baseValidation.ok)) {
    const violations = [];
    if (baseValidation && !baseValidation.ok) {
      violations.push(...baseValidation.errors.map((error) => `invalid base factory policy: ${error}`));
    }
    if (!validation.ok) {
      violations.push(...validation.errors.map((error) => `invalid factory policy: ${error}`));
    }
    baseResult.policyValid = false;
    baseResult.violations = violations;
    return baseResult;
  }

  const effectivePolicy = basePolicy || policy;
  const branches = /** @type {{ prefix: string }} */ (effectivePolicy.branches);
  const verification = /** @type {{ conditional: { when: string, run: string }[] }} */ (policy.verification);
  const headProtectedPaths = /** @type {string[]} */ (policy.protected_paths);
  const baseProtectedPaths = basePolicy ? /** @type {string[]} */ (basePolicy.protected_paths) : [];
  const isFactoryBranch = branch.startsWith(branches.prefix);
  const hasFactoryLabel = labels.some((label) => label.startsWith('factory:'));
  const isFactoryPr = isFactoryBranch || hasFactoryLabel;
  const branchValid = !hasFactoryLabel || isFactoryBranch;
  const conditionalGates = matchConditionalGates(changedFiles, verification.conditional, pathOptions);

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

  const baseHitMap = new Map(evaluateProtectedPaths(changedFiles, baseProtectedPaths, pathOptions).map((hit) => [hit.path, hit]));
  const headHitMap = new Map(evaluateProtectedPaths(changedFiles, headProtectedPaths, pathOptions).map((hit) => [hit.path, hit]));
  /** @type {{ path: string, matchedPattern: string }[]} */
  const protectedHits = [];
  const seen = new Set();
  for (const file of changedFiles) {
    if (seen.has(file)) continue;
    seen.add(file);
    const baseHit = baseHitMap.get(file);
    const headHit = headHitMap.get(file);
    if (baseHit || headHit) protectedHits.push({ path: file, matchedPattern: (baseHit || headHit).matchedPattern });
  }
  baseResult.protectedHits = protectedHits;
  if (protectedHits.length > 0 && !baseResult.protectedApproved) {
    const details = protectedHits.map((hit) => `  - ${hit.path} (matched: ${hit.matchedPattern})`).join('\n');
    const reason = labelApproval.reason ? `${labelApproval.reason}\n` : '';
    violations.push(
      `protected factory policy paths require owner approval:\n${details}\n${reason}` +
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
  const safeBase = assertSafeGitRef(baseRef, 'base');
  const safeHead = assertSafeGitRef(headRef, 'head');
  const output = execFileSync('git', ['-c', 'core.quotepath=false', 'diff', '--no-renames', '--name-only', '-z', `${safeBase}...${safeHead}`, '--'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return output.split('\0').filter((entry) => entry.length > 0);
}

const VALUE_FLAGS = new Set([
  '--branch',
  '--labels',
  '--labels-json',
  '--changed-files',
  '--base',
  '--head',
  '--live-head-sha',
  '--repo-root',
  '--policy-ref',
  '--head-policy-ref',
  '--repo-owner',
  '--label-events-json',
  '--label-events-file',
  '--check-runs-json',
  '--check-runs-file',
  '--event-action',
  '--event-label',
  '--event-sender',
]);
const BOOLEAN_FLAGS = new Set(['--pr-check', '--preflight', '--allow-protected', '--json']);

/**
 * @typedef {object} CliArgs
 * @property {boolean} prCheck
 * @property {boolean} preflight
 * @property {boolean} allowProtected
 * @property {boolean} json
 * @property {string} [branch]
 * @property {string} [labels]
 * @property {string} [labelsJson]
 * @property {string} [changedFiles]
 * @property {string} [base]
 * @property {string} [head]
 * @property {string} [liveHeadSha]
 * @property {string} [repoRoot]
 * @property {string} [policyRef]
 * @property {string} [headPolicyRef]
 * @property {string} [repoOwner]
 * @property {string} [labelEventsJson]
 * @property {string} [labelEventsFile]
 * @property {string} [checkRunsJson]
 * @property {string} [checkRunsFile]
 * @property {string} [eventAction]
 * @property {string} [eventLabel]
 * @property {string} [eventSender]
 */

/**
 * Parse CLI flags, supporting both --flag value and --flag=value forms.
 * @param {string[]} argv
 * @returns {CliArgs}
 */
function parseCliArgs(argv) {
  /** @type {CliArgs} */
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
    const emptyAllowed = flag === '--labels' || flag === '--changed-files' || flag === '--event-label';
    if (value === undefined || (inlineValue === undefined && value.startsWith('--')) || (value.length === 0 && !emptyAllowed)) {
      throw new Error(`missing required value for ${flag}`);
    }
    if (flag === '--branch') parsed.branch = value;
    if (flag === '--labels') parsed.labels = value;
    if (flag === '--labels-json') parsed.labelsJson = value;
    if (flag === '--changed-files') parsed.changedFiles = value;
    if (flag === '--base') parsed.base = value;
    if (flag === '--head') parsed.head = value;
    if (flag === '--live-head-sha') parsed.liveHeadSha = value;
    if (flag === '--repo-root') parsed.repoRoot = value;
    if (flag === '--policy-ref') parsed.policyRef = value;
    if (flag === '--head-policy-ref') parsed.headPolicyRef = value;
    if (flag === '--repo-owner') parsed.repoOwner = value;
    if (flag === '--label-events-json') parsed.labelEventsJson = value;
    if (flag === '--label-events-file') parsed.labelEventsFile = value;
    if (flag === '--check-runs-json') parsed.checkRunsJson = value;
    if (flag === '--check-runs-file') parsed.checkRunsFile = value;
    if (flag === '--event-action') parsed.eventAction = value;
    if (flag === '--event-label') parsed.eventLabel = value;
    if (flag === '--event-sender') parsed.eventSender = value;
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
  /** @type {CliArgs} */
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

    if (args.changedFiles === undefined && (!base || !head)) {
      const result = failedPrResult(['--pr-check/--preflight requires either --changed-files or both --base and --head']);
      result.branch = branch;
      emitResult(result, args.json);
      return 1;
    }

    /** @type {unknown[] | null} */
    let labelEvents = null;
    if (args.labelEventsJson !== undefined && args.labelEventsFile !== undefined) {
      throw new Error('--label-events-json and --label-events-file cannot be used together');
    }
    if (args.labelEventsJson !== undefined) labelEvents = parseLabelEventsJson(args.labelEventsJson);
    if (args.labelEventsFile !== undefined) {
      labelEvents = parseLabelEventsJson(fs.readFileSync(args.labelEventsFile, 'utf8'));
    }

    /** @type {unknown[] | null} */
    let checkRuns = null;
    if (args.checkRunsJson !== undefined && args.checkRunsFile !== undefined) {
      throw new Error('--check-runs-json and --check-runs-file cannot be used together');
    }
    if (args.checkRunsJson !== undefined) checkRuns = parseCheckRunsJson(args.checkRunsJson);
    if (args.checkRunsFile !== undefined) {
      checkRuns = parseCheckRunsJson(fs.readFileSync(args.checkRunsFile, 'utf8'));
    }

    /** @type {string[]} */
    let changedFiles = [];
    let rawPosixPaths = false;
    if (args.changedFiles !== undefined) {
      changedFiles = parseCommaList(args.changedFiles);
    } else {
      changedFiles = getChangedFilesFromGit(repoRoot, base, head);
      rawPosixPaths = true;
    }

    /** @type {{ ok: boolean, policy: Record<string, unknown> | null, errors: string[], existingFiles: Set<string> | null } | null} */
    let baseLoaded = null;
    /** @type {string | null} */
    let policyRef = null;
    if (args.policyRef !== undefined) policyRef = args.policyRef;
    else if (base) policyRef = gitRefHasFile(repoRoot, base, 'factory-policy.yaml') ? base : null;
    if (policyRef) {
      baseLoaded = loadAndValidatePolicyFromGitRef(repoRoot, policyRef, { checkDisk: false, requireSelfEntries: false });
      if (!baseLoaded.ok || !baseLoaded.policy) {
        const result = failedPrResult(baseLoaded.errors.map((error) => `invalid base factory policy: ${error}`));
        result.branch = branch;
        emitResult(result, args.json);
        return 1;
      }
    }

    /** @type {{ ok: boolean, policy: Record<string, unknown> | null, errors: string[], existingFiles?: Set<string> | null }} */
    let headLoaded;
    if (args.headPolicyRef !== undefined) {
      headLoaded = loadAndValidatePolicyFromGitRef(repoRoot, args.headPolicyRef, { requireSelfEntries: true });
    } else {
      headLoaded = loadAndValidatePolicy(repoRoot);
    }
    if (!headLoaded.ok || !headLoaded.policy) {
      const result = failedPrResult(headLoaded.errors.map((error) => `invalid factory policy: ${error}`));
      result.branch = branch;
      emitResult(result, args.json);
      return 1;
    }

    const result = evaluatePrPolicy({
      policy: headLoaded.policy,
      basePolicy: baseLoaded ? baseLoaded.policy : undefined,
      policyValidationOptions: args.headPolicyRef !== undefined
        ? { existingFiles: headLoaded.existingFiles, checkDisk: false, requireSelfEntries: true }
        : undefined,
      basePolicyValidationOptions: { checkDisk: false, requireSelfEntries: false },
      labelEvents,
      checkRuns,
      repoOwner: args.repoOwner,
      headSha: head || undefined,
      liveHeadSha: args.liveHeadSha,
      eventAction: args.eventAction,
      eventLabel: args.eventLabel,
      eventSender: args.eventSender,
      repoRoot,
      branch,
      labels,
      changedFiles,
      rawPosixPaths,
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
  loadAndValidatePolicyFromGitRef,
  parseLabelEventsJson,
  parseCheckRunsJson,
  verifyProtectedApprovalFromEvents,
  normalizeRepoPath,
  matchesGitignorePattern,
  evaluateProtectedPaths,
  matchConditionalGates,
  evaluatePrPolicy,
  getChangedFilesFromGit,
  parseCliArgs,
};
