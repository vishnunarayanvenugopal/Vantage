import {readFileSync} from 'node:fs';
import {transform} from 'esbuild';
import {it,expect} from 'vitest';
it('ships a stylesheet that parses as CSS without warnings',async()=>{
 for (const path of ['apps/health-web/public/styles.css','apps/health-web/public/adaptive-studio.css']) {
  const source=readFileSync(path,'utf8');
  const result=await transform(source,{loader:'css',logLevel:'silent'});
  expect(result.warnings).toEqual([]);
  expect(result.code.length).toBeGreaterThan(1000);
 }
});

it('ships parseable Adaptive Studio browser code without inline scripts',async()=>{
 const html=readFileSync('apps/health-web/public/adaptive-studio.html','utf8');
 expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
 const result=await transform(readFileSync('apps/health-web/public/adaptive-studio.js','utf8'),{loader:'js'});
 expect(result.warnings).toEqual([]);
});
