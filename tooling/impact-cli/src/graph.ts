import ts from 'typescript';
import { posix } from 'node:path';
import type { Snapshot } from './snapshot.js';
export interface Edge {from:string;to:string;type:string;evidence:string}
export interface ManifestInfo {id:string;file:string;versionExpression:string;provides:string[];requires:string[];dependencies:{module:string;range:string}[];reads:string[];writes:string[]}
export interface ImpactGraph {nodes:string[];edges:Edge[];manifests:ManifestInfo[];unknowns:string[];tests:string[]}
export interface TestMap {version:string;suites:{file:string;capabilities:string[];mandatory:boolean}[];events:{producer:string;consumer:string;name:string}[];sharedRuntimeFiles:string[];policyFiles:string[];schemaFiles:string[];fullSuitePrefixes:string[];fullSuiteFiles:string[];alwaysRunSecurity:boolean;cacheLifetimeMs:number;runtimeImports?:{file:string;specifier:string;boundary:string}[]}
function literal(node:ts.Node|undefined):unknown {
  if(!node)throw new Error('missing literal');
  if(ts.isStringLiteralLike(node))return node.text;
  if(ts.isArrayLiteralExpression(node))return node.elements.map(literal);
  if(ts.isObjectLiteralExpression(node))return Object.fromEntries(node.properties.map(p=>{
    if(!ts.isPropertyAssignment(p)||!p.name||!(ts.isIdentifier(p.name)||ts.isStringLiteral(p.name)))throw new Error('dynamic manifest property');return [p.name.text,literal(p.initializer)];
  }));
  throw new Error('nonliteral manifest argument');
}
export function buildGraph(value:Snapshot,map:TestMap):ImpactGraph {
  const edges:Edge[]=[],nodes=new Set<string>(),unknowns=[...value.unknowns],manifests:ManifestInfo[]=[],files=Object.keys(value.files),workspace=new Map<string,{name:string;entry:string}>();
  const add=(from:string,to:string,type:string,evidence:string)=>{nodes.add(from);nodes.add(to);edges.push({from,to,type,evidence});};
  const sources=new Map<string,ts.SourceFile>();
  for(const file of files){nodes.add(`file:${file}`);if(file.endsWith('/package.json')&&/^(packages|apps)\//.test(file)){
    try{const p=JSON.parse(value.files[file]!) as {name:string;exports?:string};const root=posix.dirname(file);workspace.set(p.name,{name:root,entry:posix.join(root,p.exports??'src/index.ts')});}catch{unknowns.push(`unreadable package manifest: ${file}`);}
  }}
  const external=new Set<string>(['vitest']);
  for(const file of files.filter(f=>f==='package.json'||f.endsWith('/package.json'))){try{const p=JSON.parse(value.files[file]!);for(const group of ['dependencies','devDependencies','peerDependencies'])for(const name of Object.keys(p[group]??{}))external.add(name);}catch{unknowns.push(`invalid dependency metadata: ${file}`);}}
  const owner=(file:string)=>[...workspace.values()].find(p=>file.startsWith(p.name+'/'))?.name;
  const resolveImport=(file:string,specifier:string):{node:string;type:string}|undefined=>{
    const boundary=map.runtimeImports?.find(entry=>entry.file===file&&entry.specifier===specifier);if(boundary)return {node:`execution-boundary:${boundary.boundary}`,type:'ISOLATED_EXECUTABLE_IMPORT'};
    if(specifier.startsWith('.')){
      const path=posix.normalize(posix.join(posix.dirname(file),specifier));
      for(const candidate of [path,path.replace(/\.js$/,'.ts'),`${path}.ts`,`${path}/index.ts`])if(candidate in value.files)return {node:`file:${candidate}`,type:'IMPORTS'};
      unknowns.push(`unresolved local import ${specifier} in ${file}`);return undefined;
    }
    if(specifier.startsWith('@life-os/')){
      const pkg=workspace.get(specifier);if(pkg&&pkg.entry in value.files)return {node:`file:${pkg.entry}`,type:'IMPORTS'};
      unknowns.push(`unresolved workspace import ${specifier} in ${file}`);
    }
    if(!specifier.startsWith('node:')&&!specifier.startsWith('@life-os/')){const name=specifier.startsWith('@')?specifier.split('/').slice(0,2).join('/'):specifier.split('/')[0]!;if(!external.has(name))unknowns.push(`undeclared external import ${specifier} in ${file}`);}
    return undefined; // External packages are bound by the lockfile and its full-suite trigger.
  };
  for(const file of files.filter(f=>/\.(?:[cm]?[jt]s|tsx)$/.test(f))){
    const ast=ts.createSourceFile(file,value.files[file]!,ts.ScriptTarget.Latest,true,file.endsWith('.tsx')?ts.ScriptKind.TSX:ts.ScriptKind.TS);sources.set(file,ast);
    const diagnostics=(ast as ts.SourceFile&{parseDiagnostics?:readonly ts.Diagnostic[]}).parseDiagnostics;
    if(diagnostics?.length)unknowns.push(`parse uncertainty: ${file}`);
    const root=owner(file);if(root)add(`workspace:${root}`,`file:${file}`,'OWNS_SOURCE',file);
    const scan=(node:ts.Node):void=>{
      if((ts.isImportDeclaration(node)||ts.isExportDeclaration(node))&&node.moduleSpecifier&&ts.isStringLiteralLike(node.moduleSpecifier)){
        const target=resolveImport(file,node.moduleSpecifier.text);if(target)add(`file:${file}`,target.node,target.type,`${file}:${ast.getLineAndCharacterOfPosition(node.pos).line+1}`);
      }
      if(ts.isCallExpression(node)&&(node.expression.kind===ts.SyntaxKind.ImportKeyword||(ts.isIdentifier(node.expression)&&node.expression.text==='require'))){
        const argument=node.arguments[0];
        if(argument&&ts.isStringLiteralLike(argument)){const target=resolveImport(file,argument.text);if(target)add(`file:${file}`,target.node,target.type,file);}else unknowns.push(`dynamic import/require in ${file}`);
      }
      if(file.startsWith('packages/lego-')&&ts.isCallExpression(node)&&ts.isIdentifier(node.expression)&&node.expression.text==='moduleManifest'){
        try{
          const args=node.arguments,id=literal(args[0]) as string,provides=literal(args[1]) as string[],requires=literal(args[2]) as string[],dependencies=literal(args[3]) as ManifestInfo['dependencies'],reads=literal(args[4]) as string[],writes=literal(args[5]) as string[];
          if(typeof id!=='string'||![provides,requires,reads,writes].every(a=>Array.isArray(a)&&a.every(v=>typeof v==='string'))||!Array.isArray(dependencies)||dependencies.some(d=>typeof d.module!=='string'||typeof d.range!=='string'))throw new Error('invalid static manifest');
          if(ts.isSpreadAssignment(node.parent)||(ts.isPropertyAssignment(node.parent)&&node.parent.name.getText(ast)!=='manifest'))unknowns.push(`unsupported manifest wrapper: ${file}`);
          manifests.push({id,file,versionExpression:args[6]?.getText(ast)??"'1.0.0'",provides,requires,dependencies,reads,writes});
          add(`module:${id}`,`file:${file}`,'IMPLEMENTED_BY',file);
          for(const cap of provides)add(`capability:${cap}`,`module:${id}`,'PROVIDED_BY',file);
          for(const cap of requires)add(`module:${id}`,`capability:${cap}`,'REQUIRES',file);
          for(const dep of dependencies)add(`module:${id}`,`module:${dep.module}`,'MANIFEST_DEPENDS_ON',file);
          for(const read of reads)add(`module:${id}`,`resource:${read}`,'READS',file);
          for(const write of writes)add(`resource:${write}`,`module:${id}`,'OWNED_BY',file);
        }catch(error){unknowns.push(`unresolved manifest ${file}: ${error instanceof Error?error.message:'invalid'}`);}
      }
      ts.forEachChild(node,scan);
    };scan(ast);
  }
  const providers=new Map<string,string>();
  for(const m of manifests)for(const cap of m.provides){if(providers.has(cap))unknowns.push(`ambiguous provider: ${cap}`);providers.set(cap,m.id);}
  for(const m of manifests){
    for(const req of m.requires)if(!providers.has(req))unknowns.push(`unknown required capability: ${req}`);
    for(const dep of m.dependencies)if(!manifests.some(x=>x.id===dep.module))unknowns.push(`unknown manifest dependency: ${dep.module}`);
    for(const file of map.policyFiles)if(file in value.files)add(`module:${m.id}`,`policy:${file}:${m.id}`,'POLICY_DEPENDS_ON',file);else unknowns.push(`missing policy: ${file}`);
    for(const file of map.schemaFiles)if(file in value.files)add(`module:${m.id}`,`file:${file}`,'SCHEMA_DEPENDS_ON',file);else unknowns.push(`missing schema: ${file}`);
    for(const file of map.sharedRuntimeFiles)if(file in value.files)add(`module:${m.id}`,`file:${file}`,'USES_SHARED_RUNTIME',file);else unknowns.push(`missing runtime: ${file}`);
    const ast=sources.get(m.file)!;
    const origins=new Map<string,Set<string>>();
    const calls:ts.CallExpression[]=[];
    function visit(node:ts.Node):void{
      if(ts.isIdentifier(node)&&node.text==='broker'&&!(ts.isParameter(node.parent)&&node.parent.name===node)&&!(ts.isPropertyAccessExpression(node.parent)&&node.parent.expression===node)&&!(ts.isElementAccessExpression(node.parent)&&node.parent.expression===node))unknowns.push(`broker escapes direct call analysis in ${m.file}`);
      if((ts.isCallExpression(node)||ts.isNewExpression(node))&&ts.isIdentifier(node.expression)&&['eval','Function'].includes(node.expression.text))unknowns.push(`dynamic code in ${m.file}`);
      if(ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)&&ts.isIdentifier(node.expression.expression)&&node.expression.expression.text==='broker'&&node.expression.name.text==='call')calls.push(node);
      if(ts.isPropertyAccessExpression(node)&&ts.isIdentifier(node.expression)&&node.expression.text==='broker'&&node.name.text!=='call')unknowns.push(`unsupported broker API in ${m.file}`);
      if(ts.isPropertyAccessExpression(node)&&ts.isIdentifier(node.expression)&&node.expression.text==='broker'&&!(ts.isCallExpression(node.parent)&&node.parent.expression===node))unknowns.push(`escaped broker member in ${m.file}`);
      if(ts.isElementAccessExpression(node)&&ts.isIdentifier(node.expression)&&node.expression.text==='broker')unknowns.push(`dynamic broker member in ${m.file}`);
      ts.forEachChild(node,visit);
    }visit(ast);
    for(const call of calls){
      const arg=call.arguments[0];if(!arg||!ts.isStringLiteralLike(arg)){unknowns.push(`dynamic capability call in ${m.file}`);continue;}
      if(!m.requires.includes(arg.text))unknowns.push(`undeclared capability call ${arg.text} in ${m.file}`);
      let parent:ts.Node=call;while(ts.isAwaitExpression(parent.parent)||ts.isParenthesizedExpression(parent.parent))parent=parent.parent;
      if(ts.isVariableDeclaration(parent.parent)&&ts.isIdentifier(parent.parent.name))origins.set(parent.parent.name.text,new Set([arg.text]));
      add(`module:${m.id}`,`capability:${arg.text}`,'CALLS',m.file);
    }
    // Fixed-point propagation handles intermediary object aliases and shorthand composition inputs.
    let stable=false;
    for(let round=0;round<8;round++){
      const before=JSON.stringify([...origins].map(([name,set])=>[name,[...set].sort()]));
      const propagate=(node:ts.Node):void=>{
        if(ts.isVariableDeclaration(node)&&ts.isIdentifier(node.name)&&node.initializer){const inputs=new Set(origins.get(node.name.text));const collect=(n:ts.Node):void=>{if(ts.isIdentifier(n))for(const cap of origins.get(n.text)??[])inputs.add(cap);ts.forEachChild(n,collect);};collect(node.initializer);if(inputs.size)origins.set(node.name.text,inputs);}
        ts.forEachChild(node,propagate);
      };propagate(ast);
      if(before===JSON.stringify([...origins].map(([name,set])=>[name,[...set].sort()]))){stable=true;break;}
    }
    if(!stable)unknowns.push(`data-flow convergence uncertainty in ${m.file}`);
    for(const call of calls){const target=call.arguments[0];if(!target||!ts.isStringLiteralLike(target))continue;
      const collect=(n:ts.Node):void=>{if(ts.isIdentifier(n))for(const source of origins.get(n.text)??[])if(source!==target.text){add(`capability:${target.text}`,`capability:${source}`,'CONSUMES',`${m.file}: composed argument`);const provider=providers.get(target.text);if(provider)add(`module:${provider}`,`capability:${source}`,'CONSUMES_INPUT',m.file);};ts.forEachChild(n,collect);};for(const arg of call.arguments.slice(1))collect(arg);
    }
  }
  const tests=files.filter(f=>/^tests\/.*\.test\.ts$/.test(f)).sort();
  for(const file of tests)if(!map.suites.some(s=>s.file===file))unknowns.push(`unmapped test: ${file}`);
  for(const suite of map.suites){if(!tests.includes(suite.file))unknowns.push(`missing mapped test: ${suite.file}`);for(const cap of suite.capabilities){if(!providers.has(cap))unknowns.push(`unresolved test capability ${cap}`);add(`file:${suite.file}`,`capability:${cap}`,'TESTS',suite.file);}}
  for(const event of map.events){if(!providers.has(event.producer)||!providers.has(event.consumer))unknowns.push(`unknown event: ${event.name}`);add(`capability:${event.consumer}`,`capability:${event.producer}`,'EVENT_CONSUMES',event.name);}
  for(const file of files.filter(f=>f.startsWith('packages/lego-')&&f.endsWith('/src/index.ts')))if(!manifests.some(m=>m.file===file))unknowns.push(`missing static manifest: ${file}`);
  const owners=new Map<string,string[]>();for(const m of manifests)for(const resource of m.writes)owners.set(resource,[...(owners.get(resource)??[]),m.id]);
  for(const [resource,list] of owners)if(new Set(list).size!==1)unknowns.push(`ambiguous data owner: ${resource}`);
  return {nodes:[...nodes].sort(),edges:edges.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))),manifests,unknowns:[...new Set(unknowns)].sort(),tests};
}
