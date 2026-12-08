import { create } from '/candidate/src/food.mjs';
let text = ''; for await (const chunk of process.stdin) text += chunk;
try { const value = await create(JSON.parse(text)); console.log(JSON.stringify({ kind:'result', value })); }
catch (error) { console.log(JSON.stringify({kind:'error',message:error.message})); }
