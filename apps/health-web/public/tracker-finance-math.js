export const financeGroups={
  Essentials:['Housing','Groceries','Utilities','Transport','Healthcare'],
  Lifestyle:['Dining','Shopping','Travel','Entertainment'],
  Growth:['Education','Career','Giving'],
  Wealth:['Investments','Debt repayment'],
  Other:['Uncategorized']
};
export const flowKinds=['expense','income','transfer','investment'];
export const money=(minor,currency='INR')=>new Intl.NumberFormat('en-IN',{style:'currency',currency,maximumFractionDigits:2}).format(minor/100);
export function validateTransaction(row){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(row.date)||!Number.isSafeInteger(row.amountMinor)||row.amountMinor<=0)throw Error('Enter a date and a positive amount.');
  if(!flowKinds.includes(row.kind)||!String(row.account??'').trim()||!String(row.description??'').trim())throw Error('Enter a valid flow, account and description.');
  if(row.currency!=='INR')throw Error('This preview supports INR only.');
  if(row.kind==='transfer'&&(!row.toAccount||row.toAccount===row.account))throw Error('A transfer needs a different destination account.');
  if(row.kind==='expense'&&!(financeGroups[row.group]??[]).includes(row.category))throw Error('Choose a category within its group.');
  return row;
}
export function monthSummary(transactions,month){
  const monthRows=transactions.filter(row=>row.date.slice(0,7)===month&&row.status!=='void');
  const total=kind=>monthRows.filter(row=>row.kind===kind).reduce((sum,row)=>sum+row.amountMinor,0);
  const byGroup=Object.fromEntries(Object.keys(financeGroups).map(group=>[group,monthRows.filter(row=>row.kind==='expense'&&row.group===group).reduce((sum,row)=>sum+row.amountMinor,0)]));
  return {incomeMinor:total('income'),expenseMinor:total('expense'),investedMinor:total('investment'),transferMinor:total('transfer'),remainingMinor:total('income')-total('expense')-total('investment'),byGroup,coverage:monthRows.length};
}
export function portfolioSummary(holdings){
  let investedMinor=0,currentMinor=0,unpriced=0;
  for(const holding of holdings){
    if(!Number.isFinite(holding.units)||holding.units<0||!Number.isSafeInteger(holding.investedMinor)||holding.investedMinor<0)throw Error('Invalid holding quantity or cost.');
    investedMinor+=holding.investedMinor;
    if(Number.isSafeInteger(holding.navMicros)&&holding.navMicros>=0&&holding.navAsOf)currentMinor+=Math.round(holding.units*holding.navMicros/100);else unpriced++;
  }
  return {investedMinor,currentMinor:unpriced?null:currentMinor,gainMinor:unpriced?null:currentMinor-investedMinor,unpriced};
}
