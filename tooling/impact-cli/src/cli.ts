import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { capture, fromGit, snapshot, type Snapshot } from './snapshot.js';
import { analyze } from './plan.js';
import { runTests } from './ci.js';
import { ResultCache } from './cache.js';
const args=process.argv.slice(2),option=(name:string)=>{const n=args.indexOf(name);return n<0?undefined:args[n+1];};
const root=resolve(option('--repo')??'.');
const read=(path:string):Snapshot=>{const data=JSON.parse(readFileSync(path,'utf8')) as Snapshot;const checked=snapshot(data.files,data.origin,data.unknowns);if(checked.id!==data.id)throw new Error('snapshot digest mismatch');return checked;};
if(args.includes('--capture')){
  const path=option('--capture');if(!path)throw new Error('--capture needs a path');mkdirSync(dirname(path),{recursive:true});writeFileSync(path,JSON.stringify(capture(root),null,2));
}else{
  const baseRef=option('--base'),headRef=option('--head'),baseFile=option('--base-snapshot'),headFile=option('--head-snapshot');
  let base:Snapshot,head:Snapshot;
  if(baseRef&&headRef){base=fromGit(root,baseRef);head=fromGit(root,headRef);}else if(baseFile&&headFile){base=read(baseFile);head=read(headFile);}else throw new Error('use --base <git-ref> --head <git-ref>, or --base-snapshot <json> --head-snapshot <json>; no Git history is invented');
  const report=analyze(base,head),output=option('--out')??'evidence/phase-0.3/impact-report.json';mkdirSync(dirname(output),{recursive:true});writeFileSync(output,JSON.stringify(report,null,2));
  console.log(JSON.stringify({mode:report.mode,changedFiles:report.changedFiles,impactedModules:report.impactedModules,selected:report.selectedTests.map(t=>t.file),skipped:report.skippedTests,unknowns:report.unknowns,report:output},null,2));
  if(args.includes('--run')){
    const cache=new ResultCache<Awaited<ReturnType<typeof runTests>>>(resolve('.phase-0.3-cache'));
    const result=await runTests(base,head,report,report.selectedTests.map(t=>t.file),cache,args.includes('--no-cache'));
    writeFileSync(output.replace(/\.json$/,'.run.json'),JSON.stringify(result,null,2));if(!result.passed)process.exitCode=1;
    if(args.includes('--audit-full')){const all=report.graph.nodes.filter(n=>n.startsWith('file:tests/')&&n.endsWith('.test.ts')).map(n=>n.slice(5)).sort();const full=await runTests(base,head,report,all,undefined,true);const missed=full.failedAssertions.filter(f=>!result.failedAssertions.includes(f));writeFileSync(output.replace(/\.json$/,'.audit.json'),JSON.stringify({full,missed},null,2));if(missed.length||!full.passed)process.exitCode=1;}
  }
}
