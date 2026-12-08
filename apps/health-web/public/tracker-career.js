import {element,metricCard,feedback,emptyState} from './tracker-ui.js';
const {localStorage,confirm}=globalThis;
const $=id=>document.getElementById(id),key='life-os-synthetic-career-v1',today=new Date().toLocaleDateString('en-CA');
const sample=()=>({records:[{id:crypto.randomUUID(),date:today,area:'skills',title:'Practice system design',status:'In progress',next:'Draw one service boundary',source:'synthetic'},{id:crypto.randomUUID(),date:today,area:'projects',title:'Vantage evidence',status:'In progress',next:'Review one user flow',source:'synthetic'},{id:crypto.randomUUID(),date:today,area:'opportunities',title:'Explore SDET growth paths',status:'Planned',next:'Compare two roles',source:'synthetic'}]});
let data, persistence;
function read(){try{const saved=JSON.parse(localStorage.getItem(key));if(Array.isArray(saved?.records))return saved;}catch{/* Fall back to synthetic examples. */}return sample();}
let onCareerChange=()=>{},tab='skills';
function action(label,handler){const node=element('button',label,'quiet');node.type='button';node.onclick=handler;return node;}
async function save(message, targetId, dialogId) {
  const dialog = dialogId ? $(dialogId) : null;
  const page = $('page-career');
  try {
    if (persistence) {
      page.inert = true;
      if (dialog) dialog.inert = true;
      data = await persistence.save(data);
    } else localStorage.setItem(key, JSON.stringify(data));
    dialog?.close();
    render();
    onCareerChange();
    feedback(message, targetId ? document.querySelector(`[data-record-id="${targetId}"]`) : page);
  } catch (error) {
    if (persistence) data = persistence.current();
    render();
    if (dialog?.open) dialog.querySelector('[role="alert"]').textContent = error.message;
    else feedback(error.message, page);
  } finally {
    page.inert = false;
    if (dialog) dialog.inert = false;
  }
}
function open(record){const form=$('career-form');form.reset();for(const [name,value] of Object.entries(record??{}))if(form.elements.namedItem(name))form.elements[name].value=value;form.elements.id.value=record?.id??'';form.elements.date.value=record?.date??today;form.elements.area.value=record?.area??tab;$('career-error').textContent='';$('career-dialog').showModal();}
function selectTab(next){tab=next;document.querySelectorAll('[data-career-tab]').forEach(node=>node.dataset.careerTab===tab ? node.setAttribute('aria-current','page') : node.removeAttribute('aria-current'));render();}
function render(){
 const body=$('career-rows');body.replaceChildren();const records=data.records.filter(record=>record.area===tab).sort((a,b)=>b.date.localeCompare(a.date));
 for(const record of records){const tr=document.createElement('tr');tr.dataset.recordId=record.id;[['Date',record.date],['Area',record.area],['Record',record.title],['Progress',record.status],['Next action',record.next||'—']].forEach(([label,value])=>{const td=element('td',value);td.dataset.label=label;tr.append(td);});const actions=element('td');actions.dataset.label='Actions';actions.className='row-actions';actions.append(action('Edit',()=>open(record)),action('Delete',()=>{if(confirm('Delete this career record?')){data.records=data.records.filter(row=>row.id!==record.id);save('Career record deleted.');}}));tr.append(actions);tr.ondblclick=event=>{if(!event.target.closest('button'))open(record);};body.append(tr);}
 if(!records.length)emptyState(body,'No records in this table. Add one useful next step.','Add record',()=>open());
 const done=data.records.filter(record=>record.status==='Done').length,active=data.records.filter(record=>record.status==='In progress').length,cards=$('career-cards');cards.replaceChildren();
 metricCard(cards,{id:'career-active',domain:'career',label:'Active records',value:String(active),note:'Across skills, projects and opportunities',action:()=>{selectTab('projects');globalThis.location.hash='career';}});
 metricCard(cards,{id:'career-done',domain:'career',label:'Completed evidence',value:String(done),note:'Kept even after a break',action:()=>{selectTab('projects');globalThis.location.hash='career';}});
 metricCard(cards,{id:'career-areas',domain:'career',label:'Areas in view',value:'3',note:'Skills · projects · opportunities'});
 const next=data.records.find(record=>record.status==='In progress'&&record.next);$('career-next').textContent=next?`${next.next} · ${next.title}`:'Choose one small action when you are ready.';$('overview-career').textContent=`${active} active career records and ${done} completed. Next: ${next?.next??'choose one small action'}.`;
}
export function initCareer(onChange, storage){persistence=storage;data=storage?storage.initial:read();onCareerChange=onChange;document.querySelectorAll('[data-career-tab]').forEach(node=>node.onclick=()=>selectTab(node.dataset.careerTab));$('career-add').onclick=()=>open();$('career-form').onsubmit=event=>{event.preventDefault();const fields=Object.fromEntries(new FormData(event.target));if(!fields.title.trim()){$('career-error').textContent='Add a record title.';return;}const record={id:fields.id||crypto.randomUUID(),date:fields.date,area:fields.area,title:fields.title.trim(),status:fields.status,next:fields.next.trim(),source:'manual'};data.records=data.records.filter(row=>row.id!==record.id);data.records.push(record);void save('Career record saved.',record.id,'career-dialog');};render();return {render,summary:()=>({active:data.records.filter(record=>record.status==='In progress').length,done:data.records.filter(record=>record.status==='Done').length}),openTab:selectTab};}
