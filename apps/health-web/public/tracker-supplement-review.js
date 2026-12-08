// Candidate lookup and human review are isolated from persistence.
export function setupSupplementResearch({onApprove}) {
  const $=id=>document.getElementById(id);
  let selected, inputs=[];
  const message=$('research-message');
  $('research-find').onclick=async()=>{
    $('research-results').replaceChildren();$('research-review').replaceChildren();$('research-approve').hidden=true;
    const brand=$('research-brand').value.trim(),product=$('research-product').value.trim();
    if(!brand||!product){message.textContent='Enter brand and product names first.';return;}
    message.textContent='Looking up matching labels…';
    try{
      const params=new URLSearchParams({brand,product});const response=await fetch('/tracker-research/search?'+params);
      const candidates=await response.json();if(!response.ok)throw Error(candidates.error);
      const matching=candidates.filter(c=>c.brand.toLowerCase().includes(brand.toLowerCase())&&c.product.toLowerCase().includes(product.toLowerCase()));
      message.textContent=matching.length?`Choose the exact label from ${matching.length} matching result(s).`:'No exact brand and product match. Check the package label and enter contents manually.';
      for(const candidate of matching){const button=document.createElement('button');button.type='button';button.className='quiet';button.textContent=`${candidate.brand} · ${candidate.product}${candidate.offMarket?' · older label':''}`;button.onclick=()=>choose(candidate);$('research-results').append(button);}
    }catch(error){message.textContent=error.message;}
  };
  async function choose(candidate){
    $('research-review').replaceChildren();$('research-approve').hidden=true;message.textContent='Loading label details…';
    try{
      const response=await fetch('/tracker-research/label?id='+encodeURIComponent(candidate.id));selected=await response.json();if(!response.ok)throw Error(selected.error);
      if(!selected.servingCount||!selected.ingredients.length)throw Error('This label has no usable serving size and ingredient amounts. Enter the package details manually.');
      $('supplement').elements.name.value=selected.brand+' '+selected.product;
      $('research-source').replaceChildren();const link=document.createElement('a');link.href=selected.sourceUrl;link.target='_blank';link.rel='noopener noreferrer';link.textContent='Open source label';$('research-source').append(link,document.createTextNode(` · label serving ${selected.servingCount} ${selected.servingUnit}; review against your package.`));
      const table=document.createElement('table');const head=document.createElement('tr');for(const name of ['Ingredient','Per label serving','Calculated for your daily units','Unit']){const th=document.createElement('th');th.textContent=name;head.append(th);}table.append(head);inputs=[];
      for(const ingredient of selected.ingredients){const tr=document.createElement('tr');const name=document.createElement('td');name.textContent=ingredient.name;const source=document.createElement('td');source.textContent=String(ingredient.amount);const amount=document.createElement('td');const input=document.createElement('input');input.type='number';input.min='0';input.step='any';input.setAttribute('aria-label',ingredient.name+' daily amount');amount.append(input);const unit=document.createElement('td');unit.textContent=ingredient.unit;tr.append(name,source,amount,unit);table.append(tr);inputs.push({ingredient,input});}
      $('research-review').append(table);$('research-approve').hidden=false;recalculate();message.textContent='Check the ingredients and edit any daily amount before approval.';
    }catch(error){message.textContent=error.message;}
  }
  function recalculate(){const quantity=Number($('supplement').elements.servings.value);if(!selected||!Number.isFinite(quantity)||quantity<=0)return;for(const {ingredient,input} of inputs)input.value=String(Math.round(ingredient.amount*quantity/selected.servingCount*10000)/10000);}
  $('supplement').elements.servings.addEventListener('input',recalculate);
  $('research-approve').onclick=()=>{
    const quantity=Number($('supplement').elements.servings.value);
    if(!Number.isFinite(quantity)||quantity<=0){message.textContent='Enter a positive daily quantity.';return;}
    if(inputs.some(({input})=>input.value===''||!Number.isFinite(Number(input.value))||Number(input.value)<0)){message.textContent='Review every daily amount.';return;}
    onApprove({source:selected.sourceUrl,brand:selected.brand,quantity,ingredients:inputs.map(({ingredient,input})=>({name:ingredient.name,amount:Number(input.value)/quantity,unit:ingredient.unit}))});
    $('research-approve').hidden=true;message.textContent='Values approved. Save the intake to add it to the table.';
  };
}
