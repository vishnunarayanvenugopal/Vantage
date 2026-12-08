import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
function files(dir: string): string[] { return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(dir,e.name)) : e.name.endsWith('.ts') ? [join(dir,e.name)] : []); }
it('domain modules use contracts and do not import other LEGO implementations or provider SDKs', () => {
  for (const name of ['food', 'nutrition', 'weight', 'dashboard']) for (const file of files(`packages/lego-${name}/src`)) {
    const text = readFileSync(file, 'utf8');
    expect(text).not.toMatch(/from\s+['"][^'"]*(?:lego-|cloudflare|supabase|openai|neon)[^'"]*['"]/);
  }
});
it('kernel packages contain no Health domain imports', () => {
  for (const name of ['contracts', 'registry', 'policy', 'router']) for (const file of files(`packages/kernel-${name}/src`)) {
    expect(readFileSync(file, 'utf8')).not.toMatch(/from\s+['"][^'"]*(?:health-contracts|lego-)[^'"]*['"]/);
  }
});
it('CLI demo issues commands via the application router, with imports limited to bootstrap and assertions', () => {
  const text = readFileSync('apps/health-cli/src/demo.ts', 'utf8');
  const imports = [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m => m[1]);
  expect(imports).toEqual(['node:assert/strict', './app.js']);
  expect(text).toContain(".call('dashboard.summary'");
});
