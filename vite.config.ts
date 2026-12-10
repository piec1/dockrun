import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  base: '/dockrun/',
  build: {
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        review: resolve(__dirname, 'review.html'),
      },
    },
  },
  server: { port: 5190 },
  test: { include: ['test/**/*.test.ts'] },
} as any);
