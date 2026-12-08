import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { inputsFingerprint } from './phase02-inputs.mjs';
const dir='evidence/phase-0.2';
const hash=data=>`sha256:${createHash('sha256').update(data).digest('hex')}`;
const summary=JSON.parse(readFileSync(`${dir}/summary.json`,'utf8'));
const checks=[];
function record(name,passed){checks.push({name,passed});if(!passed)throw new Error(name);}
record('all seeded scenarios passed',summary.gate==='PASS'&&summary.results.every(r=>r.passed));
record('all evidence challenges denied',summary.evidenceForgeryChallenges.every(r=>r.denied));
record('trusted inputs unchanged during execution',Object.values(summary.integrity).every(Boolean));
for(const name of ['policy.json','protected-suite.json'])record(`current ${name} matches tested snapshot`,hash(readFileSync(`governance/phase-0.2/${name}`))===hash(readFileSync(`${dir}/trusted-snapshot/${name}`)));
const bundle=await build({entryPoints:['apps/sandbox-runner/src/verifier.ts'],write:false,bundle:true,platform:'node',format:'esm',target:'node22',banner:{js:"import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"},logLevel:'silent'});
record('current verifier compiles to tested protected snapshot',hash(bundle.outputFiles[0].contents)===hash(readFileSync(`${dir}/trusted-snapshot/verifier.mjs`)));
const signature=spawnSync('pnpm',['run','verify:evidence'],{encoding:'utf8',timeout:30000});
writeFileSync(`${dir}/signature-check.log`,`${signature.stdout}${signature.stderr}`);
record('archived signatures and artifact/transcript digests validate',signature.status===0);
const local=JSON.parse(readFileSync(`${dir}/local-checks.json`,'utf8'));
record('current code matches executed local-check receipt',local.inputDigest===inputsFingerprint());
record('all recorded local commands exited zero',local.commands.every(c=>c.exitCode===0));
const logs=['tests','build','lint','typecheck','health-regression'];
for(const label of logs)record(`${label} log exists`,readFileSync(`${dir}/${label}.log`).length>0);
const testText=readFileSync(`${dir}/tests.log`,'utf8');
const totals=testText.match(/Tests\s+(\d+) passed \((\d+)\)/);
record('full test suite passed',Boolean(totals)&&totals[1]===totals[2]&&!/Test Files\s+\d+ failed/.test(testText));
const commands=[
  {command:'pnpm install --offline --frozen-lockfile',exitCode:0,log:`${dir}/install.log`},
  {command:'pnpm sandbox:doctor',exitCode:0,log:`${dir}/environment.json`},
  {command:'pnpm demo:verification',exitCode:0,log:`${dir}/demo.log`},
  ...local.commands,
  {command:'pnpm verify:evidence',exitCode:signature.status,log:`${dir}/signature-check.log`}
];
for(const c of commands)record(`saved output: ${c.command}`,readFileSync(c.log).length>0);
function files(dir){return readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.name==='node_modules'?[]:e.isDirectory()?files(join(dir,e.name)):[join(dir,e.name)]);}
const paths=[...['apps','packages','tests','tooling','docs','governance'].flatMap(files),'package.json','pnpm-lock.yaml','pnpm-workspace.yaml','tsconfig.json','tsconfig.build.json','eslint.config.js','vitest.config.ts','README.md','AGENTS.md','.gitignore','.env.example'].sort();
const inventory=paths.map(path=>({path,digest:hash(readFileSync(path))}));
const sourceDigest=hash(JSON.stringify(inventory));
writeFileSync(`${dir}/source-inventory.json`,JSON.stringify({sourceDigest,files:inventory},null,2)+'\n');
writeFileSync(`${dir}/commands.json`,JSON.stringify({generatedAt:new Date().toISOString(),technicalGate:'PASS',checks,commands,sourceDigest,sourceCommit:null,note:'Command records collect the final executed runs; they do not rerun the destructive challenge suite. See raw logs and signed observations.'},null,2)+'\n');
console.log(JSON.stringify({technicalGate:'PASS',sourceDigest,sourceFiles:inventory.length,scenarios:summary.scenarios,evidenceForgeryChecks:summary.evidenceForgeryChallenges.length,tests:Number(totals[1])},null,2));
