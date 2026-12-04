// Athom's own Homey CLI is linted this way (athombv/node-homey, eslint.config.mjs): ESLint's recommended rules,
// with formatting left to Prettier. TypeScript and the doc comments are checked on top.

import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import eslintConfigPrettier from 'eslint-config-prettier';
import jsdoc from 'eslint-plugin-jsdoc';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig([
  globalIgnores(['.homeybuild/**', 'node_modules/**', 'art/**']),
  {
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },
  {
    files: ['**/*.mts'],
    extends: [
      js.configs.recommended,
      tseslint.configs.strictTypeChecked,
      tseslint.configs.stylisticTypeChecked,
      jsdoc.configs['flat/recommended-typescript-error'],
      eslintConfigPrettier,
    ],
    languageOptions: {
      globals: globals.node,
      parserOptions: { project: './tsconfig.test.json', tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      // the doc style: everything a module exports says what it is, in full sentences
      'jsdoc/require-jsdoc': [
        'error',
        {
          publicOnly: true,
          // an empty block says nothing; the comment is written, not generated
          enableFixer: false,
          require: { FunctionDeclaration: true, ClassDeclaration: true, MethodDefinition: true },
          contexts: [
            'TSInterfaceDeclaration',
            'TSTypeAliasDeclaration',
            'TSEnumDeclaration',
            'ExportNamedDeclaration > VariableDeclaration',
          ],
        },
      ],
      'jsdoc/require-description': 'error',
      'jsdoc/require-description-complete-sentence': 'error',
      // types come from TypeScript, and a doc comment names its parameters in its sentences
      'jsdoc/require-param': 'off',
      'jsdoc/require-returns': 'off',
      // Homey's own templates declare the SDK's hooks async without awaiting anything (homey CLI,
      // assets/templates/app/drivers/device.ts), and so do these
      '@typescript-eslint/require-await': 'off',
      // the TV answers an empty string for a value it does not have, as for a matte it does not use
      '@typescript-eslint/prefer-nullish-coalescing': [
        'error',
        { ignorePrimitives: { string: true } },
      ],
      // a number reads as itself in a message
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
    },
  },
  {
    // node:test's describe and it return promises the runner itself awaits (typescript-eslint,
    // no-floating-promises, allowForKnownSafeCalls)
    files: ['test/**/*.mts'],
    rules: {
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          allowForKnownSafeCalls: [
            { from: 'package', name: ['describe', 'it', 'suite', 'test'], package: 'node:test' },
          ],
        },
      ],
    },
  },
  {
    // the pages Homey shows in its own web view: plain scripts in the browser
    files: ['settings/**/*.js', '.homeycompose/**/*.js', 'widgets/**/*.js'],
    extends: [js.configs.recommended, eslintConfigPrettier],
    languageOptions: { sourceType: 'script', globals: { ...globals.browser, Homey: 'readonly' } },
  },
]);
