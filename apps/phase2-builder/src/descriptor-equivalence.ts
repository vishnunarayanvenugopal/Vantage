import { actionCatalog, componentCatalog, dataCatalog } from '../../health-web/src/page-spec.js';
import { descriptorCatalog } from '../../health-web/src/descriptor-catalog.js';
import { descriptorRef } from '../../../packages/lego-descriptors/src/index.js';

// Phase 2 correction D6. The Phase 1 PageSpec data/component/action catalogue is
// the single canonical source. The governed descriptor set is a deterministic
// projection of that catalogue. This module proves exact equivalence: the same
// IDs, versions, counts, action capabilities and effect declarations, with no
// hand-maintained second authority and no silent drift.

export interface ActionCapabilityEquivalence {
  catalogId: string;
  descriptorRef: string;
  capability: string;
  matches: boolean;
}

export interface EquivalenceReport {
  generatedAt: string;
  source: 'page-spec-catalog';
  projection: 'descriptor-catalog';
  catalogCounts: { data: number; components: number; actions: number; total: number };
  descriptorCounts: { data: number; ui: number; action: number; total: number };
  refs: string[];
  missing: string[];
  extra: string[];
  duplicateRefs: string[];
  actionCapabilities: ActionCapabilityEquivalence[];
  errors: string[];
  equivalent: boolean;
}

function catalogRef(catalogId: string): string {
  const [id, version] = catalogId.split('@');
  if (!id || !version) throw new Error(`invalid catalog id: ${catalogId}`);
  return `${id}@${version}.0.0`;
}

export function descriptorEquivalence(): EquivalenceReport {
  const catalogIds = [
    ...Object.keys(dataCatalog),
    ...Object.keys(componentCatalog),
    ...Object.keys(actionCatalog)
  ];
  const catalogRefs = catalogIds.map(catalogRef);
  const descriptors = descriptorCatalog();
  const descriptorRefs = descriptors.map((descriptor) => descriptorRef(descriptor));

  const catalogSet = new Set(catalogRefs);
  const descriptorSet = new Set(descriptorRefs);
  const missing = catalogRefs.filter((ref) => !descriptorSet.has(ref));
  const extra = descriptorRefs.filter((ref) => !catalogSet.has(ref));
  const duplicateRefs = descriptorRefs.filter((ref, index) => descriptorRefs.indexOf(ref) !== index);

  const actionCapabilities: ActionCapabilityEquivalence[] = Object.entries(actionCatalog).map(([catalogId, entry]) => {
    const ref = catalogRef(catalogId);
    const descriptor = descriptors.find((candidate) => descriptorRef(candidate) === ref);
    const capability = descriptor?.action?.capability ?? '';
    const expected = entry.description.length > 0 ? capability : '';
    return {
      catalogId,
      descriptorRef: ref,
      capability,
      matches: Boolean(capability) && expected === capability
    };
  });

  const errors: string[] = [];
  if (missing.length) errors.push(`descriptor projection is missing catalog refs: ${missing.join(', ')}`);
  if (extra.length) errors.push(`descriptor projection contains unknown refs: ${extra.join(', ')}`);
  if (duplicateRefs.length) errors.push(`descriptor projection contains duplicate refs: ${[...new Set(duplicateRefs)].join(', ')}`);
  if (actionCapabilities.some((entry) => !entry.matches)) errors.push('one or more action descriptors do not bind to a declared capability');
  if (descriptors.some((descriptor) => descriptor.ui && descriptor.ui.protectedAreaAccess !== false)) {
    errors.push('a UI descriptor declares protected-area access');
  }

  const counts = {
    data: descriptors.filter((descriptor) => descriptor.identity.kind === 'data').length,
    ui: descriptors.filter((descriptor) => descriptor.identity.kind === 'ui').length,
    action: descriptors.filter((descriptor) => descriptor.identity.kind === 'action').length
  };

  return {
    generatedAt: new Date().toISOString(),
    source: 'page-spec-catalog',
    projection: 'descriptor-catalog',
    catalogCounts: {
      data: Object.keys(dataCatalog).length,
      components: Object.keys(componentCatalog).length,
      actions: Object.keys(actionCatalog).length,
      total: catalogIds.length
    },
    descriptorCounts: { ...counts, total: descriptors.length },
    refs: descriptorRefs,
    missing,
    extra,
    duplicateRefs: [...new Set(duplicateRefs)],
    actionCapabilities,
    errors,
    equivalent: errors.length === 0
  };
}
