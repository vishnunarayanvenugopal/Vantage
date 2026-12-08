import {analyze,type ImpactReport} from '../../../tooling/impact-cli/src/plan.js';
import {snapshot,type Snapshot} from '../../../tooling/impact-cli/src/snapshot.js';
import {sha} from '../../sandbox-runner/src/integrity.js';

export function candidateImpact(base:Snapshot,code:string):ImpactReport&{candidateBridge:unknown}{
  const entry='packages/lego-food/src/index.ts',isolated='packages/lego-food/src/phase04-candidate.mjs';
  if(!base.files[entry])throw new Error('Food owner missing from trusted analysis baseline');
  // Analysis-only materialization of the real verifier's Food handler substitution.
  // This import is NEVER executed on the host or installed into the active application.
  const head=snapshot({...base.files,[entry]:base.files[entry]+"\nimport './phase04-candidate.mjs';\n",[isolated]:code},
    {kind:'synthetic',reference:'isolated-food-handler-projection'});
  const report=analyze(base,head);
  if(!report.impactedModules.includes('health.food')||!report.selectedTests.length)throw new Error('impact bridge could not resolve Food owner');
  return {...report,candidateBridge:{source:'src/food.mjs',projection:isolated,sourceDigest:sha(code),
    executor:'Phase 0.2 separate candidate/verifier containers',
    enforcement:'Run the complete protected Food acceptance and real Health composition oracle. Never execute selected Vitest against hostile code.',
    coverageLimit:'Selected Vitest files are advisory coverage demand, not a claim that every Vitest assertion runs in the separate wire verifier. Unknowns retain conservative full selection.'}};
}
