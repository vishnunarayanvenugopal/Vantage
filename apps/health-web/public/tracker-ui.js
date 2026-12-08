const {localStorage}=globalThis;

export const domainMeta={
 health:{label:'Health',accent:'teal'},
 finance:{label:'Finance',accent:'indigo'},
 career:{label:'Career',accent:'plum'}
};

export function element(tag,text,className){
 const node=document.createElement(tag);
 if(text!=null)node.textContent=String(text);
 if(className)node.className=className;
 return node;
}

export function metricCard(container,{id,domain='health',label,value,note,action}){
 const card=element(action?'button':'article',null,`card metric-card domain-${domain}`);
 if(id)card.dataset.cardId=id;
 if(action){card.type='button';card.classList.add('card-action');card.addEventListener('click',action);}
 card.append(element('span',label,'metric-label'),element('strong',value,'metric-value'),element('small',note,'metric-note'));
 container.append(card);
 return card;
}

export function feedback(message,target){
 const status=document.getElementById('status');
 status.textContent=message;
 status.classList.remove('status-pop');
 void status.offsetWidth;
 status.classList.add('status-pop');
 if(target){
  target.classList.remove('saved-flash');
  void target.offsetWidth;
  target.classList.add('saved-flash');
  target.scrollIntoView({block:'nearest'});
 }
}

export function emptyState(parent,message,actionLabel,action){
 const row=document.createElement('tr');
 const cell=document.createElement('td');
 cell.colSpan=20;
 const wrap=element('div',null,'empty-state');
 wrap.append(element('span',message));
 if(actionLabel){const button=element('button',actionLabel,'quiet');button.type='button';button.addEventListener('click',action);wrap.append(button);}
 cell.append(wrap);row.append(cell);parent.append(row);
}

export function loadLayout(key,defaults){
 try{
  const stored=JSON.parse(localStorage.getItem(key));
  if(Array.isArray(stored)){
   const known=new Set(defaults.map(item=>item.id));
   const valid=stored.filter(item=>known.has(item.id));
   const missing=defaults.filter(item=>!valid.some(saved=>saved.id===item.id));
   return [...valid,...missing].map(item=>({...defaults.find(def=>def.id===item.id),...item}));
  }
 }catch{/* Invalid layout state falls back to the governed defaults. */}
 return defaults.map(item=>({...item}));
}

export function saveLayout(key,layout){localStorage.setItem(key,JSON.stringify(layout));}
