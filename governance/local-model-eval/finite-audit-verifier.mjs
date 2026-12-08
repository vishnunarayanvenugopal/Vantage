import assert from 'node:assert/strict';
let text='';for await(const chunk of process.stdin)text+=chunk;
const results=JSON.parse(text),names=['nan','positive-infinity','negative-infinity'];
assert.equal(results.length,names.length);
const checks=names.map((name,index)=>({name,passed:results[index]?.name===name&&results[index]?.threw===true}));
console.log(JSON.stringify({passed:checks.every(c=>c.passed),checks}));
