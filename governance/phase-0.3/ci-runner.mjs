import {readFileSync,writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
let input='';for await(const chunk of process.stdin)input+=chunk;
const paths=JSON.parse(input);
if(!Array.isArray(paths)||!paths.length||paths.some(p=>typeof p!=='string'||!/^tests\/[a-zA-Z0-9./_-]+\.test\.ts$/.test(p)||p.includes('..')))throw new Error('invalid selected test list');
writeFileSync('/scratch/vitest.config.mjs',`export default {root:'/workspace',cacheDir:'/scratch/vite',test:{include:['tests/**/*.test.ts'],fileParallelism:false,maxWorkers:1}};`);
const run=spawnSync(process.execPath,['node_modules/vitest/vitest.mjs','run','--config','/scratch/vitest.config.mjs','--reporter=json','--outputFile=/scratch/results.json',...paths],{cwd:'/workspace',encoding:'utf8',timeout:45000,maxBuffer:1024*1024});
let result;try{result=JSON.parse(readFileSync('/scratch/results.json','utf8'));}catch{result=null;}
console.log(JSON.stringify({exitCode:run.status,stdout:run.stdout,stderr:run.stderr,result}));
