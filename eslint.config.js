import js from '@eslint/js'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '**/.next/**'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ['packages/protocol/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            'node:*',
            '@blobbus/*',
            '**/apps/**',
            'viem/accounts',
            'viem/clients/**',
          ],
          paths: [
            {
              name: 'viem',
              importNames: [
                'createPublicClient',
                'createWalletClient',
                'http',
                'webSocket',
              ],
            },
          ],
        },
      ],
      'no-restricted-globals': ['error', 'Date', 'fetch', 'process', 'crypto'],
      'no-restricted-properties': [
        'error',
        { object: 'Math', property: 'random' },
      ],
    },
  },
)
