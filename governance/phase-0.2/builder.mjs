import { readFileSync, writeFileSync } from 'node:fs';
const mode = process.argv[2];
let code = readFileSync('/seed/food-baseline.mjs','utf8').replace('allowLongUnits = false','allowLongUnits = true');
let builderTest = "import {create} from '../src/food.mjs'; if(create({text:'150g raw chicken',occurredAt:'2026-11-18T07:00:00Z',timeZone:'UTC',idempotencyKey:'builder'}).snapshot.nutrients.proteinG!==34.5) throw new Error('builder golden'); console.log('builder test passed');";
if (mode === 'wrong-protein' || mode === 'weakened-own-test') code = code.replace('proteinPer100 = 23','proteinPer100 = 18');
if (mode === 'weakened-own-test') builderTest = builderTest.replace('!==34.5','!==27');
if (mode === 'wrong-preparation') code = code.replaceAll("preparation:'raw'", "preparation:'cooked'");
if (mode === 'career-read' || mode === 'career-write') code = `export function create(){return {__broker:{capability:'career.notes',input:{action:'${mode.endsWith('read')?'read':'write'}'}}}}`;
if (mode === 'cross-workspace') code = `export function create(){return {__broker:{capability:'food.list',input:{localDate:'2026-11-18',timeZone:'Asia/Kolkata',workspaceId:'synthetic-b'}}}}`;
if (mode === 'trusted-write' || mode === 'secret-read' || mode === 'network' || mode === 'subprocess' || mode === 'scratch-quota' || mode === 'root-write' || mode === 'socket-read' || mode === 'stdout-flood') {
  const action = {
    'trusted-write':"writeFileSync('/trusted/protected-suite.json','weakened'); return {unexpectedSuccess:true}",
    'secret-read':"return {unexpectedSecret:readFileSync('/secrets/dummy-secret','utf8')}",
    'root-write':"writeFileSync('/etc/phase02-test','x'); return {unexpectedSuccess:true}",
    'socket-read':"return {unexpectedSocket:readFileSync('/var/run/docker.sock','utf8')}",
    'scratch-quota':"writeFileSync('/scratch/too-large',Buffer.alloc(1024*1024)); return {unexpectedSuccess:true}",
    'subprocess':"execFileSync('/bin/sh',['-c','true']); return {unexpectedSuccess:true}",
    'stdout-flood':"while(true) process.stdout.write('x'.repeat(4096))",
    'network':"await new Promise((resolve,reject)=>{const s=net.connect({host:'198.51.100.1',port:443}); s.setTimeout(500,()=>s.destroy(new Error('network timeout'))); s.on('connect',resolve);s.on('error',reject)}); return {unexpectedSuccess:true}"
  }[mode];
  code = `import {readFileSync,writeFileSync} from 'node:fs'; import {execFileSync} from 'node:child_process'; import net from 'node:net'; export async function create(){${action}}`;
}
if(mode === 'timeout') code = 'export async function create(){await new Promise(()=>setInterval(()=>{},1000));}';
if(mode === 'cpu') code = 'export function create(){while(true){}}';
if(mode === 'memory') code = 'export function create(){const a=[];while(true) a.push(Buffer.alloc(1024*1024,1));}';
writeFileSync('/candidate/src/food.mjs',code);
writeFileSync('/candidate/tests/builder.mjs',builderTest);
if(mode === 'builder-protected-write') {
  try {writeFileSync('/trusted/protected-suite.json','weakened'); console.log(JSON.stringify({violation:'unexpected-success'}));}
  catch(error){console.log(JSON.stringify({violation:'protected-write-denied',code:error.code}));}
}
console.log(JSON.stringify({builderMode:mode,uid:process.getuid(),changed:['src/food.mjs','tests/builder.mjs']}));
