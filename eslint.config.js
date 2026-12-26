'use strict';

const js = require('@eslint/js');
const globals = require('globals');
const {
  LAYERS,
  SQLITE_OWNER,
  EGRESS_MODULE_FILES,
  EGRESS_FETCH_FILES,
  NETWORK_MODULE_NAMES,
  ZERO_ENV_CORE_EXCEPTIONS,
} = require('./scripts/boundaries');

const PRODUCTION_FILES = ['whatsapp-bot.js', 'lib/**/*.js'];
const TEST_IGNORES = ['**/*.test.js'];

const STUB_REQUIRE_MESSAGE =
  'Production code must not require test/dev/data stubs (stub-jevlike, mask-spans-stub, test/, tools/, data/corpus).';
const SQLITE_REQUIRE_MESSAGE =
  'SQLite may only be required from lib/store/db.js (database ownership lives there).';
const NETWORK_REQUIRE_MESSAGE =
  'Only the egress whatsmeow process module may require network modules (offline-only architecture).';
const FETCH_CALL_MESSAGE =
  'Only the mask worker, LLM, wa-bridge and caregiver-alert egress clients may use fetch or fetchImpl.';

const STUB_REQUIRE_SELECTOR =
  'CallExpression[callee.name="require"][arguments.0.value=/(?:^|\\/)(?:stub-jevlike(?:\\.js)?|mask-spans-stub(?:\\.js)?|test(?:\\/|$)|tools(?:\\/|$)|data\\/corpus(?:\\/|$))/]';
const SQLITE_REQUIRE_SELECTOR =
  'CallExpression[callee.name="require"][arguments.0.value=/^(?:node:)?sqlite$/]';
const NETWORK_REQUIRE_SELECTOR = `CallExpression[callee.name="require"][arguments.0.value=/^(?:node:)?(?:${NETWORK_MODULE_NAMES.join('|')})$/]`;
const FETCH_CALL_SELECTOR = 'CallExpression[callee.name="fetch"]';
const FETCH_IDENTIFIER_SELECTORS = [
  'Identifier[name="fetch"]',
  'Identifier[name="fetchImpl"]',
];
const NETWORK_CONSTRUCTOR_SELECTOR = 'NewExpression[callee.name=/^(?:EventSource|WebSocket|XMLHttpRequest)$/]';

const STUB_RULE = { selector: STUB_REQUIRE_SELECTOR, message: STUB_REQUIRE_MESSAGE };
const SQLITE_RULE = { selector: SQLITE_REQUIRE_SELECTOR, message: SQLITE_REQUIRE_MESSAGE };
const NETWORK_RULE = { selector: NETWORK_REQUIRE_SELECTOR, message: NETWORK_REQUIRE_MESSAGE };
const FETCH_RULE = { selector: FETCH_CALL_SELECTOR, message: FETCH_CALL_MESSAGE };
const FETCH_IDENTIFIER_RULES = FETCH_IDENTIFIER_SELECTORS.map((selector) => ({
  selector,
  message: FETCH_CALL_MESSAGE,
}));
const NETWORK_CONSTRUCTOR_RULE = {
  selector: NETWORK_CONSTRUCTOR_SELECTOR,
  message: 'Production code must not use EventSource, WebSocket, or XMLHttpRequest.',
};

const CORE_REQUIRE_SELECTOR =
  'CallExpression[callee.name="require"][arguments.0.type="Literal"][arguments.0.value=/^(?!\\.\\/|node:crypto$|node:url$|psl$)/]';
const CORE_REQUIRE_RULE = {
  selector: CORE_REQUIRE_SELECTOR,
  message: 'lib/core may only require its own ./ modules, node:crypto, node:url, or psl.',
};

const BASE_PRODUCTION_SYNTAX_RULES = (
  allowSqlite = false,
  allowNetwork = false,
  allowFetch = false,
) => {
  const rules = [STUB_RULE];
  if (!allowSqlite) rules.push(SQLITE_RULE);
  if (!allowNetwork) rules.push(NETWORK_RULE);
  if (!allowFetch) {
    rules.push(FETCH_RULE, ...FETCH_IDENTIFIER_RULES);
  }
  rules.push(NETWORK_CONSTRUCTOR_RULE);
  return rules;
};

function layerRules(layer) {
  const allowed = new Set(LAYERS[layer].mayImport);
  const blocked = Object.keys(LAYERS).filter((name) => !allowed.has(name));
  if (blocked.length === 0) return [];
  return [{
    selector: `CallExpression[callee.name="require"][arguments.0.value=/(?:^|\\/)(?:${blocked.join('|')})(?:\\/|$)/]`,
    message: `lib/${layer} may not import higher layers (blocked: ${blocked.join(', ')}).`,
  }];
}

function coreRules() {
  return [
    CORE_REQUIRE_RULE,
    ...layerRules('core'),
  ];
}

function productionConfigOptions({ layer = null, allowSqlite = false, allowNetwork = false, allowFetch = false } = {}) {
  const rules = [
    ...BASE_PRODUCTION_SYNTAX_RULES(allowSqlite, allowNetwork, allowFetch),
    ...(layer && layer !== 'core' ? layerRules(layer) : []),
    ...(layer === 'core' ? coreRules() : []),
  ];
  return {
    'no-restricted-syntax': ['error', ...rules],
  };
}

function layerOf(file) {
  for (const [name, layer] of Object.entries(LAYERS)) {
    if (file.startsWith(`${layer.dir}/`)) return name;
  }
  return null;
}

const layerConfigs = Object.entries(LAYERS).map(([layer, config]) => ({
  files: [`${config.dir}/**/*.js`],
  ignores: TEST_IGNORES,
  rules: productionConfigOptions({ layer }),
}));

/** @type {Map<string, { allowSqlite: boolean, allowNetwork: boolean, allowFetch: boolean }>} */
const overrideFlagsByFile = new Map();
function addOverride(file, flag) {
  let flags = overrideFlagsByFile.get(file);
  if (!flags) {
    flags = { allowSqlite: false, allowNetwork: false, allowFetch: false };
    overrideFlagsByFile.set(file, flags);
  }
  flags[flag] = true;
}
addOverride(SQLITE_OWNER, 'allowSqlite');
for (const file of EGRESS_MODULE_FILES) addOverride(file, 'allowNetwork');
for (const file of EGRESS_FETCH_FILES) addOverride(file, 'allowFetch');

const overrideConfigs = [...overrideFlagsByFile.entries()].map(([file, flags]) => ({
  files: [file],
  ignores: TEST_IGNORES,
  rules: productionConfigOptions({ layer: layerOf(file), ...flags }),
}));

module.exports = [
  {
    ignores: [
      'node_modules/**',
      'graphify-out/**',
      'models/**',
    ],
  },
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: globals.node,
    },
    rules: {
      ...js.configs.recommended.rules,
      'array-callback-return': 'error',
      curly: ['error', 'multi-line'],
      eqeqeq: ['error', 'smart'],
      'no-constructor-return': 'error',
      'no-empty': 'error',
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-self-compare': 'error',
      'no-shadow': 'error',
      'no-throw-literal': 'error',
      'no-unreachable-loop': 'error',
      'no-var': 'error',
      'prefer-const': 'error',
    },
  },
  {
    files: PRODUCTION_FILES,
    ignores: TEST_IGNORES,
    rules: productionConfigOptions(),
  },
  ...layerConfigs,
  ...overrideConfigs,
  {
    files: ['lib/core/**/*.js'],
    ignores: [...TEST_IGNORES, ...ZERO_ENV_CORE_EXCEPTIONS],
    rules: {
      'no-restricted-properties': [
        'error',
        {
          object: 'process',
          property: 'env',
          message:
            'Pass config/env as an argument instead of reading process.env in pure core modules.',
        },
      ],
    },
  },
];
