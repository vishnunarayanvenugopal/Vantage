// Draw one calendar slot per day. Missing observations leave gaps in the series.
const metrics = {
  energy: [['kcal','Intake','kcal'],['burned','Burn','kcal']],
  weight: [['weight','Weight','kg']], protein: [['protein','Protein','g']], water: [['water','Water','ml']],
  deficit: [['deficit','Net deficit','kcal']], fiber: [['fiber','Fiber','g']], activity: [['activity','Activity burn','kcal']]
};
const ns = 'http://www.w3.org/2000/svg';
function shape(tag, attrs, content) {
  const node = document.createElementNS(ns, tag);
  for (const [key,value] of Object.entries(attrs)) node.setAttribute(key,String(value));
  if (content != null) node.textContent = content;
  return node;
}
export function drawTrend(container, reading, rows, metric, selected, inspect, target=null) {
  const series = metrics[metric], width = 780, left = 62, right = 755, top = 23, bottom = 145;
  const values = rows.flatMap(r => series.map(([key])=>r[key])).filter(Number.isFinite);
  const low = metric === 'weight' && values.length ? Math.floor(Math.min(...values))-1 : metric==='deficit'?Math.min(0,...values):0;
  const high = Math.max(low+1,...values,...(metric==='deficit'&&target!=null?[target]:[]));
  const x = i => left + i*(right-left)/(rows.length-1);
  const y = v => bottom - (v-low)*(bottom-top)/(high-low);
  const svg = shape('svg',{viewBox:'0 0 '+width+' 175',role:'img','aria-label':series.map(s=>s[1]).join(' and ')+' over '+rows.length+' days'});
  for (let i=0;i<3;i++) {
    const value = low+(high-low)*i/2;
    svg.append(shape('line',{x1:left,x2:right,y1:y(value),y2:y(value),stroke:'#e2e5ec'}),shape('text',{x:left-8,y:y(value)+4,'text-anchor':'end'},Number(value.toFixed(1))));
  }
  svg.append(shape('line',{x1:x(selected),x2:x(selected),y1:top,y2:bottom,stroke:'#77839a','stroke-dasharray':'4 4'}));
  if(metric==='deficit'&&target!=null)svg.append(shape('line',{x1:left,x2:right,y1:y(target),y2:y(target),stroke:'#b08937','stroke-dasharray':'5 3'}));
  series.forEach(([key],index)=>{
    const color = ['#584cba','#178577'][index];let previous;
    rows.forEach((r,i)=>{
      if (Number.isFinite(r[key])) {
        if(previous!=null) svg.append(shape('line',{x1:x(i-1),y1:y(previous),x2:x(i),y2:y(r[key]),stroke:color,'stroke-width':3}));
        svg.append(shape('circle',{cx:x(i),cy:y(r[key]),r:i===selected?5:3,fill:color}));
      }
      previous = r[key];
    });
  });
  for(const index of [0,rows.length-1]) svg.append(shape('text',{x:x(index),y:168,'text-anchor':index?'end':'start'},rows[index].date));
  svg.onclick = event => {
    const point = svg.createSVGPoint();point.x=event.clientX;point.y=event.clientY;
    const local = point.matrixTransform(svg.getScreenCTM().inverse());
    inspect(Math.max(0,Math.min(rows.length-1,Math.round((local.x-left)*(rows.length-1)/(right-left)))));
  };
  const r=rows[selected];
  reading.textContent = [r.date,...series.map(([k,label,unit])=>label+' '+(r[k]==null?'—':Number(r[k].toFixed(2))+' '+unit)),...(metric==='energy'?[r.complete?'Food complete':'Food partial / missing']:[])].join(' · ');
  const legend=document.createElement('div');legend.className='trend-key';
  for(const [index,[,label,unit]] of series.entries()){
    const item=document.createElement('span');item.className='series-'+index;item.textContent=label+' ('+unit+')';legend.append(item);
  }
  if(values.length)container.replaceChildren(legend,svg);
  else {
    const empty=document.createElement('p');empty.className='empty-trend';empty.textContent='No observations in this window. Log an entry or load the 30-day example below.';
    container.replaceChildren(legend,empty);
  }
}
