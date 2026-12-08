const get = id => document.getElementById(id);
const healthTools = get('health-tools-widget');
const containers = ['section','row','column','form'];
const metrics = ['energy','protein','meals','weight7','weight28','spend'];
const names = {energy:'Logged energy',protein:'Logged protein',meals:'Meals logged',weight7:'7-day weight',weight28:'28-day weight',foodLog:'Food entry',weightLog:'Weight entry',spend:'Net recorded spend'};
const uid = () => 'n' + crypto.randomUUID();
function add(nodes, parent, type, props = {}) {
  const node = {id:uid(), parent, type, ...props};
  nodes.push(node);
  return node.id;
}
function addForm(nodes, parent, binding) {
  const food = binding === 'foodLog';
  const form = add(nodes,parent,'form',{binding});
  add(nodes,form,'heading',{text:names[binding]});
  const row = add(nodes,form,'row');
  add(nodes,row,'field',{text:food ? 'What did you eat?' : 'Weight (kg)', placeholder:food ? 'e.g. 500ml milk' : 'e.g. 83.2'});
  add(nodes,row,'submit',{text:food ? 'Log meal' : 'Log weight'});
  return form;
}
function migrate(view) {
  if (view.schemaVersion === 2) return globalThis.structuredClone(view);
  const nodes = [], root = add(nodes,null,'section'), groups = new Map();
  for (const widget of view.widgets) {
    const group = widget.group ?? 'none';
    if (!groups.has(group)) {
      const section = add(nodes,root,'section');
      if (group !== 'none') add(nodes,section,'heading',{text:group[0].toUpperCase()+group.slice(1)});
      groups.set(group,add(nodes,section,'row'));
    }
    const parent = groups.get(group);
    if (metrics.includes(widget.metric)) add(nodes,parent,'display',{binding:widget.metric});
    else {
      const column = add(nodes,parent,'column');
      addForm(nodes,column,widget.metric);
      if (widget.metric === 'foodLog') add(nodes,column,'list',{binding:'foodLog'});
    }
  }
  return {schemaVersion:2, widgets:globalThis.structuredClone(view.widgets), nodes};
}
function element(tag, text) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  return el;
}
export function renderPage(view, widgets, mealItems, drafts, disabledFeatures = [], renderFinance) {
  const values = new Map(widgets.map(widget => [widget.metric, widget]));
  function render(node, form) {
    let el;
    if (containers.includes(node.type)) {
      el = element(node.type === 'form' ? 'form' : 'div');
      if (node.type === 'form') {
        form = node.binding;
        el.dataset.commandForm = form === 'foodLog' ? 'food-form' : 'weight-form';
      }
      if (form && node.type === 'form') el.append(element('small',form === 'foodLog' ? 'Food entry · saves a meal on the selected date' : 'Weight entry · kilograms on the selected date'));
      for (const child of view.nodes.filter(child => child.parent === node.id)) el.append(render(child, form));
    } else if (node.type === 'trend') {
      el=element('section');el.className='panel';
      if(disabledFeatures.includes('trend-chart@1')) el.append(element('p','Weight trend chart is disabled. Enable it in Optional features.'));
      else {
        const w=values.get('weight7'),series=w.series??[];
        el.append(element('h3','7-day rolling weight average'),element('small','Each point averages the observed days in its preceding seven-day window. Missing records remain gaps.'));
        const table=element('table'),head=element('tr');
        for(const title of ['Ending date','Average kg','Days observed'])head.append(element('th',title));
        table.append(head);
        const chart=element('div');chart.className='weight-chart';
        const valid=series.filter(p=>p.value!==null).map(p=>p.value),max=Math.max(...valid,1);
        for(const point of series) {
          const row=element('tr');for(const value of [point.localDate,point.value??'Missing',point.observedDays+' of 7'])row.append(element('td',value));table.append(row);
          const bar=element('meter');bar.min=0;bar.max=max;bar.value=point.value??0;bar.setAttribute('aria-label',point.localDate+' · '+(point.value??'Missing')+' kg · '+point.observedDays+' days observed');
          if(point.value===null)chart.append(element('span','—'));else chart.append(bar);
        }
        el.append(chart,table);
      }
    } else if (node.type === 'healthTools') {
      el = disabledFeatures.includes('health-journal@1') ? element('p','Tracking and visualisation is disabled. Enable it in Optional features.') : healthTools;
    } else if (node.type === 'callout') {
      el = element('aside',disabledFeatures.includes('note-card@1') ? 'Note cards are disabled for your account. Enable them in Optional features to display this card.' : node.text);
      el.className = 'design-callout';
    } else if (node.type === 'field') {
      el = element('label',node.text);
      const input = element('input'), food = form === 'foodLog';
      input.name = food ? 'text' : 'weight';
      input.required = true;
      if (food) input.maxLength = 200;
      else Object.assign(input,{type:'number',min:'0.01',max:'1000',step:'0.01'});
      input.placeholder = node.placeholder ?? '';
      input.value = drafts.get(form) ?? '';
      el.append(input);
    } else if (node.type === 'display') {
      const w = values.get(node.binding);
      el = element('article');
      el.className = 'panel metric metric-' + w.metric + ' ' + w.size;
      if (w.metric === 'spend' && renderFinance) el.append(element('h3',w.label), renderFinance(w.finance, w));
      else el.append(element('strong',w.label),element('p',w.value ?? 'No records'),element('small',[w.unit,w.coverage,w.period.startDate+' – '+w.period.endDate,w.period.timeZone].join(' · ')));
    } else if (node.type === 'list') {
      const w = values.get(node.binding);
      el = element('section');
      const list = element('ul'), link = element('a','Export 7 days');
      link.href = get('export').href;
      list.append(...mealItems(w.entries,w.period.timeZone));
      el.append(element('h3',w.label), link, list);
    } else {
      el = element({heading:'h3',text:'p',submit:'button'}[node.type],node.text);
      if (node.type === 'submit') el.type = 'submit';
    }
    el.dataset.designId=node.id;
    el.classList.add('design-'+node.type);
    if(node.gap)el.classList.add('gap-'+node.gap);
    if (node.tone) el.classList.add('tone-'+node.tone);
    return el;
  }
  return render(view.nodes.find(node => node.parent === null));
}

export function initDesigner(current, preview, enabledFeatures) {
  let draft, selected;
  const note = message => { get('design-note').textContent = message; };
  const node = () => draft.nodes.find(n => n.id === selected);
  function options(id, choices, value) {
    const select = get(id);
    select.replaceChildren(...choices.map(([key,label]) => {
      const opt = element('option',label); opt.value = key; return opt;
    }));
    select.value = value;
  }
  function descendants(id) {
    const found = new Set([id]);
    for (const child of draft.nodes.filter(n => n.parent === id)) for (const nested of descendants(child.id)) found.add(nested);
    return found;
  }
  function paint() {
    const n = node();
    const widget=draft.widgets.find(w=>w.metric===n.binding);
    get('node-gap-label').hidden=!['section','row','column'].includes(n.type);
    get('node-gap').value=n.gap??'comfortable';
    get('node-size-label').hidden=!widget;
    get('node-size').value=widget?.size??'regular';
    get('node-period-label').hidden=!widget||['weight7','weight28','weightLog','spend'].includes(n.binding);
    get('node-period').value=String(widget?.periodDays??1);
    const title = n => n.type + (n.text ? ' · '+n.text : n.binding ? ' · '+names[n.binding] : '');
    const choices = [];
    function visit(n, depth) {
      choices.push([n.id,'　'.repeat(depth)+title(n)]);
      draft.nodes.filter(child => child.parent === n.id).forEach(child => visit(child,depth+1));
    }
    visit(draft.nodes.find(n => n.parent === null),0);
    options('node-choice',choices,selected);
    const excluded = descendants(selected);
    options('node-parent',choices.filter(([id]) => !excluded.has(id) && containers.includes(draft.nodes.find(n => n.id === id).type)),n.parent);
    get('node-parent').disabled = !n.parent;
    for (const [id,visible,value] of [['copy','text' in n,n.text],['placeholder',n.type === 'field',n.placeholder],['tone',['row','column','section'].includes(n.type),n.tone ?? 'plain']]) {
      get('node-'+id+'-label').hidden = !visible;
      get('node-'+id).value = value ?? '';
    }
  }
  function description() {
    const bindings = [...new Set(draft.nodes.filter(n => n.binding).map(n => n.binding))];
    const widgets = bindings.map(metric => draft.widgets.find(w => w.metric === metric) ?? {metric,size:'regular'});
    return globalThis.structuredClone({...draft,widgets});
  }
  function reset() {
    draft = migrate(current()); selected = draft.nodes.find(n => n.parent === null).id; paint(); note('');
  }
  const types = ['trend','healthTools','callout','section','row','column','heading','text','field','submit',...metrics,'foodLog','weightLog','list'];
  options('node-kind',types.map(t => [t,names[t] ?? (t === 'trend' ? 'Weight trend chart' : t === 'healthTools' ? 'Tracking and visualisation' : t === 'list' ? 'Meal records' : t === 'callout' ? 'Note card' : t)]),'row');
  get('page-designer').addEventListener('toggle',() => { if (get('page-designer').open && !draft) reset(); });
  get('design-discard').onclick = reset;
  get('node-choice').onchange = e => { selected = e.target.value; paint(); };
  get('node-parent').onchange = e => { if (node().parent && e.target.value) node().parent = e.target.value; paint(); };
  for (const [control,key] of [['copy','text'],['placeholder','placeholder'],['tone','tone']]) {
    get('node-'+control).oninput = e => {
      if (key === 'placeholder' && !e.target.value) delete node().placeholder;
      else node()[key] = e.target.value;
    };
  }
  get('node-gap').onchange=e=>{node().gap=e.target.value;};
  for(const [control,key] of [['size','size'],['period','periodDays']])get('node-'+control).onchange=e=>{
    let widget=draft.widgets.find(w=>w.metric===node().binding);
    if(!widget){widget={metric:node().binding,size:'regular'};draft.widgets.push(widget);}
    widget[key]=key==='periodDays'?Number(e.target.value):e.target.value;
  };
  get('view-widgets').addEventListener('click',event=>{
    if(!get('page-designer').open||!get('canvas-select').checked)return;
    const target=event.target.closest('[data-design-id]');
    if(!target||!draft.nodes.some(n=>n.id===target.dataset.designId))return;
    event.preventDefault();event.stopImmediatePropagation();
    selected=target.dataset.designId;paint();get('node-choice').focus();
  },true);
  get('node-add').onclick = () => {
    if (get('node-kind').value === 'healthTools' && !enabledFeatures().includes('health-journal@1')) return note('Enable Tracking and visualisation in Optional features first.');
    if (get('node-kind').value === 'trend' && !enabledFeatures().includes('trend-chart@1')) return note('Enable Weight trend chart in Optional features first.');
    if (get('node-kind').value === 'callout' && !enabledFeatures().includes('note-card@1')) return note('Enable Note cards in Optional features first.');
    if (draft.nodes.length >= 64) return note('Use at most 64 components.');
    const parent = containers.includes(node().type) ? selected : node().parent;
    const t = get('node-kind').value;
    if(t==='trend')selected=add(draft.nodes,parent,'trend',{binding:'weight7'});
    else if (['foodLog','weightLog'].includes(t)) selected = addForm(draft.nodes,parent,t);
    else if (metrics.includes(t)) selected = add(draft.nodes,parent,'display',{binding:t});
    else selected = add(draft.nodes,parent,t,t === 'list' ? {binding:'foodLog'} : ['heading','text','field','submit','callout'].includes(t) ? {text:{heading:'New heading',text:'New text',field:'Entry',submit:'Save entry',callout:'My personal reminder'}[t]} : {});
    paint();
  };
  get('node-remove').onclick = () => {
    const parent = node().parent;
    if (!parent) return note('Keep the outer page section.');
    const remove = descendants(selected);
    draft.nodes = draft.nodes.filter(n => !remove.has(n.id)); selected = parent; paint();
  };
  for (const [id,offset] of [['node-up',-1],['node-down',1]]) get(id).onclick = () => {
    const siblings = draft.nodes.filter(n => n.parent === node().parent);
    const other = siblings[siblings.indexOf(node())+offset];
    if (!other) return note('Already at the edge of this group.');
    const a = draft.nodes.indexOf(node()), b = draft.nodes.indexOf(other);
    [draft.nodes[a],draft.nodes[b]] = [draft.nodes[b],draft.nodes[a]]; paint();
  };
  get('design-preview').onclick = async () => {
    const result = await preview(description());
    note(result);
  };
  return {
    reset() { draft = undefined; if (get('page-designer').open) reset(); },
    plannerInput(request) {
      if (get('page-designer').open && draft) return description();
      // "beside" describes a data comparison (for example spending beside weight),
      // not necessarily a page-design edit. Keep comparison requests on the
      // schemaVersion 1 data path so combined/weightMonthly bindings stay valid.
      return /\b(button|placeholder|heading|field|column|row|section)\b/i.test(request) ? migrate(current()) : current();
    }
  };
}

// Compare siblings in each layout group. Ancestors intentionally contain their descendants.
export function layoutIssue(root) {
  if (!root.clientWidth) return '';
  for (const group of root.querySelectorAll('.design-section,.design-row,.design-column,.design-form')) {
    const outer = group.getBoundingClientRect();
    const boxes = [...group.children].map(el => el.getBoundingClientRect());
    for (const [index, box] of boxes.entries()) {
      if (box.left < outer.left - 1 || box.right > outer.right + 1) return 'A component exceeds its group width. Move it to a wider group.';
      if (boxes.slice(0,index).some(other => Math.min(other.right,box.right)-Math.max(other.left,box.left)>1 &&
        Math.min(other.bottom,box.bottom)-Math.max(other.top,box.top)>1)) return 'Two components overlap. Move them to separate rows.';
    }
  }
  return '';
}
