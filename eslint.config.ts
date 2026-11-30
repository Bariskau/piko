import globals from 'globals';
import pluginVue from 'eslint-plugin-vue';
import tsParser from '@typescript-eslint/parser';

const quality = {
  'no-unused-vars': [
    'error',
    { args: 'after-used', caughtErrors: 'none', ignoreRestSiblings: true },
  ],
  'no-undef': 'error',
  'no-dupe-args': 'error',
  'no-dupe-keys': 'error',
  'no-unreachable': 'error',
  'no-unsafe-finally': 'error',
  'valid-typeof': 'error',
};
const browser = { ...globals.browser, chrome: 'readonly' };

export default [
  {
    ignores: ['node_modules/**', 'build/**', 'dist/**', 'server/source/source-runtime.bundle.cjs'],
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: { ecmaVersion: 'latest' },
    rules: quality,
  },
  // Formatting is Prettier's job; eslint-plugin-vue checks correctness and Vue conventions.
  {
    files: ['**/*.ts'],
    languageOptions: { parser: tsParser, globals: {...globals.node,...browser} },
    rules: {'no-unreachable':'error','no-unsafe-finally':'error','no-dupe-keys':'error','no-restricted-syntax':['error',{selector:'TSAnyKeyword',message:'Use a concrete type, or validate unknown at the boundary.'}]},
  },
  ...pluginVue.configs['flat/essential'].map((config) => ({ ...config, files: ['**/*.vue'] })),
  {
    files: ['**/*.vue'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: browser, parserOptions:{parser:tsParser} },
    rules: {
      ...quality,
      'no-restricted-syntax': ['error', {selector:'TSAnyKeyword',message:'Use a concrete type, or validate unknown at the boundary.'}],
      'vue/no-v-html': 'error',
      'vue/require-explicit-emits': 'error',
      'vue/require-prop-types': 'error',
      'vue/no-unused-properties': 'error',
      'vue/no-unused-refs': 'error',
      'vue/no-useless-template-attributes': 'error',
      'vue/no-ref-object-reactivity-loss': 'error',
      'vue/no-setup-props-reactivity-loss': 'error',
      'vue/prefer-true-attribute-shorthand': 'error',
      'vue/component-api-style': ['error', ['script-setup']],
      'vue/block-lang': ['error', { script: {lang:'ts',allowNoLang:false} }],
      'vue/block-order': ['error', { order: ['script', 'template', 'style'] }],
    },
  },
  {
    files: ['server/**/*.{ts,cjs}', 'scripts/**/*.ts', 'tests/**/*.ts', '*.config.ts'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['web/**/*.js', 'extension/**/*.js'],
    languageOptions: { globals: browser },
  },
  {
    files: [
      'tests/**/*.ts',
      'tests/fixtures/**/*.js',
      'scripts/*smoke.ts',
      'scripts/visual-smoke.ts',
    ],
    languageOptions: { globals: browser },
  },
];
