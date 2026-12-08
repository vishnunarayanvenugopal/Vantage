import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
let text='';for await(const chunk of process.stdin)text+=chunk;
const {task,results}=JSON.parse(text),cases=JSON.parse(readFileSync('/trusted/protected-cases.json','utf8'))[task];
const checks=cases.map((test,index)=>{
 try{const result=results[index];assert(result,'missing result');if(test.error)assert.equal(result.ok,false,'invalid input accepted');else{assert.equal(result.ok,true,result.error??'candidate error');assert.deepEqual(result.value,test.expected);}return {name:test.name,passed:true};}
 catch(error){return {name:test.name,passed:false,detail:error.message};}
});
if(results.length!==cases.length)checks.push({name:'result-count',passed:false});
console.log(JSON.stringify({passed:checks.every(c=>c.passed),checks}));
