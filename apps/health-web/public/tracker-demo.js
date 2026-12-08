const {localStorage,confirm}=globalThis;
const $=id=>document.getElementById(id);
const pages=['dashboard','weight','food','routine','finance','career'];
let activeDashboardView='overview';
let activePage='dashboard';
function selectPage(page){
 if(!pages.includes(page))page='dashboard';
 activePage=page;
 for(const name of pages)$('page-'+name).hidden=page!==name;
 const navigationPage=['weight','food','routine'].includes(page)?'weight':page;
 document.querySelectorAll('[data-page]').forEach(link=>{if(link.dataset.page===navigationPage)link.setAttribute('aria-current','page');else link.removeAttribute('aria-current');});
 for(const name of ['overview','health','finance','career']){const section=$('dashboard-'+name);if(section)section.hidden=page!=='dashboard'||name!==activeDashboardView;}
}
const mainNavigation=document.querySelector('.journal-bar nav');
mainNavigation.querySelector('[data-page="dashboard"]').textContent='Overview';
mainNavigation.querySelector('[data-page="weight"]').textContent='Health';
mainNavigation.querySelector('[data-page="food"]').hidden=true;
mainNavigation.querySelector('[data-page="routine"]').hidden=true;
for(const [page,current] of [['weight','weight'],['food','food'],['routine','routine']]){
 const nav=document.createElement('nav');nav.className='domain-tabs health-tabs';nav.setAttribute('aria-label','Health tables');
 for(const [target,label] of [['weight','Weight & energy'],['food','Food & water'],['routine','Medicine & supplements']]){const link=document.createElement('a');link.href='#'+target;link.textContent=label;if(target===current)link.setAttribute('aria-current','page');nav.append(link);}
 $('page-'+page).prepend(nav);$('page-'+page).classList.add('domain-page','domain-health');
}
$('page-finance').classList.add('domain-page','domain-finance');
$('page-career').classList.add('domain-page','domain-career');
document.querySelector('[data-dashboard="overview"]').textContent='All';
document.querySelectorAll('[data-page]').forEach(link=>link.addEventListener('click',event=>{
 event.preventDefault();
 globalThis.history.pushState(null,'','#'+link.dataset.page);
 selectPage(link.dataset.page);
 globalThis.scrollTo(0,0);
}));
globalThis.addEventListener('popstate',()=>selectPage(globalThis.location.hash.slice(1)));
globalThis.addEventListener('hashchange',()=>{selectPage(globalThis.location.hash.slice(1));globalThis.scrollTo(0,0);});
selectPage(globalThis.location.hash.slice(1));
async function initializeJournal(){
 let math;
 try{math=await import('./tracker-math.js');}
 catch{$('app-loading').textContent='This preview server is out of date: the calculation module could not load. Restart pnpm web:tracker-demo, then reload. Menus still work; your browser records are preserved.';return;}
 const {catalog,nutrients,foodRecord,dailyRows,observedMean,windowSummary,profileTargets,round,shiftDay}=math;
const importedCatalog=await fetch('./food-catalog.json').then(response=>{
 if(!response.ok)throw Error('Food catalogue unavailable');
 return response.json();
});
const historicalTotals=await fetch('./food-historical-totals.json').then(response=>{
 if(!response.ok)throw Error('Historical food totals unavailable');
 return response.json();
});
const historicalByName=new Map(historicalTotals.rows.map(row=>[row.name,row.historicalTotals]));
for(const entry of importedCatalog.rows.filter(row=>row.status==='reference')){
 const ref=entry.reference;
 catalog[entry.id]={name:entry.name,category:'Reference food',base:ref.amount,unit:ref.unit,units:[ref.unit],...ref.nutrients,source:ref.source,note:ref.note};
 const option=document.createElement('option');option.value=entry.id;option.textContent=entry.name;
 $('food').elements.food.add(option,$('food').elements.food.querySelector('option[value="label"]'));
}
const {editRow}=await import('./tracker-sheet.js');
const {drawTrend}=await import('./tracker-trends.js');
const {renderRecovery}=await import('./tracker-recovery.js');
const {drawInsights}=await import('./tracker-insights.js');
const {setupSupplementResearch}=await import('./tracker-supplement-review.js');
const {initFinance}=await import('./tracker-finance.js');
const {initCareer}=await import('./tracker-career.js');
const {metricCard,feedback,loadLayout,saveLayout,element}=await import('./tracker-ui.js');
const key='life-os-synthetic-tracker-v2';
const empty=()=>({profile:null,food:[],weight:[],energy:[],days:[],supplements:[]});
let state=empty();
try{
 const saved=JSON.parse(localStorage.getItem(key));
 if(saved&&['food','weight','energy','days','supplements'].every(k=>Array.isArray(saved[k])))state=saved;
 else {
  const old=JSON.parse(localStorage.getItem('life-os-synthetic-tracker-v1'));
  if(old&&Array.isArray(old.food)&&Array.isArray(old.water)){
   state.profile=old.profile?{...old.profile,fiber:30,gender:['Man','Woman','Non-binary','Self-described'].includes(old.profile.gender)?old.profile.gender:'Prefer not to say'}:null;
   state.food=old.food.map(r=>{const found=Object.entries(catalog).find(([,v])=>v.name===r.name);return {...r,id:crypto.randomUUID(),time:'12:00',food:found?.[0]??'label',category:found?.[1].category??'Custom',unit:r.unit==='count'?'piece':r.unit,fiber:found?found[1].fiber*r.quantity/found[1].base:null};});
   state.food.push(...old.water.map(r=>({id:crypto.randomUUID(),date:r.date,time:'12:00',food:'water',name:'Water',category:'Hydration',quantity:r.ml,unit:'ml',...foodRecord(catalog.water,r.ml,'ml')})));
   state.weight=old.weight??[];state.supplements=old.supplements??[];
  }
 }
}catch{$('status').textContent='Saved demo data could not be read. The original browser data was left untouched.';}
if(state.food.some(entry=>'cost' in entry)){
 state.food=state.food.map(entry=>Object.fromEntries(Object.entries(entry).filter(([key])=>key!=='cost')));
 try{localStorage.setItem(key,JSON.stringify(state));}catch{$('status').textContent='Browser storage could not save the cleaned journal.';}
}
if(state.columnsVersion!==3){if(state.columns?.food)state.columns.food[10]=true;if(state.columns?.weight){const old=state.columns.weight;state.columns.weight={...old,10:true,11:old[10]??true,12:true};}state.columnsVersion=3;}
for(const [id,item] of Object.entries(state.catalogOverrides??{}))catalog[id]=item;
for(const [id,item] of Object.entries(state.catalogOverrides??{})){const option=document.createElement('option');option.value=id;option.textContent=item.name;$('food').elements.food.add(option,$('food').elements.food.querySelector('option[value="label"]'));}
$('day').value=new Date().toLocaleDateString('en-CA');
const fmt=(v,suffix='')=>v==null?'—':`${round(v)}${suffix}`;
function text(tag,value,className){const el=document.createElement(tag);el.textContent=value;if(className)el.className=className;return el;}
function card(container,title,value,note){const el=document.createElement('article');el.className='card';el.append(text('span',title),text('strong',value),text('small',note));container.append(el);}
function row(container,values){const tr=document.createElement('tr');for(const v of values){const td=document.createElement('td');if(v instanceof globalThis.Node)td.append(v);else td.textContent=v;tr.append(td);}container.append(tr);return tr;}
function action(label,fn){const b=text('button',label,'quiet');b.type='button';b.addEventListener('click',fn);return b;}
function save(message='Synthetic journal updated in this browser.'){
 try{localStorage.setItem(key,JSON.stringify(state));feedback(message);}catch{feedback('Storage unavailable. Changes are temporary in this tab.');}
 render();
}

document.querySelectorAll('[data-close]').forEach(b=>b.addEventListener('click',()=>$(b.dataset.close).close()));
function formData(id){return Object.fromEntries(new FormData($(id)));}
function clearDay(date){const d=state.days.find(d=>d.date===date);if(d)d.complete=false;}
function fillProfile(){if(!state.profile)return;for(const[k,v]of Object.entries(state.profile)){const el=$('profile').elements.namedItem(k);if(el){if(el.type==='checkbox')el.checked=v;else el.value=v;}}}
$('settings-open').addEventListener('click',()=>{fillProfile();$('settings-dialog').showModal();});
$('profile').addEventListener('submit',e=>{e.preventDefault();const p=formData('profile');for(const k of ['age','height','weight','activity','loss','fiber'])p[k]=Number(p[k]);p.targetDeficit=p.targetDeficit===''?null:Number(p.targetDeficit);p.clinical=p.clinical==='on';state.profile=p;$('settings-dialog').close();save('Profile saved. Daily logging will use these settings.');});
function foodUnits(){const f=$('food').elements;const item=catalog[f.food.value];f.unit.replaceChildren();for(const value of item?.units??['serving']){const o=text('option',value);o.value=value;f.unit.append(o);}$('custom-food').hidden=Boolean(item);f.name.required=!item;for(const k of ['kcal','protein'])f[k].required=!item;previewFood();}
function parsedFood(){const f=formData('food');let item=catalog[f.food];if(!item){if(!f.name.trim()||f.kcal===''||f.protein==='')throw Error('Custom food needs a name, calories and protein per serving.');item={name:f.name.trim(),category:'Custom',unit:'serving',units:['serving'],base:1,...Object.fromEntries(nutrients.map(k=>[k,f[k]===''?null:Number(f[k])]))};if(item.carbs!=null&&item.sugar!=null&&item.sugar>item.carbs)throw Error('Sugar cannot exceed total carbohydrate.');}
 return {id:f.id||crypto.randomUUID(),date:f.date,time:f.time,food:f.food,name:item.name,category:item.category,quantity:Number(f.quantity),unit:f.unit,label:f.food==='label'?item:null,...foodRecord(item,Number(f.quantity),f.unit)};
}
function previewFood(){try{const item=parsedFood();$('food-preview').textContent=`${item.name} · ${item.quantity} ${item.unit} → ${fmt(item.kcal)} kcal · ${fmt(item.protein)} g protein · ${fmt(item.fiber)} g fiber${item.waterMl?' · '+fmt(item.waterMl)+' ml water':''}`;}catch(error){$('food-preview').textContent=error.message;}}
function openFood(entry){const form=$('food');form.reset();form.elements.id.value=entry?.id??'';form.elements.date.value=entry?.date??$('day').value;form.elements.time.value=entry?.time??new Date().toTimeString().slice(0,5);form.elements.food.value=entry?.food??'water';foodUnits();if(entry){form.elements.quantity.value=entry.quantity;form.elements.unit.value=entry.unit;if(entry.label){form.elements.name.value=entry.label.name;for(const k of nutrients)form.elements[k].value=entry.label[k]??'';}}$('food-title').textContent=entry?'Edit food or water':'Log food or water';$('food-error').textContent='';previewFood();$('food-dialog').showModal();}
$('food-open').addEventListener('click',()=>openFood());$('food').elements.food.addEventListener('change',()=>{foodUnits();$('food').elements.quantity.value=$('food').elements.unit.value==='piece'?1:250;previewFood();});$('food').addEventListener('input',previewFood);
$('food').addEventListener('submit',e=>{e.preventDefault();try{const entry=parsedFood();const previous=state.food.find(r=>r.id===entry.id);state.food=state.food.filter(r=>r.id!==entry.id);state.food.push(entry);if(previous?.category!=='Hydration'&&previous)clearDay(previous.date);if(entry.category!=='Hydration')clearDay(entry.date);$('day').value=entry.date;$('food-dialog').close();save(previous?'Entry updated.':'Entry logged.');}catch(error){$('food-error').textContent=error.message;}});
function openWeight(date=$('day').value){$('weight').reset();const f=$('weight').elements;f.date.value=date;f.kg.value=state.weight.find(r=>r.date===date)?.kg??'';const en=state.energy.find(r=>r.date===date);f.total.value=en?.total??'';f.activity.value=en?.activity??'';$('weight-error').textContent='';previewWeightBalance();$('weight-dialog').showModal();}
$('weight-open').addEventListener('click',()=>openWeight());
$('weight').elements.date.addEventListener('change',e=>{const date=e.target.value;if(!date)return;const f=$('weight').elements;f.kg.value=state.weight.find(r=>r.date===date)?.kg??'';const en=state.energy.find(r=>r.date===date);f.total.value=en?.total??'';f.activity.value=en?.activity??'';});
$('weight').addEventListener('submit',e=>{e.preventDefault();const f=formData('weight');if(f.kg===''&&f.total===''&&f.activity===''){$('weight-error').textContent='Enter at least one measurement.';return;}const total=f.total===''?null:Number(f.total),activity=f.activity===''?null:Number(f.activity);if(total!=null&&activity!=null&&activity>total){$('weight-error').textContent='Activity calories cannot exceed total calories burned.';return;}if(f.kg!==''){state.weight=state.weight.filter(r=>r.date!==f.date);state.weight.push({date:f.date,kg:Number(f.kg)});}state.energy=state.energy.filter(r=>r.date!==f.date);if(total!=null||activity!=null)state.energy.push({date:f.date,total,activity,source:'manually-recorded-total'});$('day').value=f.date;$('weight-dialog').close();save('Daily weight / energy check-in updated.');});
$('complete-day').addEventListener('change',()=>{state.days=state.days.filter(r=>r.date!==$('day').value);state.days.push({date:$('day').value,complete:$('complete-day').checked});save();});
$('all-food').addEventListener('change',render);$('day').addEventListener('change',()=>{if($('day').value)render();});
function parseIngredients(value){
 return value.trim().split('\n').map(line=>{
  const fields=line.split(',').map(v=>v.trim());const [name,amount,unit]=fields;
  if(fields.length!==3||!name||!Number.isFinite(Number(amount))||Number(amount)<0||!/^[a-zA-Z ()%]{1,32}$/.test(unit))throw Error('Use ingredient, nonnegative amount, unit per line.');
  return {name,amount:Number(amount),unit};
 });
}
$('routine-open').addEventListener('click',()=>{$('routine-dialog').showModal();});
let approvedResearch=null;
setupSupplementResearch({onApprove:review=>{approvedResearch=review;$('supplement').elements.ingredients.value=review.ingredients.map(i=>`${i.name}, ${i.amount}, ${i.unit}`).join('\n');}});
for(const field of ['research-brand','research-product'])$(field).addEventListener('input',()=>{approvedResearch=null;});
$('supplement').elements.servings.addEventListener('input',()=>{approvedResearch=null;});
$('supplement').elements.ingredients.addEventListener('input',()=>{approvedResearch=null;});
$('supplement').addEventListener('submit',e=>{e.preventDefault();const f=formData('supplement');let ingredients;try{ingredients=approvedResearch?.ingredients??parseIngredients(f.ingredients);}catch(error){$('routine-error').textContent=error.message;return;}state.supplements.push({...f,id:crypto.randomUUID(),servings:Number(f.servings),ingredients,date:$('day').value,source:approvedResearch?.source??null,reviewed:Boolean(approvedResearch)});approvedResearch=null;$('routine-dialog').close();save();});
const numberField=(key,label,column,value,min,max,step='any',required=false)=>({key,label,column,value,type:'number',min,max,step,required});
function enableCellEditing(tr,edit){
 tr.addEventListener('dblclick',event=>{
  if(!tr.dataset.editing && !event.target.closest('button,input,select,textarea'))edit();
 });
}
function editFoodCells(tr,r){
 const item=catalog[r.food]??r.label;
 if(!item){openFood(r);return;}
 const fields=[{key:'date',label:'Entry date',column:0,type:'date',value:r.date,required:true},{key:'time',label:'Entry time',column:0,type:'time',value:r.time,required:true},
 {key:'food',label:'Food item',column:2,options:r.label?['label',...Object.keys(catalog)]:Object.keys(catalog),value:r.food},
 numberField('quantity','Quantity',3,r.quantity,0.01,100000,'any',true),{key:'unit',label:'Unit',column:3,options:item.units,value:r.unit}];
 const started=editRow(tr,fields,f=>{
  const source=catalog[f.food]??r.label;
  const record={...r,...foodRecord(source,Number(f.quantity),f.unit),food:f.food,name:source.name,category:source.category,label:f.food==='label'?source:null,date:f.date,time:f.time,quantity:Number(f.quantity),unit:f.unit};
  if(r.category!=='Hydration')clearDay(r.date);
  if(record.category!=='Hydration')clearDay(record.date);
  Object.assign(r,record);$('day').value=f.date;save('Food row saved.');
 },render);
 if(!started)return;
 const picker=tr.querySelector('[aria-label="Food item"]'),units=tr.querySelector('[aria-label="Unit"]');
 picker.onchange=()=>{const source=catalog[picker.value]??r.label;units.replaceChildren(...source.units.map(u=>new globalThis.Option(u,u)));};
}
function editWeightCells(tr,r){
 editRow(tr,[numberField('kg','Weight kg',1,r.weight,30,300,0.01),numberField('activity','Activity burn kcal',6,r.activity,0,15000,1),numberField('total','Total burn kcal',8,r.burned,0,15000,1)],f=>{
  const total=f.total===''?null:Number(f.total),activity=f.activity===''?null:Number(f.activity);
  if(total!=null&&activity>total)throw Error('Activity cannot exceed total burn.');
  state.weight=state.weight.filter(w=>w.date!==r.date);
  if(f.kg!=='')state.weight.push({date:r.date,kg:Number(f.kg)});
  state.energy=state.energy.filter(w=>w.date!==r.date);
  if(total!=null||activity!=null)state.energy.push({date:r.date,total,activity,source:'manually-recorded-total'});
  save('Daily measurements saved.');
 },render);
}
function editRoutineCells(tr,r){
 const ingredients=r.ingredients.map(i=>[i.name,i.amount,i.unit].join(', ')).join('\n');
 editRow(tr,[{key:'date',label:'Intake date',column:0,value:r.date,type:'date',required:true},{key:'name',label:'Product name',column:1,value:r.name,maxLength:80,required:true},{key:'kind',label:'Product type',column:2,value:r.kind,options:['Supplement','Prescribed medicine']},numberField('servings','Servings',3,r.servings,0.1,20,0.1,true),{key:'ingredients',label:'Ingredients per serving',column:4,value:ingredients,multiline:true,required:true},{key:'percent',label:'Label daily value',column:5,value:r.percent,maxLength:500}],f=>{
  const parsed=parseIngredients(f.ingredients);
  if(!f.name.trim())throw Error('Enter a product name.');
  Object.assign(r,f,{ingredients:parsed,servings:Number(f.servings)});$('day').value=f.date;save('Intake row saved.');
 },render);
}
let inspectedDate;
let financeWorkspace,careerWorkspace;
const overviewDefaults=[
 {id:'weight',label:'Latest weight',domain:'health',visible:true,size:'normal'},
 {id:'energy',label:'Today’s food energy',domain:'health',visible:true,size:'normal'},
 {id:'spending',label:'Month spending',domain:'finance',visible:true,size:'normal'},
 {id:'career',label:'Career in motion',domain:'career',visible:true,size:'normal'}
];
const overviewLayoutKey='life-os-overview-layout-v1';
let overviewLayout=loadLayout(overviewLayoutKey,overviewDefaults),layoutDraft=overviewLayout.map(item=>({...item})),layoutBeforeEdit=overviewLayout.map(item=>({...item}));
const dashboardHeading=$('page-dashboard').querySelector('.section-head');
dashboardHeading.firstElementChild.textContent='Life overview';
const customizeButton=element('button','Customize overview','quiet');customizeButton.type='button';dashboardHeading.append(customizeButton);
const layoutDialog=document.createElement('dialog');layoutDialog.id='overview-layout-dialog';layoutDialog.innerHTML='<form method="dialog" id="overview-layout-form"><div class="section-head"><div><h2>Customize overview</h2><p class="hint">Your browser layout only. Data and governed calculations do not move.</p></div><button type="button" class="quiet" id="overview-layout-close">Close</button></div><div id="overview-layout-list" class="layout-list"></div><div class="dialog-actions"><button type="button" class="quiet" id="overview-layout-undo">Undo</button><button type="button" class="quiet" id="overview-layout-preview">Preview</button><button value="apply">Apply layout</button></div></form>';
document.body.append(layoutDialog);
function drawLayoutEditor(){
 const list=$('overview-layout-list');list.replaceChildren();
 layoutDraft.forEach((item,index)=>{const row=element('div',null,'layout-item');const visible=document.createElement('input');visible.type='checkbox';visible.checked=item.visible;visible.setAttribute('aria-label',`Show ${item.label}`);visible.onchange=()=>item.visible=visible.checked;const label=element('strong',item.label);const size=document.createElement('select');size.setAttribute('aria-label',`${item.label} size`);for(const value of ['compact','normal','wide'])size.append(new globalThis.Option(value[0].toUpperCase()+value.slice(1),value));size.value=item.size;size.onchange=()=>item.size=size.value;const up=action('↑',()=>{if(index){[layoutDraft[index-1],layoutDraft[index]]=[layoutDraft[index],layoutDraft[index-1]];drawLayoutEditor();}});up.setAttribute('aria-label',`Move ${item.label} up`);up.disabled=index===0;const down=action('↓',()=>{if(index<layoutDraft.length-1){[layoutDraft[index+1],layoutDraft[index]]=[layoutDraft[index],layoutDraft[index+1]];drawLayoutEditor();}});down.setAttribute('aria-label',`Move ${item.label} down`);down.disabled=index===layoutDraft.length-1;row.append(visible,label,size,up,down);list.append(row);});
}
customizeButton.onclick=()=>{layoutBeforeEdit=overviewLayout.map(item=>({...item}));layoutDraft=overviewLayout.map(item=>({...item}));drawLayoutEditor();layoutDialog.showModal();};
$('overview-layout-close').onclick=()=>{overviewLayout=layoutBeforeEdit.map(item=>({...item}));layoutDialog.close();render();};
$('overview-layout-preview').onclick=()=>{overviewLayout=layoutDraft.map(item=>({...item}));render();feedback('Previewing layout. Apply to keep it.',$('overview-cards'));};
$('overview-layout-undo').onclick=()=>{layoutDraft=layoutBeforeEdit.map(item=>({...item}));overviewLayout=layoutBeforeEdit.map(item=>({...item}));drawLayoutEditor();render();feedback('Layout changes undone.',$('overview-cards'));};
$('overview-layout-form').onsubmit=event=>{event.preventDefault();overviewLayout=layoutDraft.map(item=>({...item}));saveLayout(overviewLayoutKey,overviewLayout);layoutDialog.close();render();feedback('Overview layout saved for this browser.',$('overview-cards'));};
function renderOverviewCards(values){
 const target=$('overview-cards');target.replaceChildren();
 for(const item of overviewLayout.filter(entry=>entry.visible)){const value=values[item.id];const card=metricCard(target,{id:item.id,domain:item.domain,label:item.label,value:value.value,note:value.note,action:value.action});card.classList.add('size-'+item.size);}
 if(!target.children.length){const empty=element('section',null,'empty-state overview-empty');empty.append(element('span','Your overview is empty—but not existentially empty.'),action('Choose cards',()=>customizeButton.click()));target.append(empty);}
}
function renderTrend(rows){
 const end=$('day').value,days=Number($('chart-window').value),slider=$('inspect-day');
 const dates=Array.from({length:days},(_,i)=>shiftDay(end,i-days+1));
 const observations=new Map(rows.map(r=>[r.date,r]));
 const selected=dates.includes(inspectedDate)?dates.indexOf(inspectedDate):days-1;
 inspectedDate=dates[selected];slider.max=days-1;slider.value=selected;slider.setAttribute('aria-valuetext',inspectedDate);
 drawTrend($('trend-plot'),$('trend-reading'),dates.map(date=>observations.get(date)??{date}),$('chart-metric').value,selected,i=>{inspectedDate=dates[i];renderTrend(rows);},profileTargets(state.profile,state.weight.at(-1)?.kg??state.profile?.weight)?.targetDeficit);
}
for(const id of ['chart-metric','chart-window'])$(id).onchange=()=>renderTrend(dailyRows(state));
$('inspect-day').oninput=e=>{inspectedDate=shiftDay($('day').value,Number(e.target.value)-Number(e.target.max));renderTrend(dailyRows(state));};
$('inspect-log').onclick=()=>{$('day').value=inspectedDate;$('all-food').checked=false;globalThis.location.hash=['weight','energy'].includes($('chart-metric').value)?'weight':'food';render();};
function selectDashboard(view){
 if(!['overview','health','finance','career'].includes(view))view='overview';
 activeDashboardView=view;
 state.dashboardView=view;
 for(const name of ['overview','health','finance','career'])$('dashboard-'+name).hidden=activePage!=='dashboard'||name!==view;
 document.querySelectorAll('[data-dashboard]').forEach(button=>{if(button.dataset.dashboard===view)button.setAttribute('aria-current','page');else button.removeAttribute('aria-current');});
}
document.querySelectorAll('[data-dashboard]').forEach(button=>button.onclick=()=>{selectDashboard(button.dataset.dashboard);save('Dashboard view selected.');});
document.querySelectorAll('[data-jump]').forEach(button=>button.onclick=()=>{globalThis.location.hash=button.dataset.jump;selectPage(button.dataset.jump);});

const columnDefinitions={
 food:['Date / time','Category','Food','Amount','Calories','Protein','Fiber','Sugar','Carbs','Fat','Actions'],
 weight:['Date','Weight','Food entries','Calories intake','Protein','Fiber','Activity burn','Other burn','Total burn','Net deficit / surplus','Target gap','Coverage','Actions']
};
function applyColumnVisibility(){
 for(const type of ['food','weight']){
  const table=$(type+'-rows').closest('table');
  for(const tr of table.rows)for(let i=0;i<tr.cells.length;i++)tr.cells[i].hidden=state.columns?.[type]?.[i]===false;
 }
}
function setupColumns(){
 state.columns??={};
 for(const type of ['food','weight']){
  const container=$(type+'-columns');container.replaceChildren();
  columnDefinitions[type].forEach((title,index)=>{
   const label=document.createElement('label'),input=document.createElement('input');input.type='checkbox';input.checked=state.columns[type]?.[index]!==false;
   input.disabled=index===0||index===columnDefinitions[type].length-1;
   input.addEventListener('change',()=>{state.columns[type]??={};state.columns[type][index]=input.checked;save('Table columns saved for this browser.');});
   label.append(input,document.createTextNode(title));container.append(label);
  });
 }
}
function setupChecklist(){
 const groups=[
 ['Daily logging',[['Food & water in one dated table',true],['Popup logging with live nutrition preview',true],['Edit and delete entries',true],['Compatible units: ml/l, g/kg, piece/dozen',true],['Choose table columns with checkboxes',true]]],
 ['Weight & progress',[['Daily weight, intake, activity and other burn',true],['No averages or analysis cards on weight page',true],['Daily/weekly/monthly/overall dashboard',true],['Seven-calendar-day averages with coverage',true],['Completeness-aware deficit / surplus',true]]],
 ['Profile & routine',[['Saved profile settings and gender dropdown',true],['Medicine / supplement label logging',true],['Safe calorie-target warnings',true],['Secure personal database + backup activation',false],['Automatic metabolic calibration',false],['Validated nutrition catalogue',false]]],
 ['Finance & career',[['Synthetic transaction, budget and fund tables',true],['Synthetic career skills, projects and opportunities',true],['Live fund NAV sync with source reconciliation',false],['Consent-based Apple Health daily import',false],['AI decision notes with cited evidence and human review',false]]]
 ];
 const target=$('capability-checklist');
 for(const[title,items]of groups){
  const section=document.createElement('section');section.className='panel checklist-panel';
  section.append(text('h3',title));
  for(const[label,ready]of items){const line=document.createElement('label');line.className='capability-item';const input=document.createElement('input');input.type='checkbox';input.checked=ready;input.disabled=true;line.append(input,text('span',label),text('small',ready?'Demo ready':'Pending',ready?'pill complete':'pill partial'));section.append(line);}
  target.append(section);
 }
}
function previewWeightBalance(){
 const f=formData('weight');const total=f.total===''?null:Number(f.total),activity=f.activity===''?null:Number(f.activity);
 $('weight-balance').textContent=total==null?'Add recorded total burn to calculate daily balance. Activity alone is not total expenditure.':activity==null?'Total burn recorded. Other burn stays unknown until activity is entered.':activity>total?'Activity cannot exceed total burn.':`Other burn: ${fmt(total-activity)} kcal · activity: ${fmt(activity)} kcal · total: ${fmt(total)} kcal. No double counting.`;
}
$('weight').addEventListener('input',previewWeightBalance);

function render(){
 const date=$('day').value;const rows=dailyRows(state);const today=rows.find(r=>r.date===date);const history=rows.filter(r=>r.date<=date);const weights=history.filter(r=>r.weight!=null);const current=weights.at(-1)?.weight??null;const start=state.profile?.weight??weights[0]?.weight??null;const t=profileTargets(state.profile,current??state.profile?.weight);const all=windowSummary(rows,date,null);const seven=observedMean(rows,date,'weight');const burn7=observedMean(rows,date,'burned');
 selectDashboard(state.dashboardView??'overview');
 renderOverviewCards({
  weight:{value:fmt(current,' kg'),note:`${seven.observed}/7 observed dates`,action:()=>{globalThis.location.hash='weight';}},
  energy:{value:fmt(today?.kcal,' kcal'),note:today?.complete?'Complete food log':'Partial or missing food log',action:()=>{globalThis.location.hash='food';}},
  spending:{value:financeWorkspace?new Intl.NumberFormat('en-IN',{style:'currency',currency:'INR',maximumFractionDigits:0}).format(financeWorkspace.summary().expenseMinor/100):'—',note:'Recorded expenses, excluding transfers',action:()=>{globalThis.location.hash='finance';}},
  career:{value:careerWorkspace?String(careerWorkspace.summary().active):'—',note:'Active records; evidence survives a break',action:()=>{globalThis.location.hash='career';}}
 });
 $('overview-health').textContent=`${fmt(current,' kg')} latest weight; ${fmt(today?.kcal,' kcal')} logged today. ${today?.complete?'Food log complete.':'Food log is partial or missing, so no deficit is inferred.'}`;
 renderRecovery($('recovery-panel'),date,state.recoveries?.[date],entry=>{state.recoveries??={};state.recoveries[date]=entry;save('Return plan saved.');});
 $('complete-day').checked=today?.complete??false;
 for(const id of ['daily-cards','weight-cards','reference-cards','more-reference-cards','progress-cards','food-rows','weight-rows','progress-rows','catalog-rows','supplements'])$(id).replaceChildren();
 for(const[title,v,note]of [['Logged energy',fmt(today?.kcal,' kcal'),today?.complete?'Food log complete':'Partial / missing food log'],['Protein',fmt(today?.protein,' g'),t?.protein==null?'Set up profile for reference':`Reference ${fmt(t.protein)} g/day`],['Fiber',fmt(today?.fiber,' g'),t?`Your reference ${fmt(t.fiber)} g/day`:'Set in profile settings'],['Water',fmt(today?.water??0,' ml'),'Water entries only · also supports liters']])card($('daily-cards'),title,v,note);
 const entries=state.food.filter(r=>$('all-food').checked||r.date===date).sort((a,b)=>(b.date+b.time).localeCompare(a.date+a.time));
 for(const r of entries){const buttons=document.createElement('div');buttons.append(action('Edit row',()=>editFoodCells(tr,r)),action('Details',()=>openFood(r)),action('Delete',()=>{if(confirm('Delete this synthetic entry?')){state.food=state.food.filter(x=>x.id!==r.id);if(r.category!=='Hydration')clearDay(r.date);save('Entry deleted.');}}));const tr=row($('food-rows'),[r.date+' '+r.time,r.category,r.name,fmt(r.quantity)+' '+r.unit,...['kcal','protein','fiber','sugar','carbs','fat'].map(k=>fmt(r[k])),buttons]);enableCellEditing(tr,()=>editFoodCells(tr,r));}
 if(!entries.length)row($('food-rows'),['No entries for this date. Use “Log food or water”.']);
 const past=name=>{const v=historicalByName.get(name);return v?`${fmt(v.kcal)} / ${fmt(v.proteinGrams)} / ${fmt(v.fiberGrams)}`:'—';};
 for(const [id,item] of Object.entries(catalog)){const link=item.source?document.createElement('a'):'—';if(item.source){link.href=item.source.url;link.textContent='USDA';link.target='_blank';link.rel='noopener noreferrer';}row($('catalog-rows'),[item.name,item.category,`${item.base} ${item.unit}`,...['kcal','protein','fiber','sugar','fat'].map(k=>fmt(item[k])),item.units.join(' / '),past(item.name),link,action('Edit',()=>openCatalog(id))]);}
 for(const entry of importedCatalog.rows.filter(row=>!catalog[row.id]))row($('catalog-rows'),[entry.name,'Needs reference','—','—','—','—','—','—','—',past(entry.name),'Recorded quantity unknown',action('Add values',()=>openCatalog(entry.id))]);
 const change=current==null||start==null?null:start-current;
 for(const[title,value,note]of [['Start weight',fmt(start,' kg'),'Profile starting point'],['Actual weight lost',fmt(change,' kg'),'Start − latest observed weight'],['Lowest / highest',weights.length?`${fmt(Math.min(...weights.map(r=>r.weight)))} / ${fmt(Math.max(...weights.map(r=>r.weight)))} kg`:'—','Observed measurements through selected date'],['Overall calorie deficit',fmt(all.deficit,' kcal'),`${all.paired} paired complete date(s)`]])card($('weight-cards'),title,value,note);
 const expected=all.deficit==null?null:all.deficit/7700;const paired=history.filter(r=>r.deficit!=null);const firstDate=paired[0]?.date;const lastDate=paired.at(-1)?.date;const contiguous=paired.length>1&&Math.round((Date.parse(lastDate)-Date.parse(firstDate))/86400000)+1===paired.length;const pairedWeights=contiguous?[state.weight.find(r=>r.date===firstDate)?.kg,state.weight.find(r=>r.date===lastDate)?.kg]:[];const deviation=pairedWeights.length===2&&pairedWeights.every(Number.isFinite)?(pairedWeights[1]-pairedWeights[0])+expected:null;
 for(const[title,value,note]of [['Age',state.profile?String(state.profile.age):'—','Saved in profile'],['Protein / muscle reference',fmt(t?.protein,' g'),t?.review?'Review clinical suitability':'1.6 g/kg resistance-training reference'],['Baseline protein reference',fmt(t?.baselineProtein,' g'),'0.8 g/kg reference; not a prescription'],['Protein remaining',today?.protein!=null&&t?.protein!=null?fmt(Math.max(0,t.protein-today.protein),' g'):'—','Remaining to reference, not a negative target'],['Fiber reference',fmt(t?.fiber,' g'),'Editable in profile settings'],['RMR / maintenance',`${fmt(t?.rmr)} / ${fmt(t?.maintenance)} kcal`,'Estimated; not recorded total burn'],['Intake planning reference',fmt(t?.intake,' kcal'),`Weekly-goal estimate ≈ ${fmt(t?.deficit)} kcal/day`],['BMI reference range',t?`${fmt(t.bmiWeightRange[0])}–${fmt(t.bmiWeightRange[1])} kg`:'—','Population BMI 18.5–24.9; no single ideal weight'],['Expected change (approx.)',fmt(expected,' kg'),`${all.paired} paired date(s); not forecast`],['Expected weight',pairedWeights[0]!=null&&expected!=null?fmt(pairedWeights[0]-expected,' kg'):'—','Requires a weight on first paired date'],['Deviation from estimate',fmt(deviation,' kg'),'End − start + expected loss; paired endpoints required'],['Tracked span',history.length?`${Math.round((Date.parse(date)-Date.parse(history[0].date))/86400000)+1} days`:'—','Calendar span, not complete-data count']])card($(['Protein / muscle reference','Fiber reference','RMR / maintenance','Intake planning reference','BMI reference range'].includes(title)?'reference-cards':'more-reference-cards'),title,value,note);
 $('goal-warning').textContent=t?.review?'Calorie target withheld: clinical flag, low BMI, aggressive loss request, weekly-goal or comparison deficit above 750 kcal/day or intake below the demo 1,500 kcal guard. These guards do not establish personal safety. Seek clinician/dietitian guidance for fatigue, dizziness or clinician-managed needs.':t?'Formula estimates and static weight-change math are uncertain. Recorded burn stays separate. New settings affect estimates only.':'Add a profile once in settings. Daily logging works without it.';
 for(const r of [...history].reverse()){
  const meals=state.food.filter(f=>f.date===r.date&&f.category!=='Hydration');
  const balance=text('span',r.deficit==null?'—':r.deficit===0?'Balanced':fmt(Math.abs(r.deficit))+(r.deficit>0?' deficit':' surplus'),r.deficit==null?'muted':r.deficit>=0?'balance-deficit':'balance-surplus');
  const gap=r.deficit==null||t?.targetDeficit==null?null:r.deficit-t.targetDeficit;const gapView=text('span',gap==null?'—':`${gap>=0?'+':''}${fmt(gap)} kcal`,gap==null?'muted':t.review?'target-gap review':gap>=0?'target-gap met':'target-gap below');
  const coverage=text('span',r.complete?'Complete':'Partial / missing',r.complete?'pill complete':'pill partial');
  const tr=row($('weight-rows'),[r.date,fmt(r.weight),action(meals.length+' food entries',()=>{$('day').value=r.date;$('all-food').checked=false;render();globalThis.location.hash='food';selectPage('food');}),fmt(r.kcal),fmt(r.protein),fmt(r.fiber),fmt(r.activity),fmt(r.otherBurn),fmt(r.burned),balance,gapView,coverage,action('Edit row',()=>editWeightCells(tr,r))]);enableCellEditing(tr,()=>editWeightCells(tr,r));
 }
 if(!history.length)row($('weight-rows'),['No daily check-ins yet. Add a weight or energy record to begin.']);
 for(const[title,value,note]of [['Current weight',fmt(current,' kg'),'Latest observed through selected date'],['7-day weight',fmt(seven.value,' kg'),`${seven.observed}/7 dates observed`],['7-day recorded burn',fmt(burn7.value,' kcal'),`${burn7.observed}/7 dates observed; average`],['Today’s deficit',fmt(today?.deficit,' kcal'),t?.targetDeficit==null?'Requires full food + recorded total burn':`Target ${fmt(t.targetDeficit)} kcal · gap ${today?.deficit==null?'—':fmt(today.deficit-t.targetDeficit)} kcal`]])card($('progress-cards'),title,value,note);
 for(const[name,days]of [['Daily',1],['Weekly',7],['Monthly (30 days)',30],['Overall',null]]){const s=windowSummary(rows,date,days);row($('progress-rows'),[name,...['kcal','protein','fiber','water'].map(k=>s.days?fmt(s[k]):'—'),`${s.complete}/${days??s.days}`,String(s.paired),fmt(s.deficit)]);}
 renderTrend(rows);drawInsights($('insight-grid'),rows,date,t?.targetDeficit,shiftDay);
 for(const tr of $('catalog-rows').rows)tr.hidden=!tr.cells[0].textContent.toLowerCase().includes($('catalog-search').value.toLowerCase().trim());
 applyColumnVisibility();
 const routine=state.supplements.filter(r=>r.date===date);
 for(const r of routine){const source=r.source?document.createElement('a'):'Manual';if(r.source){source.href=r.source;source.target='_blank';source.rel='noopener noreferrer';source.textContent='NIH label';}const tr=row($('supplements'),[r.date,r.name,r.kind,fmt(r.servings),r.ingredients.map(i=>i.name+' '+fmt(i.amount*r.servings)+' '+i.unit).join(', '),r.percent||'—',source,action('Edit row',()=>editRoutineCells(tr,r))]);enableCellEditing(tr,()=>editRoutineCells(tr,r));}
 if(!routine.length)row($('supplements'),['No intake recorded on this date.']);
}
function openCatalog(id){
 const existing=catalog[id],entry=importedCatalog.rows.find(r=>r.id===id),form=$('catalog-form');form.reset();form.elements.id.value=id??'';
 form.elements.name.value=existing?.name??entry?.name??'';form.elements.category.value=existing?.category??'Custom';form.elements.base.value=existing?.base??100;form.elements.unit.value=existing?.unit??'g';form.elements.gramsPerPiece.value=existing?.gramsPerPiece??'';
 for(const key of nutrients)form.elements[key].value=existing?.[key]??'';
 $('catalog-error').textContent='';$('catalog-dialog').showModal();
}
$('catalog-add').onclick=()=>openCatalog();
$('catalog-form').onsubmit=event=>{
 event.preventDefault();const f=formData('catalog-form');const id=f.id||'user-'+crypto.randomUUID();const base=Number(f.base),gramsPerPiece=f.gramsPerPiece===''?null:Number(f.gramsPerPiece);
 const values=Object.fromEntries(nutrients.map(k=>[k,f[k]===''?null:Number(f[k])]));
 if(values.carbs!=null&&values.sugar!=null&&values.sugar>values.carbs){$('catalog-error').textContent='Sugar cannot exceed carbohydrate.';return;}
 if(f.unit==='g'&&['protein','fiber','carbs','fat','sugar'].some(key=>values[key]!=null&&values[key]>base)){$('catalog-error').textContent='A nutrient cannot exceed the reference mass.';return;}
 if(gramsPerPiece!=null&&!['g','piece'].includes(f.unit)){$('catalog-error').textContent='Piece weight applies to gram or piece references.';return;}
 if(f.unit==='piece'&&gramsPerPiece!=null&&base!==1){$('catalog-error').textContent='Use one piece as the reference when supplying piece weight.';return;}
 const units=f.unit==='g'?['g','kg']:f.unit==='ml'?['ml','l']:f.unit==='piece'?['piece','dozen']:['serving'];
 if(gramsPerPiece!=null&&f.unit==='piece')units.push('g','kg');
 if(gramsPerPiece!=null&&f.unit==='g')units.push('piece','dozen');
 const item={name:f.name.trim(),category:f.category.trim(),base,unit:f.unit,units,gramsPerPiece,...values,source:null};
 state.catalogOverrides??={};state.catalogOverrides[id]=item;catalog[id]=item;
 if(!$('food').elements.food.querySelector(`option[value="${id}"]`)){const option=document.createElement('option');option.value=id;option.textContent=item.name;$('food').elements.food.add(option,$('food').elements.food.querySelector('option[value="label"]'));}
 else $('food').elements.food.querySelector(`option[value="${id}"]`).textContent=item.name;
 $('catalog-dialog').close();save('Food reference saved. Existing logged meals keep their recorded nutrient values.');
};
$('catalog-search').oninput=()=>{for(const tr of $('catalog-rows').rows)tr.hidden=!tr.cells[0].textContent.toLowerCase().includes($('catalog-search').value.toLowerCase().trim());};
$('export-demo').onclick=()=>{const blob=new globalThis.Blob([JSON.stringify({schemaVersion:2,exportedAt:new Date().toISOString(),journal:state},null,2)],{type:'application/json'});const url=globalThis.URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download='life-os-journal-demo-'+$('day').value+'.json';a.click();globalThis.setTimeout(()=>globalThis.URL.revokeObjectURL(url),1000);};
$('load-samples').addEventListener('click',()=>{if(!confirm('Replace only this synthetic journal with a 30-day sample?'))return;const columns=state.columns,catalogOverrides=state.catalogOverrides;state=empty();state.columns=columns;state.catalogOverrides=catalogOverrides;state.profile={age:30,height:175,weight:80,gender:'Prefer not to say',coefficient:'5',activity:1.55,goal:'recomp',loss:0.3,period:'week',fiber:30,clinical:false};for(let i=29;i>=0;i--){const date=shiftDay($('day').value,-i);for(const[id,quantity,unit]of [['milk',500,'ml'],['rice',480+i%4*40,'g'],['chicken',360+i%3*50,'g'],['eggs',3,'piece'],['water',2,'l']]){const item=catalog[id];state.food.push({id:crypto.randomUUID(),date,time:'12:00',food:id,name:item.name,category:item.category,quantity,unit,...foodRecord(item,quantity,unit)});}state.weight.push({date,kg:round(79.7+i*0.03)});state.energy.push({date,total:2450+i%5*40,activity:250+i%4*45});state.days.push({date,complete:i!==2&&i!==14});}state.supplements.push({id:crypto.randomUUID(),date:$('day').value,name:'Example fish oil label',kind:'Supplement',servings:2,ingredients:[{name:'EPA',amount:180,unit:'mg'},{name:'DHA',amount:120,unit:'mg'}],percent:'',source:null,reviewed:false});save('30-day synthetic sample loaded. Two partial days are intentionally excluded from deficit.');});
setupColumns();setupChecklist();financeWorkspace=initFinance(render);careerWorkspace=initCareer(render);render();
$('app-loading').hidden=true;
}
void initializeJournal().catch(()=>{$('app-loading').hidden=false;$('app-loading').textContent='The journal could not finish loading. Your saved browser data was left in place. Reload or restart the preview.';});
