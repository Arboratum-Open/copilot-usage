import tseslint from 'typescript-eslint';

export default [
    { files: ['**/*.{mjs,ts,mts}'], rules: { 'no-debugger': 'error', 'no-console': 'error', 'no-unreachable': 'error' } },
    ...tseslint.configs.recommended,
];
