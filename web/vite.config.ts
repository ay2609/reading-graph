import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

// /api is proxied to a local kg-server during `npm run dev`.
export default defineConfig({
  plugins: [preact()],
  server: { proxy: { '/api': process.env.KG_API ?? 'http://127.0.0.1:8790' } },
  build: { target: 'es2022', chunkSizeWarningLimit: 700 },
});
