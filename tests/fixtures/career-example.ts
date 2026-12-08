// Independence fixture only: no Career application, capability or production data.
export function contributionLabel(outcomes:readonly string[]):string {return outcomes.length===0?'No outcomes recorded':`${outcomes.length} outcomes recorded`;}
