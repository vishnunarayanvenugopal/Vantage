#!/usr/bin/env node
/**
 * Stages apps/health-web/public/* and apps/mobile/src/native-bridge.js
 * into apps/mobile/dist for Capacitor iOS/Android bundling.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const mobileRoot = resolve(here, '..');
const repoRoot = resolve(mobileRoot, '..', '..');
const publicDir = resolve(repoRoot, 'apps/health-web/public');
const distDir = resolve(mobileRoot, 'dist');
const bridgeSrc = resolve(mobileRoot, 'src/native-bridge.js');

if (!existsSync(publicDir)) {
  throw new Error(`Missing web public directory at ${publicDir}`);
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

cpSync(publicDir, distDir, { recursive: true });

if (existsSync(bridgeSrc)) {
  cpSync(bridgeSrc, resolve(distDir, 'native-bridge.js'));
}

// Create index.html entry shell that boots the personal dashboard with native bridge
const dashboardHtmlPath = resolve(distDir, 'personal-dashboard.html');
if (existsSync(dashboardHtmlPath)) {
  let html = readFileSync(dashboardHtmlPath, 'utf8');
  if (!html.includes('native-bridge.js')) {
    html = html.replace('<head>', '<head>\n  <script src="/native-bridge.js"></script>');
  }
  writeFileSync(resolve(distDir, 'index.html'), html, 'utf8');
}

console.log(`Staged Vantage mobile web bundle into ${distDir}`);
