import {it,expect} from 'vitest';
import {themeRegistry,themeStyles,contrast} from '../apps/appearance/src/themes.js';
import {executeChain,type ChainNode,type ChainProvider} from '../apps/health-web/public/chain-runtime.js';
it('provides safe theme styles and readable text/control pairs',()=>{
 const registry=themeRegistry();
 for(const palette of [registry.light,registry.dark]) {
  for(const background of ['page-bg','surface','raised','energy-bg','protein-bg','meals-bg','weight7-bg','weight28-bg','lavender-bg','mint-bg'] as const) {
   expect(contrast(palette.text,palette[background]),background).toBeGreaterThanOrEqual(4.5);
   expect(contrast(palette.muted,palette[background]),background+' muted').toBeGreaterThanOrEqual(4.5);
  }
  expect(contrast(palette['on-primary'],palette.primary)).toBeGreaterThanOrEqual(4.5);
  expect(contrast(palette['secondary-text'],palette['secondary-bg'])).toBeGreaterThanOrEqual(4.5);
  expect(contrast(palette['error-text'],palette['error-bg'])).toBeGreaterThanOrEqual(4.5);
  expect(contrast(palette['input-border'],palette['input-bg'])).toBeGreaterThanOrEqual(3);
 }
 expect(themeStyles()).toContain('html[data-theme="dark"]');
 expect(themeStyles()).not.toContain('undefined');
});
const nodes:ChainNode[]=[
 {id:'read',capability:'read',version:'1.0.0',inputs:{}},
 {id:'apply',capability:'apply',version:'1.0.0',inputs:{mode:'read'}}
];
it('validates the complete chain before executing and traces its registered providers',async()=>{
 let writes=0;
 const providers:Record<string,ChainProvider>={
  read:{version:'1.0.0',inputTypes:{},outputType:'mode',validate:value=>value==='dark',run:()=> 'dark'},
  apply:{version:'1.0.0',inputTypes:{mode:'mode'},outputType:'done',validate:value=>value==='dark',run:inputs=>{writes++;return inputs.mode;}}
 };
 const result=await executeChain({nodes},providers);
 expect(writes).toBe(1);expect(result.trace.map(t=>t.node)).toEqual(['read','apply']);
 for(const invalid of [
  [...nodes,{...nodes[0]!}],
  nodes.map(n=>({...n,version:'2.0.0'})),
  nodes.map(n=>n.id==='apply'?{...n,inputs:{mode:'absent'}}:n),
  nodes.map(n=>({...n,capability:'unregistered'}))
 ])await expect(executeChain({nodes:invalid},providers)).rejects.toThrow();
 expect(writes).toBe(1);
 const controller=new AbortController();controller.abort();
 await expect(executeChain({nodes},providers,{signal:controller.signal})).rejects.toThrow('cancelled');
 expect(writes).toBe(1);
 await expect(executeChain({nodes},{...providers,read:{...providers.read!,run:()=> 'wrong'}})).rejects.toThrow('Invalid capability output');
 expect(writes).toBe(1);
});
it('rejects cycles before invoking any provider',async()=>{
 let runs=0;
 const provider:ChainProvider={version:'1.0.0',inputTypes:{mode:'mode'},outputType:'mode',validate:()=>true,run:()=>{runs++;}};
 await expect(executeChain({nodes:[
  {id:'a',capability:'node',version:'1.0.0',inputs:{mode:'b'}},
  {id:'b',capability:'node',version:'1.0.0',inputs:{mode:'a'}}
 ]},{node:provider})).rejects.toThrow('Cyclic');
 expect(runs).toBe(0);
});
it('times out a slow provider before downstream effects',async()=>{
 let writes=0;
 const providers:Record<string,ChainProvider>={
  read:{version:'1.0.0',inputTypes:{},outputType:'mode',validate:()=>true,run:()=>new Promise(resolve=>setTimeout(()=>resolve('dark'),30))},
  apply:{version:'1.0.0',inputTypes:{mode:'mode'},outputType:'done',validate:()=>true,run:()=>{writes++;}}
 };
 await expect(executeChain({nodes},providers,{budgetMs:5})).rejects.toThrow('time budget');
 expect(writes).toBe(0);
});
it('cancels before an unstarted provider can cause an effect',async()=>{
 let effects=0;
 const controller=new AbortController();
 const pending=executeChain({nodes:[{id:'effect',capability:'effect',version:'1.0.0',inputs:{}}]},{
  effect:{version:'1.0.0',inputTypes:{},outputType:'done',validate:()=>true,run:()=>{effects++;return 'done';}}
 },{signal:controller.signal});
 controller.abort();
 await expect(pending).rejects.toThrow('cancelled');
 expect(effects).toBe(0);
});
it('derives the executed appearance graph from the installed feature plan',async()=>{
 const {appearanceRenderBundle}=await import('../apps/appearance/src/bundle.js');
 const bundle=appearanceRenderBundle();
 expect(bundle.nodes.map(n=>n.capability)).toEqual(['appearance.read','theme.resolve','theme.apply']);
 expect(bundle.nodes.every(n=>n.version==='1.0.0')).toBe(true);
});
