import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { URL, fileURLToPath } from 'node:url';
import { basename } from 'node:path';

const root = new URL('./', import.meta.url);
const manifestText = readFileSync(new URL('manifest.json', root), 'utf8');
if (createHash('sha256').update(manifestText).digest('hex') !== basename(fileURLToPath(root)))
  throw new Error('Personal release manifest does not match the pinned release ID.');
const manifest = JSON.parse(manifestText);
for (const [path, expected] of Object.entries(manifest.files)) {
  const actual = createHash('sha256').update(readFileSync(new URL(path, root))).digest('hex');
  if (actual !== expected) throw new Error(`Personal release integrity check failed for ${path}`);
}
if (!process.argv.includes('--check')) {
  process.argv.push('--existing-personal');
  await import(new URL('runtime.mjs', root).href);
}
