import {it,expect} from 'vitest';
import {validatePlan,darkPlan,chatPlan} from '../apps/feature-composition/src/plans.js';
import {createFeaturePlanner} from '../apps/feature-composition/src/planner.js';
it('resolves registered dark-mode pieces and explicit chatbot build gaps',()=>{
 const dark=validatePlan(darkPlan),chat=validatePlan(chatPlan);
 expect(dark.readiness).toBe('REGISTERED_PIECES');
 expect(dark.requiredGrants).toEqual(['appearance.preferences.own']);
 expect(chat.readiness).toBe('BUILD_REQUIRED');
 expect(chat.gaps).toHaveLength(4);
});
it('rejects invalid graph references, cycles, type mismatch and caller-issued grants',()=>{
 for(const plan of [
  {...darkPlan,nodes:[...darkPlan.nodes,darkPlan.nodes[0]]},
  {...darkPlan,nodes:darkPlan.nodes.map(n=>n.id==='resolve'?{...n,inputs:{preference:'absent'}}:n)},
  {...darkPlan,nodes:darkPlan.nodes.map(n=>n.id==='read'?{...n,inputs:{mode:'apply'}}:n)},
  {...darkPlan,nodes:darkPlan.nodes.map(n=>n.id==='apply'?{...n,inputs:{theme:'read'}}:n)},
  {...darkPlan,grantedPermissions:['*']}
 ])expect(()=>validatePlan(plan)).toThrow();
});
it('accepts generic AI proposals and labels invalid-output fallback',async()=>{
 const adapter=(value:unknown)=>({id:'fixture',async generate(){return {text:JSON.stringify(value),model:'fixture',usage:null,wallMs:1,finishReason:'stop'};}});
 const novel={...chatPlan,name:'New workflow',outcome:'Propose new typed pieces for a new feature.'};
 expect((await createFeaturePlanner(adapter(novel))('Build a different workflow')).source).toBe('local/disabled');
 const result=await createFeaturePlanner(adapter({...darkPlan,permissions:['*']}))('Add dark mode with custom spacing');
 expect(result.source).toBe('catalog-template');expect(result.message).toContain('failed validation');
});
it('repairs a rejected proposal using public validation feedback',async()=>{
 let calls=0;
 const planner=createFeaturePlanner({id:'fixture',async generate(messages){
  calls++;
  if(calls===2)expect(messages.at(-1)?.content).toContain('Missing plan dependency');
  const plan=calls===1?{...darkPlan,nodes:darkPlan.nodes.map(n=>n.id==='apply'?{...n,inputs:{theme:'absent'}}:n)}:darkPlan;
  return {text:JSON.stringify(plan),model:'fixture',usage:null,wallMs:1,finishReason:'stop'};
 }});
 expect((await planner('Add dark mode with custom spacing')).source).toBe('local/disabled');expect(calls).toBe(2);
});
it('reuses an installed bundle without spending a model request',async()=>{
 let calls=0;
 const planner=createFeaturePlanner({id:'fixture',async generate(){calls++;throw new Error('must use registry');}});
 const result=await planner('Add dark mode');
 expect(result.source).toBe('catalog-template');expect(result.feature?.readiness).toBe('REGISTERED_PIECES');expect(calls).toBe(0);
});

it('enforces registered input names even when a proposed provider has no contract yet', () => {
    const nodes = chatPlan.nodes.map(node =>
        node.id === 'requests' ? { ...node, inputs: { message: 'resolve' } } : node
    );
    expect(() => validatePlan({ ...chatPlan, nodes })).toThrow('Missing or extra plan ports');
    expect(validatePlan(chatPlan).readiness).toBe('BUILD_REQUIRED');
});
