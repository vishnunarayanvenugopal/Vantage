import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { capture, hash, type Snapshot } from './snapshot.js';
import { DockerSandbox } from '../../../apps/sandbox-runner/src/docker.js';
import type { SandboxPolicy } from '../../../apps/sandbox-runner/src/types.js';
export function imageContext(value:Snapshot):{files:string[];dockerfile:string;digest:string}{
  const policy=JSON.parse(value.files['governance/phase-0.2/policy.json']!) as SandboxPolicy;
  const files=Object.keys(value.files).filter(f=>f==='package.json'||f==='pnpm-lock.yaml'||f==='pnpm-workspace.yaml'||/^(packages|apps)\/[^/]+\/package\.json$/.test(f));
  const dockerfile=`FROM ${policy.image}\nRUN npm install --global --ignore-scripts pnpm@11.25.0\nWORKDIR /workspace\nCOPY . .\nRUN pnpm install --frozen-lockfile\nRUN mkdir -p /trusted && mv ci-runner.mjs /trusted/runner.mjs\nUSER 10004:10004\n`;
  return {files,dockerfile,digest:hash(JSON.stringify(files.map(f=>[f,value.files[f]]))+dockerfile+value.files['governance/phase-0.3/ci-runner.mjs'])};
}
export async function prepareImage():Promise<{image:string;contextDigest:string;environment:Record<string,unknown>}> {
  mkdirSync('.phase-0.3-runs',{recursive:true});const root=mkdtempSync(resolve('.phase-0.3-runs/image-'));
  try{
    const policy=JSON.parse(readFileSync('governance/phase-0.2/policy.json','utf8')) as SandboxPolicy;
    const docker=new DockerSandbox(policy,root),environment=docker.doctor(),source=capture(process.cwd());
    const context=join(root,'context');mkdirSync(context);
    const {files,dockerfile,digest:contextDigest}=imageContext(source);
    for(const path of files){const full=join(context,path);mkdirSync(dirname(full),{recursive:true});writeFileSync(full,source.files[path]!);}
    writeFileSync(join(context,'ci-runner.mjs'),readFileSync('governance/phase-0.3/ci-runner.mjs'));
    writeFileSync(join(context,'Dockerfile'),dockerfile);
    const tag=`life-os-phase03-ci:${contextDigest.slice(7,23)}`;
    const found=spawnSync('docker',[...docker.prefix,'image','inspect',tag],{encoding:'utf8',timeout:10000});
    if(found.status!==0){
      const build=spawnSync('docker',[...docker.prefix,'build','--tag',tag,context],{encoding:'utf8',timeout:240000,maxBuffer:4*1024*1024});
      mkdirSync('evidence/phase-0.3',{recursive:true});writeFileSync('evidence/phase-0.3/image-build.log',`${build.stdout}${build.stderr}`);
      if(build.status!==0)throw new Error(`trusted image build failed: ${build.stderr}`);
    }
    const image=JSON.parse(docker.command(['image','inspect',tag]))[0].Id as string;
    const result={image,contextDigest,environment};mkdirSync('evidence/phase-0.3',{recursive:true});writeFileSync('evidence/phase-0.3/ci-image.json',JSON.stringify(result,null,2));return result;
  }finally{rmSync(root,{recursive:true,force:true});}
}
if(process.argv[1]?.endsWith('/prepare.ts'))console.log(JSON.stringify(await prepareImage(),null,2));
