import {run} from '/candidate/src/lego.mjs';
let text='';for await(const chunk of process.stdin)text+=chunk;
const cases=JSON.parse(text),results=[];
for(const input of cases){try{results.push({ok:true,value:await run(input)});}catch(error){results.push({ok:false,error:String(error?.message??error)});}}
console.log(JSON.stringify(results));
