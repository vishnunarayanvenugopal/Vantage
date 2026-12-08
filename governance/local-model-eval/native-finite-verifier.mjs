import assert from 'node:assert/strict';
let text='';for await(const chunk of process.stdin)text+=chunk;
const {task,results}=JSON.parse(text);
const fields={'nutrition-repair':['amount'],'weight-trend':['weight','days'],'dashboard-missing':['protein','energy','weight']}[task];
assert(fields,'Unknown task');
const names=['nan','positive-infinity','negative-infinity'].flatMap(kind=>fields.map(field=>field+'-'+kind));
assert.equal(results.length,names.length);
const checks=names.map((name,index)=>({name,passed:results[index]?.name===name&&results[index]?.threw===true}));
console.log(JSON.stringify({passed:checks.every(c=>c.passed),checks}));
