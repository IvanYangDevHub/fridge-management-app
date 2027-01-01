/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

export default defineConfig({
  build: { manifest: true },
  plugins: [
    react(),
    VitePWA({
      // A new version waits until the family chooses "更新" (or reopens the app); it never reloads a page by itself.
      registerType: 'prompt',
      // The app registers the service worker itself (src/pwaUpdate.ts) so it can show its own update prompt.
      injectRegister: false,
      // public/manifest.webmanifest (#37) stays the only manifest; the plugin must not generate or link another one.
      manifest: false,
      workbox: {
        // App shell only: the built HTML, hashed JS/CSS, the manifest and the four #37 icons.
        // List data is cached by the app itself (src/offlineData.ts), never by the service worker.
        globIgnores: ["**/AdminApp-*.js", "**/AdminApp-*.css", "**/decode-*.js"],
        globPatterns: ['**/*.{html,js,css,webmanifest,png}'],
        navigateFallback: '/index.html',
        // API calls (sign-in, session, members, invitations, LINE binding, lists) are never answered from a cache.
        navigateFallbackDenylist: [/^\/api\//, /^\/webhook\//, /^\/health$/, /^\/mcp(\/|\?|$)/,
          /^\/\.well-known\//, /^\/oauth\/(register|token|revoke)(\/|\?|$)/],
        runtimeCaching: [],
        cleanupOutdatedCaches: true,
      },
    }),
  ],
  test: { setupFiles: ['./vitest.setup.ts'], css: { include: [/styles\.css/] } },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:3000',
      '/mcp': 'http://localhost:3000',
      '/.well-known/oauth-protected-resource': 'http://localhost:3000',
      '/.well-known/oauth-authorization-server': 'http://localhost:3000',
      '/oauth/register': 'http://localhost:3000',
      '/oauth/token': 'http://localhost:3000',
      '/oauth/revoke': 'http://localhost:3000',
    },
  },
});
