import { z } from 'zod';
import type { Pool } from 'pg';
import type { View } from './views.js';

// Versioned trusted catalog entries. A new version requires its own opt-in.
export const featureId = z.enum(['note-card@1','trend-chart@1','health-journal@1','feature-lab@1','dark-mode@1']);
export const catalog = [{ id: 'note-card@1', name: 'Note cards', description: 'Add a personal note card to your page.', defaultEnabled: false },{id:'trend-chart@1',name:'Weight trend chart',description:'Seven daily points of the observed seven-day rolling average.',defaultEnabled:false },{id:'health-journal@1',name:'Tracking and visualisation',description:'Corrections, entry history, usual meals, day context and explicit targets.',defaultEnabled:false },{id:'feature-lab@1',name:'Feature lab',description:'Request a bounded AI Food change and follow its verified preview status.',defaultEnabled:false },{id:'dark-mode@1',name:'Dark mode',description:'Personal light, dark or device appearance.',defaultEnabled:false }] as const;
export async function userFeatures(pool: Pool, workspace: string, username: string) {
  const { rows } = await pool.query<{ feature_id: string; enabled: boolean }>(
    'SELECT DISTINCT ON (feature_id) feature_id, enabled FROM health_feature_choices WHERE workspace=$1 AND username=$2 ORDER BY feature_id, revision DESC',
    [workspace, username]
  );
  return catalog.map(feature => ({ ...feature, enabled: rows.find(row => row.feature_id === feature.id)?.enabled ?? false }));
}
export function unavailableFeatures(view: View, enabled: string[]) {
  if(view.schemaVersion!==2)return [];
  return [
    ...(view.nodes.some(n=>n.type==='healthTools')&&!enabled.includes('health-journal@1')?['health-journal@1']:[]),
    ...(view.nodes.some(n=>n.type==='callout')&&!enabled.includes('note-card@1')?['note-card@1']:[]),
    ...(view.nodes.some(n=>n.type==='trend')&&!enabled.includes('trend-chart@1')?['trend-chart@1']:[])
  ];
}
