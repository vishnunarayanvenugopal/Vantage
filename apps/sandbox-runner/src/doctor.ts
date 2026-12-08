import { readFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { DockerSandbox } from './docker.js';
import type { SandboxPolicy } from './types.js';
mkdirSync('.phase-0.2-runs',{recursive:true});
const root=mkdtempSync(resolve('.phase-0.2-runs/doctor-'));
try {console.log(JSON.stringify(new DockerSandbox(JSON.parse(readFileSync('governance/phase-0.2/policy.json','utf8')) as SandboxPolicy,root).doctor(),null,2));}
finally {rmSync(root,{recursive:true,force:true});}
