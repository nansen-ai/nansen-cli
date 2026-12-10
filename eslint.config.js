import js from '@eslint/js';
import globals from 'globals';
import reliability from 'eslint-plugin-reliability';

export default [
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' }],
      'no-constant-condition': ['error', { checkLoops: false }],
    },
  },
  {
    // transfer.js signs and broadcasts: a silent RPC node must never hang it.
    files: ['src/transfer.js'],
    plugins: { reliability },
    rules: { 'reliability/require-network-timeout': 'error' },
  },
  {
    files: ['src/__tests__/**/*.js'],
    languageOptions: {
      globals: {
        ...globals.vitest,
      },
    },
  },
];
