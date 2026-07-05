import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

const shared = fileURLToPath(new URL('./shared', import.meta.url));

export default defineConfig({
  root: 'client',
  publicDir: 'assets',
  resolve: {
    alias: { '@shared': shared }
  },
  server: {
    host: true,
    port: 5173,
    proxy: {
      '/ws': { target: process.env.RW_WS_TARGET || 'ws://localhost:3000', ws: true }
    },
    fs: { allow: ['..'] }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022'
  },
  test: {
    environment: 'node',
    include: ['../tests/**/*.test.js'],
    alias: { '@shared': shared }
  }
});
