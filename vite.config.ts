import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.join(root, 'web'),
  plugins: [react()],
  resolve: {
    alias: { '@shared': path.join(root, 'shared') },
  },
  server: {
    port: 5174,
    fs: { allow: [root] },
    proxy: { '/api': { target: 'http://127.0.0.1:3210' } },
  },
  build: {
    outDir: path.join(root, 'dist', 'web'),
    emptyOutDir: true,
  },
});
