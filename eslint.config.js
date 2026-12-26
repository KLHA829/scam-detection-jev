'use strict';

const js = require('@eslint/js');
const globals = require('globals');

const PRODUCTION_FILES = ['whatsapp-bot.js', 'lib/**/*.js'];
const TEST_IGNORES = ['**/*.test.js'];
const PURE_DOMAIN_FILES = [
  'lib/filters.js',
  'lib/lid.js',
  'lib/bot-message.js',
  'lib/pii-xxx.js',
  'lib/url-extract.js',
  'lib/url-extract-run-index.js',
  'lib/lookalike.js',
  'lib/block-policy.js',
  'lib/decision-person.js',
  'lib/review-prompt.js',
  'lib/action-notice.js',
  'lib/operator-help.js',
  'lib/inbound-text.js',
  'lib/link-rules.js',
  'lib/env-flag.js',
  'lib/json-body.js',
  'lib/types.js',
];
const ZERO_ENV_PURE_FILES = PURE_DOMAIN_FILES.filter(
  (file) => !['lib/block-policy.js', 'lib/inbound-text.js', 'lib/link-rules.js'].includes(file),
);

const STUB_REQUIRE_MESSAGE =
  'Production code must not require test/dev/data stubs (stub-jevlike, mask-spans-stub, test/, tools/, data/corpus).';
const SQLITE_REQUIRE_MESSAGE =
  'SQLite may only be required from lib/store/** (database ownership lives there).';
const NETWORK_REQUIRE_MESSAGE =
  'Only lib/wa-transport/whatsmeow.js may require network modules (offline-only architecture).';
const FETCH_CALL_MESSAGE =
  'Only the mask worker, LLM, wa-bridge and caregiver-alert egress clients may call fetch().';

const STUB_REQUIRE_SELECTOR =
  'CallExpression[callee.name="require"][arguments.0.value=/(?:^|\\/)(?:stub-jevlike(?:\\.js)?|mask-spans-stub(?:\\.js)?|test(?:\\/|$)|tools(?:\\/|$)|data\\/corpus(?:\\/|$))/]';
const SQLITE_REQUIRE_SELECTOR =
  'CallExpression[callee.name="require"][arguments.0.value=/^(?:node:)?sqlite$/]';
const NETWORK_REQUIRE_SELECTOR =
  'CallExpression[callee.name="require"][arguments.0.value=/^(?:node:)?(?:http|https|http2|net|tls|dgram|dns|undici|axios|node-fetch|ws)$/]';
const FETCH_CALL_SELECTOR = 'CallExpression[callee.name="fetch"]';

const stubRequireRule = {
  selector: STUB_REQUIRE_SELECTOR,
  message: STUB_REQUIRE_MESSAGE,
};
const sqliteRequireRule = {
  selector: SQLITE_REQUIRE_SELECTOR,
  message: SQLITE_REQUIRE_MESSAGE,
};
const networkRequireRule = {
  selector: NETWORK_REQUIRE_SELECTOR,
  message: NETWORK_REQUIRE_MESSAGE,
};
const fetchCallRule = {
  selector: FETCH_CALL_SELECTOR,
  message: FETCH_CALL_MESSAGE,
};

const PRODUCTION_SYNTAX_RULES = [
  stubRequireRule,
  sqliteRequireRule,
  networkRequireRule,
  fetchCallRule,
];

const PURE_BUILTIN_REQUIRE_SELECTOR =
  'CallExpression[callee.name="require"][arguments.0.value=/^(?:node:)?(?:fs|child_process|worker_threads|sqlite)$/]';
const PURE_STATEFUL_REQUIRE_SELECTOR =
  'CallExpression[callee.name="require"][arguments.0.value=/(?:^|\\/)(?:json-store|account-scope|review-queue|operator-mode|operator-handlers|wa-transport|jevlike-client|caregiver-alert|block-log|bot-contact-names|user-restored-chats|llm-review-cooldown)(?:\\.js)?(?:\\/|$)/]';

const PURE_SYNTAX_RULES = [
  {
    selector: PURE_BUILTIN_REQUIRE_SELECTOR,
    message:
      'Pure domain modules must not require fs, child_process, worker_threads, sqlite, or stateful store/transport/operator modules.',
  },
  {
    selector: PURE_STATEFUL_REQUIRE_SELECTOR,
    message:
      'Pure domain modules must not require stateful store/transport/operator modules.',
  },
];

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
    rules: {
      'no-restricted-syntax': ['error', ...PRODUCTION_SYNTAX_RULES],
    },
  },
  {
    files: ['lib/store/**/*.js'],
    ignores: TEST_IGNORES,
    rules: {
      'no-restricted-syntax': [
        'error',
        stubRequireRule,
        networkRequireRule,
        fetchCallRule,
      ],
    },
  },
  {
    files: ['lib/wa-transport/whatsmeow.js'],
    rules: {
      'no-restricted-syntax': ['error', stubRequireRule, sqliteRequireRule],
    },
  },
  {
    files: [
      'lib/jevlike-client.js',
      'lib/llm-review.js',
      'lib/caregiver-alert.js',
    ],
    ignores: TEST_IGNORES,
    rules: {
      'no-restricted-syntax': [
        'error',
        stubRequireRule,
        sqliteRequireRule,
        networkRequireRule,
      ],
    },
  },
  {
    files: PURE_DOMAIN_FILES,
    ignores: TEST_IGNORES,
    rules: {
      'no-restricted-syntax': [
        'error',
        ...PRODUCTION_SYNTAX_RULES,
        ...PURE_SYNTAX_RULES,
      ],
    },
  },
  {
    files: ZERO_ENV_PURE_FILES,
    ignores: TEST_IGNORES,
    rules: {
      'no-restricted-properties': [
        'error',
        {
          object: 'process',
          property: 'env',
          message:
            'Pass config/env as an argument instead of reading process.env in pure domain modules.',
        },
      ],
    },
  },
];
