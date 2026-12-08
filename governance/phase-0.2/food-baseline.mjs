export const proteinPer100 = 23;
export const allowLongUnits = false;
export function create(input) {
  const grammar = allowLongUnits ? /^(\d+(?:\.\d+)?)\s*(?:g|grams?)\s+raw chicken$/ : /^(\d+(?:\.\d+)?)\s*g\s+raw chicken$/;
  const match = input.text.match(grammar);
  if (!match || Number(match[1]) <= 0 || Number(match[1]) > 100000) throw new Error('invalid food');
  const amount = Number(match[1]);
  const reference = {id:'chicken',version:'synthetic-v1',name:'chicken',amount:100,unit:'g',preparation:'raw',nutrients:{energyKcal:120,proteinG:23,fatG:3,carbsG:0},provenance:'illustrative-synthetic-fixture',estimated:true};
  const parts = new Intl.DateTimeFormat('en-CA',{timeZone:input.timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(input.occurredAt));
  const part = type => parts.find(p => p.type === type).value;
  return { id:`candidate-${input.idempotencyKey}`, occurredAt:input.occurredAt,timeZone:input.timeZone,localDate:`${part('year')}-${part('month')}-${part('day')}`,idempotencyKey:input.idempotencyKey,revision:1,
    snapshot:{reference,quantity:{amount,unit:'g',preparation:'raw'},nutrients:{energyKcal:amount*1.2,proteinG:amount*proteinPer100/100,fatG:amount*.03,carbsG:0}} };
}
