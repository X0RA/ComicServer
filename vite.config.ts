import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  publicDir: false,
  server: {
    // Dev server serves client modules directly without Bun's auth gate; keep loopback-only
    // and use `bun start` / Docker for authenticated deployments.
    host: process.env.VITE_HOST ?? '127.0.0.1',
    port: Number(process.env.PORT ?? 3000),
    strictPort: true,
    fs: {
      deny: [
        '.env',
        '.env.*',
        '*.{crt,pem,key,p12,pfx,cer,der}',
        '.npmrc',
        '.yarnrc.yml',
        '**/.git/**',
        '.data',
        '**/.data/**',
        'public',
        '**/public/**',
        '*.sqlite',
        '*.sqlite-*',
      ],
    },
    proxy: {
      // Preserve the browser-facing host so Bun can validate same-origin writes
      // and generate catalog links using the frontend's origin.
      '/contents.json': { target: 'http://127.0.0.1:3001', changeOrigin: false },
      '/remote': { target: 'http://127.0.0.1:3001', changeOrigin: false },
      '/api': { target: 'http://127.0.0.1:3001', changeOrigin: false },
      '/files': { target: 'http://127.0.0.1:3001', changeOrigin: false },
      '/setup': { target: 'http://127.0.0.1:3001', changeOrigin: false },
      '/login': { target: 'http://127.0.0.1:3001', changeOrigin: false },
      '/logout': { target: 'http://127.0.0.1:3001', changeOrigin: false },
    },
  },
});
