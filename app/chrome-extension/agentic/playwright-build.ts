import { buildSync } from 'esbuild';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// Bundle just the upstream browser-side selector, ARIA and actionability engines.
// The Node automation server and browser binaries are not used by the extension.
export function playwrightAssets() {
  const require = createRequire(import.meta.url);
  const playwright = dirname(require.resolve('playwright-core/package.json'));
  const { source } = require(join(playwright, 'lib/generated/injectedScriptSource.js')) as {
    source: string;
  };
  const agents = join(dirname(require.resolve('../package.json')), 'agentic');
  const readScope = buildSync({
    entryPoints: [join(agents, 'playwright-readonly.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'chrome116',
    minify: true,
    logLevel: 'silent',
    external: ['module'],
    define: {
      process: 'undefined',
      READ_SCOPE_SOURCE: JSON.stringify(
        readFileSync(join(agents, 'playwright-read-scope.js'), 'utf8'),
      ),
    },
  });
  const options = {
    isUnderTest: false,
    sdkLanguage: 'javascript',
    testIdAttributeName: 'data-testid',
    stableRafCount: 1,
    browserName: 'chromium',
    isUtilityWorld: true,
    customEngines: [],
  };
  return [
    {
      relativeDest: 'inject-scripts/playwright-engine.js',
      contents: `(() => {
        if (globalThis.__agenticPlaywrightEngine) return;
        const module = {};
        ${source}
        globalThis.__agenticPlaywrightEngine = new (module.exports.InjectedScript())(
          globalThis, ${JSON.stringify(options)}
        );
      })()`,
    },
    { relativeDest: 'licenses/playwright-LICENSE.txt', absoluteSrc: join(playwright, 'LICENSE') },
    { relativeDest: 'licenses/playwright-NOTICE.txt', absoluteSrc: join(playwright, 'NOTICE') },
    {
      relativeDest: 'inject-scripts/playwright-readonly.js',
      contents: readScope.outputFiles[0].text,
    },
  ];
}
