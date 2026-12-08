// Compact seven-day views read the same derived daily rows as the main chart.
export function drawInsights(container, rows, selectedDate, target, shiftDay) {
 const series=Array.from({length:7},(_,i)=>{const date=shiftDay(selectedDate,i-6);return rows.find(r=>r.date===date)??{date};});
 const groups=[['Net balance','deficit','kcal'],['Protein','protein','g'],['Activity burn','activity','kcal']];
 container.replaceChildren();
 for(const [title,key,unit] of groups){
  const section=document.createElement('section');section.className='panel insight';const heading=document.createElement('h3');heading.textContent=title;section.append(heading);
  const bars=document.createElement('div');bars.className='insight-bars';const max=Math.max(1,...series.map(r=>Math.abs(r[key]??0)),key==='deficit'?target??0:0);
  for(const day of series){const slot=document.createElement('div');slot.className='insight-day';const bar=document.createElement('div');bar.className='insight-bar';
   if(day[key]==null){bar.classList.add('missing');bar.style.height='4px';}
   else {bar.style.height=Math.max(5,Math.round(Math.abs(day[key])/max*70))+'px';if(key==='deficit'&&day[key]<0)bar.classList.add('surplus');}
   bar.title=day.date+' · '+(day[key]==null?'Not logged':Math.round(day[key])+' '+unit);const label=document.createElement('small');label.textContent=day.date.slice(8);slot.append(bar,label);bars.append(slot);
  }
  section.append(bars);const note=document.createElement('p');note.className='hint';note.textContent=key==='deficit'?'Positive bars show a deficit; orange bars show a surplus. Missing days have a short mark.':'Observed dates only. Short marks mean no recorded value.';section.append(note);container.append(section);
 }
}
