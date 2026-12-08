// Recovery is a user-chosen reflection. It does not infer motivation from missing logs.
export function renderRecovery(container, date, saved, onSave) {
  const make=(tag,content)=>{const el=document.createElement(tag);el.textContent=content;return el;};
  const heading=make('h2','Return to your rhythm');
  const intro=make('p','A day or a week away does not erase earlier work. You can resume with one ordinary action today.');
  const context=make('label','Time away');const length=document.createElement('select');
  for(const choice of ['One day','About a week','Longer'])length.add(new globalThis.Option(choice,choice));
  const actionLabel=make('label','An easy way back');const action=document.createElement('select');
  for(const choice of ['Log my next meal normally','Plan my next training session','Record where I am today','Rest and resume when ready'])action.add(new globalThis.Option(choice,choice));
  const whenLabel=make('label','When I will start');const when=document.createElement('select');
  for(const choice of ['At my next meal','At my next planned session','Tomorrow','When I feel ready'])when.add(new globalThis.Option(choice,choice));
  if(saved){length.value=saved.length;action.value=saved.action;when.value=saved.when??'When I feel ready';}
  const response=make('p','');response.className='recovery-response';
  const update=()=>{response.textContent=length.value==='One day'?'One day is one observation. Continue from the next meal or activity.':'A break can interrupt a routine. Start from your current day, with a manageable step. There is no lost streak to repair.';};
  length.onchange=update;update();
  const button=make('button',saved?'Update my return plan':'Save my return plan');button.type='button';
  const savedText=make('output',saved?`Saved for ${date}: ${saved.action}`:'');
  button.onclick=()=>{onSave({date,length:length.value,action:action.value,when:when.value});savedText.textContent=`${when.value}: ${action.value}`;button.textContent='Update my return plan';};
  context.append(length);actionLabel.append(action);whenLabel.append(when);
  container.replaceChildren(heading,intro,context,actionLabel,whenLabel,response,button,savedText);
}
