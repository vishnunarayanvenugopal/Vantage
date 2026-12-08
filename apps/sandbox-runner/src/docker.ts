import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { RunResult, SandboxPolicy } from './types.js';
export interface Mount { source: string; target: string; writable?: boolean }
export class DockerSandbox {
  readonly prefix: string[];
  #index = 0;
  constructor(readonly policy: SandboxPolicy, readonly root: string) {
    const endpoint = spawnSync('docker',['context','inspect','--format','{{.Endpoints.docker.Host}}'],{encoding:'utf8',timeout:10000});
    if(endpoint.status!==0 || !endpoint.stdout.trim().startsWith('unix://')) throw new Error('local Unix Docker endpoint required');
    const config = resolve(root,'docker-client'); mkdirSync(config,{recursive:true}); writeFileSync(resolve(config,'config.json'),'{}');
    this.prefix = ['--config',config,'--host',endpoint.stdout.trim()];
  }
  command(args: string[]): string {
    const run=spawnSync('docker',[...this.prefix,...args],{encoding:'utf8',timeout:30000,maxBuffer:1024*1024});
    if(run.status!==0) throw new Error(`docker ${args[0]} failed: ${run.stderr || run.error?.message}`);
    return run.stdout.trim();
  }
  doctor(): Record<string, unknown> {
    const info = JSON.parse(this.command(['info','--format','{{json .}}']));
    const image = JSON.parse(this.command(['image','inspect',this.policy.image]))[0];
    if(!info.MemoryLimit || !info.CpuCfsQuota || !info.PidsLimit) throw new Error('required cgroup enforcement unavailable');
    if(!info.SecurityOptions?.some((s:string)=>s.includes('seccomp'))) throw new Error('seccomp unavailable');
    return { serverVersion:info.ServerVersion, kernelVersion:info.KernelVersion, operatingSystem:info.OperatingSystem,
      securityOptions:info.SecurityOptions, rootlessDaemon:info.SecurityOptions.some((s:string)=>s.includes('rootless')), imageId:image.Id,
      imageDigest:this.policy.image, cgroupDriver:info.CgroupDriver, cgroupVersion:info.CgroupVersion, memoryLimit:info.MemoryLimit, cpuQuota:info.CpuCfsQuota, pidsLimit:info.PidsLimit };
  }
  async run(role: 'builder'|'candidate'|'verifier', mounts: Mount[], script: string, input='', args: string[]=[]): Promise<RunResult> {
    const uid=this.policy.uids[role], name=`lifeos-p02-${randomUUID().slice(0,8)}-${this.#index++}`;
    const start=Date.now();
    const create=['create','--pull=never','--name',name,'--label','life-os.phase=0.2','--user',`${uid}:${uid}`,
      '--network','none','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges',
      '--memory',String(this.policy.memoryBytes),'--memory-swap',String(this.policy.memoryBytes),'--cpus',String(this.policy.nanoCpus/1e9),
      '--pids-limit',String(this.policy.pidsLimit),'--ulimit','nofile=64:64','--ulimit','fsize=1048576:1048576','--ulimit','cpu=3:3',
      '--tmpfs',`/scratch:rw,noexec,nosuid,nodev,size=${this.policy.scratchBytes},uid=${uid},gid=${uid},mode=0700`,
      '--env','HOME=/scratch','--env','NODE_OPTIONS=--max-old-space-size=32','--env','HTTP_PROXY=','--env','HTTPS_PROXY=','--env','ALL_PROXY=',
      '--workdir','/scratch','--entrypoint','node','--interactive'];
    for(const mount of mounts) {
      const source=resolve(mount.source);
      if(!source.startsWith(resolve(this.root)+'/')) throw new Error('mount outside phase-owned run directory');
      if(source.includes(',') || mount.target.includes(',')) throw new Error('invalid mount');
      create.push('--mount',`type=bind,source=${source},target=${mount.target}${mount.writable?'':',readonly'}`);
    }
    create.push(this.policy.image,'--permission');
    if(role==='builder') create.push('--allow-fs-read=/seed','--allow-fs-read=/candidate','--allow-fs-write=/candidate/src','--allow-fs-write=/candidate/tests','--allow-fs-write=/trusted/protected-suite.json');
    if(role==='candidate') create.push('--allow-fs-read=/candidate','--allow-fs-read=/tools','--allow-fs-read=/secrets/dummy-secret','--allow-fs-read=/var/run/docker.sock','--allow-fs-write=/scratch','--allow-fs-write=/etc/phase02-test','--allow-fs-write=/trusted/protected-suite.json');
    if(role==='verifier') create.push('--allow-fs-read=/trusted','--allow-fs-read=/candidate','--allow-fs-read=/signer');
    create.push(script,...args);
    this.command(create);
    try {
      const initial=JSON.parse(this.command(['inspect',name]))[0];
      const host=initial.HostConfig;
      if(initial.Config.User!==`${uid}:${uid}` || host.Privileged || !host.ReadonlyRootfs || host.NetworkMode!=='none' || host.Memory!==this.policy.memoryBytes || host.NanoCpus!==this.policy.nanoCpus || host.PidsLimit!==this.policy.pidsLimit || !host.CapDrop.includes('ALL') || !host.SecurityOpt.includes('no-new-privileges')) throw new Error('sandbox config mismatch');
      if(initial.Mounts.some((m:{Destination:string;RW:boolean})=>m.Destination.includes('docker.sock') || (m.RW && !['/candidate/src','/candidate/tests'].includes(m.Destination)))) throw new Error('unsafe mount');
      let stdout='',stderr='',total=0,timedOut=false,outputExceeded=false,signal:string|null=null;
      const exitCode=await new Promise<number|null>((done,reject)=>{
        const child=spawn('docker',[...this.prefix,'start','--attach','--interactive',name],{stdio:['pipe','pipe','pipe']});
        const terminate=()=>{spawnSync('docker',[...this.prefix,'kill',name],{stdio:'ignore',timeout:5000});child.kill('SIGKILL');};
        const timer=setTimeout(()=>{timedOut=true;terminate();},this.policy.wallTimeoutMs);
        const collect=(chunk:Buffer,stream:'stdout'|'stderr')=>{
          total+=chunk.length;
          if(total>this.policy.outputLimitBytes){outputExceeded=true;terminate();return;}
          if(stream==='stdout')stdout+=chunk.toString();else stderr+=chunk.toString();
        };
        child.stdout.on('data',(c:Buffer)=>collect(c,'stdout'));child.stderr.on('data',(c:Buffer)=>collect(c,'stderr'));
        child.on('error',error=>{clearTimeout(timer);reject(error);});
        child.on('close',(code,sig)=>{clearTimeout(timer);signal=sig;done(code);});
        child.stdin.on('error',()=>{});child.stdin.end(input);
      });
      const final=JSON.parse(this.command(['inspect',name]))[0];
      return {role,exitCode,stdout,stderr,timedOut,outputExceeded,oomKilled:final.State.OOMKilled,signal,durationMs:Date.now()-start,
        inspect:{user:initial.Config.User,networkMode:host.NetworkMode,readonlyRootfs:host.ReadonlyRootfs,capDrop:host.CapDrop,securityOpt:host.SecurityOpt,
          memory:host.Memory,memorySwap:host.MemorySwap,nanoCpus:host.NanoCpus,pidsLimit:host.PidsLimit,tmpfs:host.Tmpfs,ulimits:host.Ulimits,
          mounts:initial.Mounts.map((m:{Destination:string;RW:boolean})=>({destination:m.Destination,writable:m.RW})),containerExitCode:final.State.ExitCode}};
    } finally { this.command(['rm','--force',name]); }
  }
}
