import {run} from '/candidate/src/lego.mjs';
const inputs=[
 {name:'nan',amount:Number.NaN},
 {name:'positive-infinity',amount:Number.POSITIVE_INFINITY},
 {name:'negative-infinity',amount:Number.NEGATIVE_INFINITY}
];
const results=[];
for(const input of inputs){
 try{const value=await run({amount:input.amount,unit:'g',preparation:'raw'});results.push({name:input.name,threw:false,value});}
 catch{results.push({name:input.name,threw:true});}
}
console.log(JSON.stringify(results));
