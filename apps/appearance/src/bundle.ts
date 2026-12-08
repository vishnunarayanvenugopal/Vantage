import {darkPlan,validatePlan} from '../../feature-composition/src/plans.js';
// Only the installed bundle's read/render entry point executes automatically.
// Preference writes remain explicit authenticated user actions.
export function appearanceRenderBundle() {
 const nodes=darkPlan.nodes.filter(node=>['appearance.read','theme.resolve','theme.apply'].includes(node.capability));
 const validated=validatePlan({...darkPlan,nodes});
 if(validated.readiness!=='REGISTERED_PIECES')throw new Error('Appearance render bundle is incomplete');
 return {featureId:'dark-mode@1',version:'1.0.0',nodes:validated.plan.nodes.map(({id,capability,version,inputs})=>({id,capability,version,inputs}))};
}
