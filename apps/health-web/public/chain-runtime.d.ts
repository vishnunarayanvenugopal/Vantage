export interface ChainNode { id:string; capability:string; version:string; inputs:Record<string,string> }
export interface ChainProvider {
 version:string; inputTypes:Record<string,string>; outputType:string;
 validate(value:unknown):boolean;
 run(inputs:Record<string,unknown>,signal?:AbortSignal):unknown|Promise<unknown>;
}
export function executeChain(plan:{nodes:ChainNode[]},providers:Record<string,ChainProvider>,options?:{signal?:AbortSignal;budgetMs?:number}):Promise<{outputs:Record<string,unknown>;trace:{node:string;capability:string;version:string;elapsedMs:number}[]}>;
