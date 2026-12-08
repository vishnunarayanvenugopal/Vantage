// Trusted second verifier. Reads bounded JSON observations only, with no signing key.
import {readFileSync} from 'node:fs';
import {verifyDays} from './day-composition.js';
const suite=JSON.parse(readFileSync('/trusted/protected-suite.json','utf8'));
let input='';
for await(const chunk of process.stdin)input+=chunk;
try {
  const days=await verifyDays(JSON.parse(input),suite.expectedDays,suite.timeZone);
  console.log(JSON.stringify({passed:true,days}));
}catch{
  console.log(JSON.stringify({passed:false,days:[]}));
}
