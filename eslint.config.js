import js from '@eslint/js';
import tseslint from 'typescript-eslint';
export default tseslint.config(
  { ignores: ['dist/**', 'node_modules/**', 'life-os-codex-handoff/**'] },
  js.configs.recommended, ...tseslint.configs.recommended,
  { files: ['apps/health-web/public/*.js'], languageOptions: {
    globals: { performance: 'readonly', document: 'readonly', fetch: 'readonly', URLSearchParams: 'readonly', FormData: 'readonly', crypto: 'readonly' }
  } },
  { files: ['**/*.mjs'], languageOptions: { globals: { process: 'readonly', console: 'readonly' } } }
);
