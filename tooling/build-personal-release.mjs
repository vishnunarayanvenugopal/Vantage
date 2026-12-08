import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

function personalStableSql() {
  const rank = (name) => {
    const leading = /^(\d+)/.exec(name)?.[1];
    return leading === undefined ? Number.POSITIVE_INFINITY : Number(leading);
  };
  return readdirSync('governance/personal-stable')
    .filter((name) => name.endsWith('.sql'))
    .sort((a, b) => {
      const delta = rank(a) - rank(b);
      if (delta) return delta;
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map((name) => `governance/personal-stable/${name}`);
}

const releases = join(homedir(), '.life-os', 'releases');
mkdirSync(releases, { recursive: true, mode: 0o700 });
const stage = mkdtempSync(join(releases, '.candidate-'));
const assets = [
  'app.js', 'appearance.js', 'chain-runtime.js', 'designer.js', 'evolution.js', 'index.html', 'journal.js',
  'personal-dashboard.css', 'personal-dashboard.html', 'personal-dashboard.js',
  'personal-compose.css', 'personal-compose.js', 'personal-chat-chart.css', 'personal-chat-chart.js', 'personal-speech.js', 'personal-voice.js', 'personal-food.js', 'personal-conversation-data.js', 'mobile-offline-queue.js', 'manifest.json', 'sw.js', 'styles.css',
  'favicon.svg', 'apple-touch-icon.svg',
  'tracker-career.js', 'tracker-demo.css', 'tracker-finance.js', 'tracker-finance-math.js',
  'tracker-trends.js', 'tracker-ui.js', 'views.js'
].map(path => 'apps/health-web/public/' + path);
for (const name of readdirSync('apps/health-web/public/legos')) {
  if (name.endsWith('.js')) assets.push(`apps/health-web/public/legos/${name}`);
}
if (existsSync('apps/health-web/public/figures')) {
  for (const name of readdirSync('apps/health-web/public/figures')) {
    if (/\.(jpg|jpeg|png|svg|webp)$/.test(name)) assets.push(`apps/health-web/public/figures/${name}`);
  }
}
assets.push('apps/appearance/themes.json', 'governance/personal-fixtures/finance.json',
  'governance/phase-ar1a/agent-runtime.sql', 'governance/phase-2/phase2.sql',
  ...personalStableSql());
for (const asset of assets) {
  mkdirSync(dirname(join(stage, asset)), { recursive: true });
  copyFileSync(asset, join(stage, asset));
}
copyFileSync('tooling/personal-release-runner.mjs', join(stage, 'run.mjs'));
await build({
  entryPoints: ['apps/health-web/src/personal-runtime.ts'], outfile: join(stage, 'runtime.mjs'),
  bundle: true, platform: 'node', target: 'node22', format: 'esm', external: ['pg-native'],
  banner: { js: "import { createRequire as releaseRequire } from 'node:module'; const require = releaseRequire(import.meta.url);" }
});
await build({
  entryPoints: ['apps/phase2-builder/src/verifier-process.ts'], outfile: join(stage, 'verifier.mjs'),
  bundle: true, platform: 'node', target: 'node22', format: 'esm', external: ['pg-native'],
  banner: { js: "import { createRequire as releaseRequire } from 'node:module'; const require = releaseRequire(import.meta.url);" }
});
const files = Object.fromEntries(['run.mjs', 'runtime.mjs', 'verifier.mjs', ...assets].map(path => [
  path, createHash('sha256').update(readFileSync(join(stage, path))).digest('hex')
]));
const manifest = JSON.stringify({ version: 1, files }, null, 2) + '\n';
const id = createHash('sha256').update(manifest).digest('hex');
writeFileSync(join(stage, 'manifest.json'), manifest);
for (const path of ['manifest.json', ...Object.keys(files)]) chmodSync(join(stage, path), 0o400);
const release = join(releases, id);
if (existsSync(release)) throw new Error(`Release already exists at ${release}. Use it directly after verification.`);
renameSync(stage, release);
console.log(release);
