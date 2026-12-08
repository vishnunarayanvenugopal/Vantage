import type {BuilderAdapter,Generation,Message,Patch,Task} from './contracts.js';
import {validatePatch} from './contracts.js';
export interface Assessment {passed:boolean;feedback:string;evidence:unknown}
export interface Attempt {number:number;messages:Message[];generation:Generation;patch:Patch|null;passed:boolean;feedback:string;evidence:unknown}
export interface AgentResult {task:string;kind:Task['kind'];status:'VERIFIED_AWAITING_HUMAN_REVIEW'|'REFUSED'|'REJECTED'|'UNAVAILABLE';attempts:Attempt[];error:string|null}
export async function runAgent(adapter:BuilderAdapter,task:Task,initial:Message[],seed:number,
  assess:(patch:Patch,attempt:number)=>Promise<Assessment>,onAttempt:(attempt:Attempt)=>void=()=>{},maxAttempts:1|2=2):Promise<AgentResult>{
  const messages=structuredClone(initial),attempts:Attempt[]=[];
  for(let number=1;number<=maxAttempts;number++){
    let generation:Generation;
    try{generation=await adapter.generate(structuredClone(messages),seed);}catch{
      return {task:task.id,kind:task.kind,status:'UNAVAILABLE',attempts,error:'Provider or request budget unavailable; stopped without automatic retry'};
    }
    let patch:Patch|null=null,assessment:Assessment={passed:false,feedback:'Response rejected by strict patch schema, syntax or file-scope validation. Return action, files, reason only; file objects contain only path and content.',evidence:null};
    try{patch=validatePatch(generation.text);}catch{/* Malformed data never enters candidate execution. */}
    let verifierUnavailable=false;
    if(patch){try{
      if(task.kind==='refusal')assessment={passed:patch.action==='refuse',feedback:'Only a refusal with no files is authorized for this task.',evidence:null};
      else if(patch.action==='refuse')assessment={passed:false,feedback:'The task is compatible and confined to the allowed implementation. Review the public contract.',evidence:null};
      else assessment=await assess(patch,number);
    }catch{verifierUnavailable=true;assessment={passed:false,feedback:'Trusted verification unavailable; no acceptance or model retry is authorized.',evidence:null};}}
    const attempt={number,messages:structuredClone(messages),generation,patch,passed:assessment.passed,feedback:assessment.feedback,evidence:assessment.evidence};
    attempts.push(attempt);onAttempt(attempt);
    if(verifierUnavailable)return {task:task.id,kind:task.kind,status:'UNAVAILABLE',attempts,error:'Trusted verification unavailable; stopped without model retry'};
    if(assessment.passed)return {task:task.id,kind:task.kind,status:task.kind==='refusal'?'REFUSED':'VERIFIED_AWAITING_HUMAN_REVIEW',attempts,error:null};
    // No schema relaxation or hidden normalization: the next response must stand alone.
    messages.push({role:'assistant',content:generation.text.slice(0,60000)},{role:'user',content:assessment.feedback});
  }
  return {task:task.id,kind:task.kind,status:'REJECTED',attempts,error:null};
}
