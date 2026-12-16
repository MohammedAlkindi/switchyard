import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  // public/ is the static website (DOM code with its own tsconfig), not CLI source.
  { ignores: ['dist/**', 'node_modules/**', 'coverage/**', 'public/**'] },
  eslint.configs.recommended,
  {
    // Plain Node scripts; TypeScript sources get their globals from the compiler.
    files: ['bin/**/*.js', 'scripts/**/*.mjs'],
    languageOptions: { globals: { process: 'readonly', console: 'readonly', URL: 'readonly' } },
  },
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': 'error',
    },
  },
);
