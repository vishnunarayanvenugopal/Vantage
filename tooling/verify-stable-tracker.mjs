import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const pin = JSON.parse(readFileSync('governance/stable-tracker/pin.json', 'utf8'));
for (const [path, expected] of Object.entries(pin.files)) {
  const actual = createHash('sha256').update(readFileSync(path)).digest('hex');
  if (actual !== expected) throw new Error(`Stable tracker changed: ${path}`);
}
console.log(`Stable tracker pin verified: ${Object.keys(pin.files).length} files`);
