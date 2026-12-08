import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
export interface Snapshot { id:string; files:Record<string,string>; unknowns:string[]; origin:{kind:'directory'|'git'|'synthetic';reference:string} }
export const hash=(data:string|Buffer):string=>`sha256:${createHash('sha256').update(data).digest('hex')}`;
const excluded=(path:string)=>path.split('/').some(p=>['node_modules','.git','dist','evidence','.pnpm-store','life-os-codex-handoff','output','.playwright-cli'].includes(p)||p.startsWith('.phase-'))||path.endsWith('.zip')||path.endsWith('.DS_Store')||path.endsWith('.tsbuildinfo')||(/(^|\/)\.env/.test(path)&&!path.endsWith('.env.example'))||path.split('/').some(p=>['.aws','.codex','.agents'].includes(p));
export function checkedPath(path:string):string {
  if(!path||path.includes('\\')||path.includes('\0')||path.startsWith('/')||path.split('/').includes('..')||posix.normalize(path)!==path)throw new Error('unsafe snapshot path');
  return path;
}
export function snapshot(files:Record<string,string>,origin:Snapshot['origin']={kind:'synthetic',reference:'fixture'},unknowns:string[]=[]):Snapshot {
  const clean:Record<string,string>={};let bytes=0;
  for(const path of Object.keys(files).sort()){
    checkedPath(path);if(excluded(path))continue;
    const value=files[path]!;bytes+=Buffer.byteLength(value);
    if(Buffer.byteLength(value)>1024*1024||bytes>20*1024*1024||Object.keys(clean).length>=1000)throw new Error('snapshot budget exceeded');
    clean[path]=value;
  }
  return {id:hash(JSON.stringify(clean)),files:clean,unknowns:[...unknowns].sort(),origin};
}
export function capture(root:string):Snapshot {
  const files:Record<string,string>={},unknowns:string[]=[];
  function walk(prefix:string){for(const name of readdirSync(join(root,prefix)).sort()){
    const path=prefix?`${prefix}/${name}`:name;if(excluded(path))continue;
    const stat=lstatSync(join(root,path));
    if(stat.isSymbolicLink()||(stat.isFile()&&stat.nlink>1)){unknowns.push(`unsupported link: ${path}`);continue;}
    if(stat.isDirectory())walk(path);else if(stat.isFile()){if(stat.size>1024*1024||Object.keys(files).length>=1000)throw new Error('snapshot budget exceeded');files[path]=readFileSync(join(root,path),'utf8');}else unknowns.push(`unsupported filesystem entry: ${path}`);
  }}
  walk('');return snapshot(files,{kind:'directory',reference:resolve(root)},unknowns);
}
export function git(root:string,args:string[]):string {
  const result=spawnSync('git',['-C',root,...args],{encoding:'utf8',timeout:30000,maxBuffer:22*1024*1024});
  if(result.status!==0)throw new Error(`git ${args[0]} failed: ${result.stderr}`);return result.stdout;
}
export function fromGit(root:string,ref:string):Snapshot {
  const commit=git(root,['rev-parse','--verify','--end-of-options',`${ref}^{commit}`]).trim();
  const tree=git(root,['ls-tree','-rz','--full-tree',commit]),files:Record<string,string>={},unknowns:string[]=[],blobs:{path:string;id:string}[]=[];
  for(const entry of tree.split('\0').filter(Boolean)){
    const split=entry.indexOf('\t'),header=entry.slice(0,split).split(' '),path=entry.slice(split+1);checkedPath(path);if(excluded(path))continue;
    if(!['100644','100755'].includes(header[0]!)||header[1]!=='blob'){unknowns.push(`unsupported Git mode: ${path}`);continue;}
    blobs.push({path,id:header[2]!});
  }
  const batch=spawnSync('git',['-C',root,'cat-file','--batch'],{input:blobs.map(b=>b.id).join('\n')+'\n',timeout:30000,maxBuffer:22*1024*1024});
  if(batch.status!==0)throw new Error('git batch object read failed');
  let offset=0;
  for(const blob of blobs){const end=batch.stdout.indexOf(10,offset);if(end<0)throw new Error('invalid Git batch response');const header=batch.stdout.subarray(offset,end).toString().split(' ');const size=Number(header[2]);if(header[0]!==blob.id||header[1]!=='blob'||!Number.isSafeInteger(size)||size<0||size>1024*1024)throw new Error('unsafe Git blob');offset=end+1;files[blob.path]=batch.stdout.subarray(offset,offset+size).toString('utf8');offset+=size+1;}
  return snapshot(files,{kind:'git',reference:commit},unknowns);
}
export function materialize(value:Snapshot,root:string):void {
  for(const [path,text] of Object.entries(value.files)){checkedPath(path);const full=join(root,path);mkdirSync(dirname(full),{recursive:true});writeFileSync(full,text);}
}
export function changed(base:Snapshot,head:Snapshot):{path:string;status:'added'|'modified'|'deleted'}[]{
  return [...new Set([...Object.keys(base.files),...Object.keys(head.files)])].sort().filter(path=>base.files[path]!==head.files[path]).map(path=>({path,status:!(path in base.files)?'added':!(path in head.files)?'deleted':'modified'}));
}
