import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import { defaultAllowedOrigins } from 'vite';
import { type ManifestOptions, VitePWA } from 'vite-plugin-pwa';
import { defineConfig } from 'vitest/config';
import brandTokens from '../../branding/catch-brand-tokens.json' with { type: 'json' };
import { type WebBuild, webBuildSchema } from '../../packages/shared/src/releases.ts';
import { buildChannel } from '../../scripts/build-channel.ts';
import { developmentServerUrl } from '../../scripts/dev-server.ts';
import { e2eSource } from '../../scripts/e2e-source.ts';

const channel = buildChannel(process.env.CATCH_CHANNEL);
const webBuild = webBuildSchema.parse({ id: randomUUID() } satisfies WebBuild);

const manifest = {
  name: 'Catch',
  short_name: 'Catch',
  description: 'Self-hosted notes that work offline.',
  theme_color: brandTokens.colors.amberPrimary.hex,
  background_color: '#f7f6f2',
  display: 'standalone',
  id: '/',
  scope: '/',
  lang: 'en',
  start_url: '/',
  share_target: {
    action: '/share',
    method: 'POST',
    enctype: 'multipart/form-data',
    params: {
      title: 'title',
      text: 'text',
      url: 'url',
      files: [{ name: 'files', accept: ['*/*'] }],
    },
  },
  icons: [
    { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png' },
    { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png' },
    {
      src: '/maskable-512x512.png',
      sizes: '512x512',
      type: 'image/png',
      purpose: 'maskable',
    },
  ],
} satisfies Partial<ManifestOptions>;

function iconManifest(icon: 'stable' | 'preview' | 'dev') {
  return {
    ...manifest,
    icons: manifest.icons.map((entry) => ({
      ...entry,
      src: icon === 'stable' ? entry.src : `/${icon}${entry.src}`,
    })),
  };
}

export default defineConfig(({ command }) => ({
  define: {
    'import.meta.env.CATCH_CHANNEL': JSON.stringify(channel),
    'import.meta.env.CATCH_WEB_BUILD': JSON.stringify(String(command === 'build')),
    'import.meta.env.CATCH_BUILD_ID': JSON.stringify(webBuild.id),
    'import.meta.env.CATCH_DEV_SERVER_URL': JSON.stringify(
      developmentServerUrl(channel, process.env.CATCH_DEV_SERVER_URL),
    ),
  },
  plugins: [
    {
      name: 'web-build-metadata',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: 'build.json', source: JSON.stringify(webBuild) });
        for (const icon of ['stable', 'preview', 'dev'] as const) {
          this.emitFile({
            type: 'asset',
            fileName: `manifest-${icon}.webmanifest`,
            source: JSON.stringify(iconManifest(icon)),
          });
        }
      },
    },
    {
      name: 'default-channel-icons',
      transformIndexHtml(html) {
        return html
          .replaceAll('__CATCH_DEFAULT_ICON__', channel === 'dev' ? 'dev' : 'stable')
          .replace(
            /href="\/(favicon\.ico|favicon-mark\.svg|apple-touch-icon\.png)"/g,
            channel === 'dev' ? 'href="/dev/$1"' : 'href="/$1"',
          );
      },
    },
    tanstackRouter({ target: 'react', autoCodeSplitting: true }),
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'prompt',
      injectRegister: false,
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      manifest: iconManifest(channel === 'dev' ? 'dev' : 'stable'),
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,svg,png,ico,woff2,webmanifest}'],
      },
    }),
  ],
  build: e2eSource(process.env.E2E_SOURCE, fileURLToPath(new URL('.', import.meta.url))),
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  optimizeDeps: {
    // Scan the source on every start. The cache outlives the container in its volume, and
    // Vite trusts it while the lockfile is unchanged, so a branch that newly imports an
    // installed package is only caught as pages load: Vite then rebuilds the dependencies and
    // reloads every page. A fresh scan finds them before any page does.
    force: true,
    // Worker imports escape the initial scan; discovering these during capture reloads
    // the page before the edit and its checkpoint finish reaching durable storage.
    include: [
      '@catch/shared > @dmsnell/diff-match-patch',
      '@catch/shared > fflate',
      '@catch/shared > jsondiffpatch',
    ],
    // Its SQLite worker is a file next to it, found through `import.meta.url`; pre-bundling
    // would move the module away from it.
    exclude: ['@tanstack/browser-db-sqlite-persistence'],
  },
  server: {
    // Set by docker-compose.dev.yml so worktree stacks are reachable from the host
    // and over Tailscale.
    host: process.env.CATCH_DEV_HOST,
    allowedHosts: process.env.CATCH_DEV_ALLOWED_HOSTS?.split(','),
    // Vite answers preflights before the API proxy; native auth sends credentials.
    cors: { origin: [defaultAllowedOrigins, 'capacitor://localhost'], credentials: true },
    // The second is where an app that connects looks for how to sign in (ADR 0026).
    proxy: {
      '/api': 'http://localhost:3000',
      '/.well-known/oauth-': 'http://localhost:3000',
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    // Builds jsdom once per worker instead of once per file, which was most of the run.
    // Each file still gets a fresh module graph and globals.
    pool: 'vmThreads',
    // Worktree stacks often run together; keep test workers within host memory.
    maxWorkers: 2,
  },
}));
