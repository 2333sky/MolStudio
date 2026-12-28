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
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes('node_modules/molstar/')) return 'molstar';
          if (id.includes('node_modules/react/') || id.includes('node_modules/react-dom/') || id.includes('node_modules/zustand/')) {
            return 'react-vendor';
          }
          if (id.includes('node_modules/lucide-react/')) return 'icons';
          return undefined;
        },
      },
    },
  },
  test: {
    environment: 'node',
    include: ['src/tests/unit/**/*.test.ts', 'src/tests/unit/**/*.test.tsx'],
    environmentMatchGlobs: [['src/tests/unit/**/*.dom.test.tsx', 'jsdom']],
    testTimeout: 20000,
  },
} as any);
