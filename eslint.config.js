// ESLint finds likely bugs. Prettier handles layout, so its rules are switched off here.
// The root package.json has its own TypeScript 6 because typescript-eslint does not support
// TypeScript 7 yet. The website and API are still type checked with TypeScript 7.
import js from '@eslint/js'
import prettier from 'eslint-config-prettier/flat'
import reactHooks from 'eslint-plugin-react-hooks'
import { defineConfig, globalIgnores } from 'eslint/config'
import globals from 'globals'
import tseslint from 'typescript-eslint'

export default defineConfig([
  globalIgnores(['**/node_modules/', '**/dist/', 'server/.data/', '.claude/']),
  js.configs.recommended,

  // All TypeScript: website, API, tests and shared rules
  {
    files: ['**/*.{ts,tsx}'],
    extends: [tseslint.configs.recommended],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // A promise nobody waits for can hide a failed payment or save
      '@typescript-eslint/no-floating-promises': 'error',
      // Allow async click and submit handlers in React
      '@typescript-eslint/no-misused-promises': [
        'error',
        { checksVoidReturn: { attributes: false } },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
    },
  },

  // Website: browser globals and React hook rules
  {
    files: ['client/src/**/*.{ts,tsx}'],
    extends: [reactHooks.configs.flat.recommended],
    languageOptions: { globals: globals.browser },
  },

  // API, scripts and config files: Node.js globals. The API logs through src/lib/logger.ts.
  {
    files: ['server/**/*.ts', 'scripts/*.mjs', '*.js'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['server/src/**/*.ts'],
    rules: {
      'no-console': 'error',
      // Joined database rows and payment gateway replies have no ready-made types
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },

  prettier,
])
