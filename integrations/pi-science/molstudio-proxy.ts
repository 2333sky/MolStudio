import type { ProxyOptions } from 'vite';
import { readFileSync } from 'node:fs';

// Local development only. Never export a provider secret via VITE_* or define.
export function scoreProxy(): ProxyOptions {
  const path = process.env.TMOL_TOKEN_FILE;
  const token = path ? readFileSync(path, 'utf8').trim() : process.env.TMOL_TOKEN;
  if (!token || !/^[!-~]{32,}$/.test(token)) throw new Error('Missing or invalid TMOL token');
  return {
    target: process.env.TMOL_UPSTREAM_URL || process.env.TMOL_PROXY_TARGET || 'http://127.0.0.1:8788',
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
