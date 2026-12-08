import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { previewHtml } from './preview.js';

const outputDirectory = resolve('output');
const outputPath = resolve(outputDirectory, 'phase2-candidate-preview.html');
mkdirSync(outputDirectory, { recursive: true });
writeFileSync(outputPath, previewHtml(), 'utf8');

process.stdout.write(
  `${JSON.stringify(
    {
      status: 'PREVIEW_READY',
      synthetic: true,
      registered: false,
      active: false,
      published: false,
      outputPath,
      next: `open ${JSON.stringify(outputPath)}`
    },
    null,
    2
  )}\n`
);
