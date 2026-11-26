import { defineConfig } from 'wxt';
import { playwrightAssets } from './agentic/playwright-build';

export default defineConfig({
  hooks: {
    'build:publicAssets': (_wxt, files) => {
      files.push(...playwrightAssets());
    },
  },
  manifest: {
    name: '__MSG_extensionName__',
    description: '__MSG_extensionDescription__',
    default_locale: 'en',
    minimum_chrome_version: '116',
    permissions: [
      'alarms',
      'debugger',
      'offscreen',
      'scripting',
      'storage',
      'tabGroups',
      'tabs',
      'webNavigation',
    ],
    host_permissions: ['http://*/*', 'https://*/*'],
    content_security_policy: {
      extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
    },
  },
  vite: () => ({
    build: { target: 'chrome116' },
    worker: { format: 'es' },
  }),
});
