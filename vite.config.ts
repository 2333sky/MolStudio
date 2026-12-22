import { defineConfig } from 'vite';
import { scoreProxy } from './integrations/pi-science/molstudio-proxy';
import react from '@vitejs/plugin-react';

import { fileURLToPath, URL } from 'node:url';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    ...(process.env.TMOL_DEV_PROXY === '1' ? {
      proxy: { '/compute/v1': scoreProxy() },
    } : {}),
    strictPort: true,
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 2500,
  },
  test: {
    environment: 'node',
    include: ['src/tests/unit/**/*.test.ts', 'src/tests/unit/**/*.test.tsx'],
    environmentMatchGlobs: [['src/tests/unit/**/*.dom.test.tsx', 'jsdom']],
    testTimeout: 20000,
  },
} as any);
