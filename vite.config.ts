import { defineConfig, type ProxyOptions } from 'vite';
import { readFileSync } from 'node:fs';
import react from '@vitejs/plugin-react';

import { fileURLToPath, URL } from 'node:url';

// Local development only. Never export a provider secret via VITE_* or define.
function scoreProxy(): ProxyOptions {
  const path = process.env.TMOL_TOKEN_FILE;
  const token = path ? readFileSync(path, 'utf8').trim() : process.env.TMOL_TOKEN;
  if (!token || !/^[!-~]{32,}$/.test(token)) throw new Error('Missing or invalid TMOL token');
  return {
    target: 'http://127.0.0.1:8788',
    rewrite: p => p.slice('/compute'.length),
    bypass(req) {
      const host = req.headers.host ?? '';
      if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host) ||
          (req.headers.origin && req.headers.origin !== 'http://' + host) ||
          (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin')) {
        return false;
      }
    },
    configure(proxy) {
      proxy.on('proxyReq', request => request.setHeader('Authorization', 'Bearer ' + token));
    },
  };
}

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
