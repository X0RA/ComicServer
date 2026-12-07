import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  publicDir: false,
  server: {
    host: '0.0.0.0',
    port: Number(process.env.PORT ?? 3000),
    strictPort: true,
    proxy: {
      // Preserve the browser-facing host so Bun can validate same-origin writes
      // and generate catalog links using the frontend's origin.
      '/contents.json': { target: 'http://127.0.0.1:3001', changeOrigin: false },
      '/remote': { target: 'http://127.0.0.1:3001', changeOrigin: false },
      '/api': { target: 'http://127.0.0.1:3001', changeOrigin: false },
      '/files': { target: 'http://127.0.0.1:3001', changeOrigin: false },
    },
  },
});
