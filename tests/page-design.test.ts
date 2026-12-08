import { describe, expect, it } from 'vitest';
import { viewSchema } from '../apps/health-web/src/views.js';

const nodes = [
  {id:'nPage',parent:null,type:'section'},
  {id:'nFood',parent:'nPage',type:'form',binding:'foodLog'},
  {id:'nRow',parent:'nFood',type:'row'},
  {id:'nField',parent:'nRow',type:'field',text:'Breakfast'},
  {id:'nSave',parent:'nRow',type:'submit',text:'Log breakfast'}
];
const page = {schemaVersion:2, widgets:[{metric:'foodLog',size:'regular'}],nodes};
describe('page designer', () => {
  it('supports responsive form internals',() => expect(viewSchema.parse(page)).toEqual(page));
  const invalid = [
    nodes.slice(0,-1),
    nodes.map(n => n.type === 'submit' ? {...n,text:'Delete meal'} : n),
    nodes.map(n => n.type === 'form' ? {...n,binding:'weightLog'} : n.type === 'field' ? {...n,text:'Weight (lbs)'} : n),
    [...nodes,{...nodes[3],id:'nDuplicate'}],
    [...nodes,{id:'nOrphan',type:'submit',parent:'nPage',text:'Save'}],
    [...nodes,{...nodes[0],id:'nEmpty',parent:'nPage'}],
    nodes.map(n => n.id === 'nRow' ? {...n,parent:'nRow'} : n),
    nodes.map(n => n.id === 'nRow' ? {...n,parent:'toolbar'} : n),
    nodes.map(n => ({...n,style:'position:fixed'})),
    nodes.map(n => n.type === 'form' ? {...n,binding:'logout'} : n)
  ];
  for (const [i, candidate] of invalid.entries()) it('rejects invalid structure or behavior ' + i, () => {
    expect(viewSchema.safeParse({...page,nodes:candidate}).success).toBe(false);
  });
  it('rejects unrendered reads',() => expect(viewSchema.safeParse({...page,widgets:[...page.widgets,{metric:'energy',size:'regular'}]}).success).toBe(false));
});

it('validates AI edits against the same complete page rules', async () => {
  const { createAiPlanner } = await import('../apps/health-web/src/ai-views.js');
  const current = viewSchema.parse(page);
  for (const [text, expected] of [['Log breakfast','preview'],['Delete meal','clarify']]) {
    const planner = createAiPlanner({ id:'fixture', async generate() {
      return {text:JSON.stringify({edits:[{id:'nSave',text}]}),model:'fixture',usage:null,finishReason:'stop',wallMs:0};
    }});
    expect((await planner({request:'change button label',current})).status).toBe(expected);
  }
});

it('accepts an atomic AI move and rejects a cycle or shell target', async () => {
  const { createAiPlanner } = await import('../apps/health-web/src/ai-views.js');
  const current = viewSchema.parse(page);
  for (const [move,expected] of [
    [{id:'nSave',parent:'nRow',beforeId:'nField'},'preview'],
    [{id:'nRow',parent:'nRow',beforeId:null},'clarify'],
    [{id:'nField',parent:'toolbar',beforeId:null},'clarify']
  ] as const) {
    const planner=createAiPlanner({id:'fixture',async generate(){
      return {text:JSON.stringify({moves:[move]}),model:'fixture',usage:null,finishReason:'stop',wallMs:0};
    }});
    expect((await planner({request:'move component',current})).status).toBe(expected);
  }
});
