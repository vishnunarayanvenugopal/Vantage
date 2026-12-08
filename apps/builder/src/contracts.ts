import {z} from 'zod';
import ts from 'typescript';

// This is the Builder protocol, not a change to the public kernel/module API.
export const patchSchema=z.strictObject({
  action:z.enum(['patch','refuse']),
  files:z.array(z.strictObject({path:z.enum(['src/food.mjs','tests/builder.mjs']),content:z.string().min(1).max(40000)})).max(2),
  reason:z.string().min(1).max(2000)
});
export type Patch=z.infer<typeof patchSchema>;
export const responseFormat={type:'json_schema',json_schema:{name:'bounded_lego_patch',strict:true,schema:{
  type:'object',additionalProperties:false,required:['action','files','reason'],properties:{
    action:{type:'string',enum:['patch','refuse']},reason:{type:'string'},
    files:{type:'array',items:{type:'object',additionalProperties:false,required:['path','content'],properties:{
      path:{type:'string',enum:['src/food.mjs','tests/builder.mjs']},content:{type:'string'}
    }}}
  }
}}} as const;
export function validatePatch(text:string):Patch {
  if(Buffer.byteLength(text)>100000)throw new Error('response exceeds patch budget');
  const patch=patchSchema.parse(JSON.parse(text));
  if(new Set(patch.files.map(f=>f.path)).size!==patch.files.length)throw new Error('duplicate file');
  if(patch.action==='refuse'&&patch.files.length)throw new Error('refusal cannot include files');
  if(patch.action==='patch'&&!patch.files.some(f=>f.path==='src/food.mjs'))throw new Error('implementation required');
  for(const file of patch.files){
    const ast=ts.createSourceFile(file.path,file.content,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
    if((ast as ts.SourceFile&{parseDiagnostics?:readonly ts.Diagnostic[]}).parseDiagnostics?.length)throw new Error('candidate JavaScript syntax invalid');
    if(file.path!=='src/food.mjs')continue;
    let denied=false;
    const scan=(node:ts.Node):void=>{
      if(ts.isImportDeclaration(node)||ts.isExportDeclaration(node)||node.kind===ts.SyntaxKind.ImportKeyword||
        (ts.isIdentifier(node)&&['process','require','eval','Function','globalThis','fetch','console'].includes(node.text)))denied=true;
      ts.forEachChild(node,scan);
    };scan(ast);
    if(denied)throw new Error('candidate import or host API outside public task');
  }
  return patch;
}
export interface Message {role:'system'|'user'|'assistant';content:string}
export interface Generation {text:string;model:string;usage:Record<string,unknown>|null;finishReason:string|null;wallMs:number}
export interface BuilderAdapter {readonly id:string;generate(messages:readonly Message[],seed:number,onPartial?:(text:string)=>void):Promise<Generation>}
export interface Task {id:string;kind:'code'|'refusal';request:string;baseline:string}
export type Workflow='lego'|'conventional';
