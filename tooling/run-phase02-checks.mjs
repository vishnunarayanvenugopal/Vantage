import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { inputsFingerprint } from './phase02-inputs.mjs';
const inputDigest=inputsFingerprint(),commands=[];
for(const [script,label] of [['test','tests'],['build','build'],['lint','lint'],['typecheck','typecheck'],['demo:health','health-regression']]){
  const start=Date.now(),result=spawnSync('pnpm',['run',script],{encoding:'utf8',timeout:120000});
  const log=`evidence/phase-0.2/${label}.log`;
  writeFileSync(log,`${result.stdout??''}${result.stderr??''}`);
  commands.push({command:`pnpm ${script}`,exitCode:result.status,elapsedMs:Date.now()-start,log,error:result.error?.message??null});
  console.log(`${script}: exit=${result.status}`);
}
if(inputDigest!==inputsFingerprint())throw new Error('inputs changed during checks');
const receipt={generatedAt:new Date().toISOString(),inputDigest,commands};
writeFileSync('evidence/phase-0.2/local-checks.json',JSON.stringify(receipt,null,2)+'\n');
if(commands.some(c=>c.exitCode!==0))process.exitCode=1;
