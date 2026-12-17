/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: { setupFiles: ['./vitest.setup.ts'], css: { include: [/styles\.css/] } },
  server: {
    port: 5173,
    proxy: { '/api': 'http://localhost:3000' },
  },
});
