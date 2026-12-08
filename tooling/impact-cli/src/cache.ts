import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hash } from './snapshot.js';
export interface CacheInputs {artifact:string;inputs:string;dependencies:string;suite:string;environment:string;policy:string;analyzer:string}
export function cacheKey(inputs:CacheInputs):string{return hash(JSON.stringify(Object.fromEntries(Object.entries(inputs).sort(([a],[b])=>a.localeCompare(b)))));}
export class ResultCache<T extends {passed:boolean}> {
  #privateKey:string;#publicKey:string;
  constructor(private readonly dir:string,private readonly lifetimeMs=300000){
    mkdirSync(dir,{recursive:true,mode:0o700});const path=join(dir,'signer.json');
    if(existsSync(path)){const key=JSON.parse(readFileSync(path,'utf8'));this.#privateKey=key.privateKey;this.#publicKey=key.publicKey;}
    else{const key=generateKeyPairSync('ed25519',{publicKeyEncoding:{format:'pem',type:'spki'},privateKeyEncoding:{format:'pem',type:'pkcs8'}});this.#privateKey=key.privateKey;this.#publicKey=key.publicKey;writeFileSync(path,JSON.stringify(key),{mode:0o600});}
  }
  get(inputs:CacheInputs,now=Date.now()):T|undefined {
    try{const key=cacheKey(inputs),record=JSON.parse(readFileSync(join(this.dir,key.slice(7)+'.json'),'utf8')) as {payload:{key:string;createdAt:number;expiresAt:number;result:T};signature:string};
      if(!verify(null,Buffer.from(JSON.stringify(record.payload)),this.#publicKey,Buffer.from(record.signature,'base64'))||record.payload.key!==key||record.payload.createdAt>now||record.payload.expiresAt<=now||!record.payload.result.passed)return;
      return structuredClone(record.payload.result);
    }catch{return;}
  }
  put(inputs:CacheInputs,result:T,now=Date.now()):void {
    if(!result.passed)return;
    const key=cacheKey(inputs),payload={key,createdAt:now,expiresAt:now+this.lifetimeMs,result};
    writeFileSync(join(this.dir,key.slice(7)+'.json'),JSON.stringify({payload,signature:sign(null,Buffer.from(JSON.stringify(payload)),this.#privateKey).toString('base64')}),{mode:0o600});
  }
}
