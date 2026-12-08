import {run} from '/candidate/src/lego.mjs';
let text='';for await(const chunk of process.stdin)text+=chunk;
const {task}=JSON.parse(text),inputs=[];
for(const [kind,value] of [['nan',NaN],['positive-infinity',Infinity],['negative-infinity',-Infinity]]){
 if(task==='nutrition-repair')inputs.push({name:'amount-'+kind,input:{amount:value,unit:'g',preparation:'raw'}});
 if(task==='weight-trend'){
  inputs.push({name:'weight-'+kind,input:{endDate:'2026-11-18',days:7,readings:[{date:'2026-11-18',weightKg:value}]}});
  inputs.push({name:'days-'+kind,input:{endDate:'2026-11-18',days:value,readings:[]}});
 }
 if(task==='dashboard-missing'){
  inputs.push({name:'protein-'+kind,input:{entries:[{proteinG:value,energyKcal:1,estimated:false}],weightAverageKg:null}});
  inputs.push({name:'energy-'+kind,input:{entries:[{proteinG:1,energyKcal:value,estimated:false}],weightAverageKg:null}});
  inputs.push({name:'weight-'+kind,input:{entries:[],weightAverageKg:value}});
 }
}
const results=[];
for(const {name,input} of inputs){try{const value=await run(input);results.push({name,threw:false,value});}catch{results.push({name,threw:true});}}
console.log(JSON.stringify(results));
