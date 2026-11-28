import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '');
  const proxyTarget =
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
      ?.VITE_API_PROXY_TARGET ??
    env.VITE_API_PROXY_TARGET ??
    'http://127.0.0.1:3000';

  return {
    plugins: [react()],
    server: {
      proxy: {
        '/api': {
          target: proxyTarget,
          changeOrigin: false,
        },
        '/health': {
          target: proxyTarget,
          changeOrigin: false,
        },
        '/agent/ws': {
          target: proxyTarget,
          ws: true,
          changeOrigin: false,
        },
      },
    },
  };
});
