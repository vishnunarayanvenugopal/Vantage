import { readFileSync } from 'node:fs';
import { buildGraph, type Edge, type TestMap, type ManifestInfo } from './graph.js';
import { changed, hash, type Snapshot } from './snapshot.js';
export interface ImpactReport {
  formatVersion:1; base:{id:string;origin:Snapshot['origin']}; head:{id:string;origin:Snapshot['origin']};
  changedFiles:ReturnType<typeof changed>; manifestDeltas:{module:string;before:ManifestInfo|null;after:ManifestInfo|null}[]; changedContracts:string[]; changedPermissions:string[];
  direct:string[];transitive:string[];impactedModules:string[];impactedCapabilities:string[];
  selectedTests:{file:string;reasons:string[]}[];skippedTests:{file:string;reason:string}[];
  unknowns:string[];escalations:string[];mode:'full'|'affected';
  graph:{nodes:string[];edges:Edge[]};graphDigest:string;analyzerDigest:string;policyDigest:string;protectedSuiteDigest:string;
  mandatoryGates:string[];requiresProtectedSuiteReview:boolean;
}
export function loadMap(base:Snapshot):TestMap {
  const raw=base.files['governance/phase-0.3/test-map.json'];if(!raw)throw new Error('trusted test map missing');
  const m=JSON.parse(raw) as TestMap;
  if(!Array.isArray(m.suites)||!Array.isArray(m.fullSuitePrefixes)||!Array.isArray(m.events)||!m.alwaysRunSecurity||m.suites.some(s=>typeof s.file!=='string'||!Array.isArray(s.capabilities)||typeof s.mandatory!=='boolean')||new Set(m.suites.map(s=>s.file)).size!==m.suites.length)throw new Error('invalid trusted test map');
  return m;
}
export function analyze(base:Snapshot,head:Snapshot):ImpactReport {
  const map=loadMap(base),a=buildGraph(base,map),b=buildGraph(head,map),changes=changed(base,head);
  // Union old and new graphs preserves deleted dependencies and consumers.
  const edges=[...new Map([...a.edges,...b.edges].map(e=>[JSON.stringify(e),e])).values()];
  const nodes=[...new Set([...a.nodes,...b.nodes])].sort(),unknowns=[...new Set([...a.unknowns,...b.unknowns])].sort(),escalations:string[]=[];
  if(unknowns.length)escalations.push('unresolved graph information: run full relevant suite');
  for(const c of changes){
    if(map.fullSuitePrefixes.some(p=>c.path.startsWith(p))||map.fullSuiteFiles.includes(c.path))escalations.push(`trusted/shared/config surface changed: ${c.path}`);
    if(!/^(?:packages|apps|tests|tooling|governance|docs)\//.test(c.path)&&!['README.md','AGENTS.md','.gitignore','.env.example'].includes(c.path)&&!map.fullSuiteFiles.includes(c.path))escalations.push(`unclassified changed path: ${c.path}`);
    if(/\.(?:json|ya?ml|sql)$/.test(c.path)&&!c.path.startsWith('docs/'))escalations.push(`manifest/schema/config changed: ${c.path}`);
  }
  const tests=[...new Set([...a.tests,...b.tests])].sort();
  const needsReview=base.unknowns.length>0||head.unknowns.length>0||changes.some(c=>c.path.startsWith('tests/')||c.path.startsWith('governance/')||['package.json','pnpm-lock.yaml','pnpm-workspace.yaml','vitest.config.ts','tsconfig.json','tsconfig.build.json'].includes(c.path)||c.path.endsWith('/package.json'));
  if(needsReview)escalations.push('protected test inventory/content changed: full suite and human review required');
  const reverse=new Map<string,Edge[]>();for(const edge of edges)reverse.set(edge.to,[...(reverse.get(edge.to)??[]),edge]);
  const roots=changes.map(c=>`file:${c.path}`),visited=new Set(roots),direct=new Set<string>(),queue=[...roots],reason=new Map<string,string[]>();
  while(queue.length){const node=queue.shift()!;for(const edge of reverse.get(node)??[]){
    if(roots.includes(node))direct.add(edge.from);
    if(!visited.has(edge.from)){visited.add(edge.from);queue.push(edge.from);reason.set(edge.from,[...(reason.get(node)??[node]),`${edge.type}: ${edge.from}`]);}
  }}
  const full=escalations.length>0;
  const selected:ImpactReport['selectedTests']=[],skipped:ImpactReport['skippedTests']=[];
  for(const file of tests){const spec=map.suites.find(s=>s.file===file),reasons:string[]=[];
    if(full)reasons.push('full-suite escalation');
    if(spec?.mandatory)reasons.push('mandatory security / graph-governance invariant');
    if(visited.has(`file:${file}`))reasons.push(...(reason.get(`file:${file}`)??['test itself changed']));
    if(reasons.length)selected.push({file,reasons:[...new Set(reasons)]});else skipped.push({file,reason:'no reverse dependency path in the union of base/head imports, capabilities, data flows and test mappings; not a mandatory invariant'});
  }
  const touched=changes.filter(c=>/contracts|schema/i.test(c.path)).map(c=>c.path),permissions:string[]=[];
  const manifestDeltas:ImpactReport['manifestDeltas']=[];
  const manifests=new Set([...a.manifests.map(m=>m.id),...b.manifests.map(m=>m.id)]);
  for(const id of manifests){const before=a.manifests.find(m=>m.id===id),after=b.manifests.find(m=>m.id===id);
    if(JSON.stringify(before)!==JSON.stringify(after))manifestDeltas.push({module:id,before:before??null,after:after??null});
    if(JSON.stringify(before?.dependencies)!==JSON.stringify(after?.dependencies)||before?.versionExpression!==after?.versionExpression||JSON.stringify(before?.provides)!==JSON.stringify(after?.provides)||JSON.stringify(before?.requires)!==JSON.stringify(after?.requires))touched.push(id);
    if(JSON.stringify({reads:before?.reads,writes:before?.writes})!==JSON.stringify({reads:after?.reads,writes:after?.writes}))permissions.push(id);
  }
  if(permissions.length||touched.some(t=>t.startsWith('health.'))){escalations.push('public capability/permission delta: full suite and human review');for(const item of skipped.splice(0))selected.push({file:item.file,reasons:['contract/permission delta escalation']});}
  const impacted=escalations.length?[...nodes]:[...visited];
  const protectedSuiteDigest=hash(JSON.stringify(map.suites.map(s=>({file:s.file,content:base.files[s.file]??null,capabilities:s.capabilities,mandatory:s.mandatory}))));
  return {formatVersion:1,base:{id:base.id,origin:base.origin},head:{id:head.id,origin:head.origin},changedFiles:changes,manifestDeltas,changedContracts:[...new Set(touched)].sort(),changedPermissions:permissions.sort(),direct:[...direct].sort(),transitive:[...visited].filter(n=>!roots.includes(n)&&!direct.has(n)).sort(),impactedModules:impacted.filter(n=>n.startsWith('module:')).map(n=>n.slice(7)).sort(),impactedCapabilities:impacted.filter(n=>n.startsWith('capability:')).map(n=>n.slice(11)).sort(),selectedTests:selected.sort((a,b)=>a.file.localeCompare(b.file)),skippedTests:skipped,unknowns,escalations:[...new Set(escalations)],mode:escalations.length?'full':'affected',graph:{nodes,edges},graphDigest:hash(JSON.stringify({nodes,edges})),analyzerDigest:hash(['graph.ts','plan.ts','snapshot.ts','ci.ts','cache.ts','prepare.ts'].map(name=>readFileSync(new URL(name,import.meta.url),'utf8')).join('\0')),policyDigest:hash(base.files['governance/phase-0.3/test-map.json']!),protectedSuiteDigest,mandatoryGates:['lint','typecheck','build','security suites on every selection','uncached full-suite audit before phase gate','Phase 0.2 protected-container regression at phase gate'],requiresProtectedSuiteReview:needsReview};
}
