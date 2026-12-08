import {spawnSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import {inputsFingerprint} from './phase02-inputs.mjs';
const dir='evidence/phase-0.4',inputDigest=inputsFingerprint(),commands=[];
mkdirSync(dir,{recursive:true});
for(const [command,args,label] of [
 ['pnpm',['build'],'build'],['pnpm',['lint'],'lint'],['pnpm',['typecheck'],'typecheck'],
 ['pnpm',['test'],'tests'],['pnpm',['demo:health'],'health-demo'],['pnpm',['verify:legacy'],'legacy'],
 ['pnpm',['verify:evidence'],'phase02-historical-signatures'],
 ['pnpm',['exec','tsx','tooling/verify-phase02-evidence.ts','evidence/phase-0.4/protected-regression'],'protected-regression-signatures'],
 ['pnpm',['demo:builder','--source','evidence/phase-0.4/context-followup'],'ai-replay']
]){
 const start=Date.now(),run=spawnSync(command,args,{encoding:'utf8',timeout:180000,maxBuffer:3*1024*1024});
 const log=`${dir}/${label}.log`;writeFileSync(log,`${run.stdout??''}${run.stderr??''}`);
 commands.push({command:[command,...args].join(' '),exitCode:run.status,elapsedMs:Date.now()-start,log,error:run.error?.message??null});
 console.log(`${label}: exit=${run.status}`);
}
if(inputsFingerprint()!==inputDigest)throw new Error('source changed during checks');
writeFileSync(`${dir}/local-checks.json`,JSON.stringify({generatedAt:new Date().toISOString(),inputDigest,commands},null,2)+'\n');
if(commands.some(c=>c.exitCode!==0))process.exitCode=1;
