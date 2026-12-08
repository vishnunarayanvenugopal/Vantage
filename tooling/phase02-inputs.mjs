import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
export function inputsFingerprint(){
  function files(dir){return readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.name==='node_modules'?[]:e.isDirectory()?files(join(dir,e.name)):[join(dir,e.name)]);}
  const paths=[...['apps','packages','tests','tooling','governance'].flatMap(files),'package.json','pnpm-lock.yaml','pnpm-workspace.yaml','tsconfig.json','tsconfig.build.json','eslint.config.js','vitest.config.ts'].sort();
  const entries=paths.map(path=>({path,hash:createHash('sha256').update(readFileSync(path)).digest('hex')}));
  return `sha256:${createHash('sha256').update(JSON.stringify(entries)).digest('hex')}`;
}
