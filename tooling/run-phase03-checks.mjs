import {spawnSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {inputsFingerprint} from './phase02-inputs.mjs';
const inputDigest=inputsFingerprint(),commands=[];
for(const [command,args,label] of [
  ['pnpm',['run','test'],'tests'],['pnpm',['run','build'],'build'],['pnpm',['run','lint'],'lint'],
  ['pnpm',['exec','eslint','governance/phase-0.3'],'governance-lint'],['pnpm',['run','typecheck'],'typecheck'],
  ['pnpm',['run','demo:health'],'health-regression'],['pnpm',['run','verify:evidence'],'phase02-signatures']
]){
  const start=Date.now(),run=spawnSync(command,args,{encoding:'utf8',timeout:120000});
  const log=`evidence/phase-0.3/${label}.log`;writeFileSync(log,`${run.stdout??''}${run.stderr??''}`);
  commands.push({command:[command,...args].join(' '),exitCode:run.status,elapsedMs:Date.now()-start,log,error:run.error?.message??null});
  console.log(`${label}: exit=${run.status}`);
}
if(inputDigest!==inputsFingerprint())throw new Error('source changed during checks');
writeFileSync('evidence/phase-0.3/local-checks.json',JSON.stringify({generatedAt:new Date().toISOString(),inputDigest,commands},null,2));
if(commands.some(c=>c.exitCode!==0))process.exitCode=1;
