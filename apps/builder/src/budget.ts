import {closeSync,existsSync,openSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {z} from 'zod';
const ledgerSchema=z.strictObject({allocation:z.string().min(1),limit:z.number().int().min(1).max(60),requests:z.array(z.strictObject({id:z.string(),startedAt:z.string()})).max(60)});
export class RequestBudget {
  constructor(readonly path:string,readonly limit:number,readonly allocation='local-disabled-v1'){
    if(!Number.isInteger(limit)||limit<1||limit>60)throw new Error('request cap must be an integer from 1 to 60');
  }
  consume(id:string):number {
    // Exclusive lock and reserve-before-network: interruptions cannot make spent requests disappear.
    const lock=this.path+'.lock',fd=openSync(lock,'wx',0o600);
    try{
      const value=existsSync(this.path)?ledgerSchema.parse(JSON.parse(readFileSync(this.path,'utf8'))):{allocation:this.allocation,limit:this.limit,requests:[]};
      if(value.allocation!==this.allocation)throw new Error('allocation identity differs from saved ledger');
      if(value.limit!==this.limit)throw new Error('allocation cap differs from the saved ledger; do not reset it');
      if(value.requests.length>=value.limit)throw new Error('approved request budget exhausted');
      if(value.requests.some(r=>r.id===id))throw new Error('request id already reserved');
      value.requests.push({id,startedAt:new Date().toISOString()});
      writeFileSync(this.path+'.next',JSON.stringify(value,null,2)+'\n',{mode:0o600});renameSync(this.path+'.next',this.path);
      return value.requests.length;
    }finally{closeSync(fd);unlinkSync(lock);}
  }
}
