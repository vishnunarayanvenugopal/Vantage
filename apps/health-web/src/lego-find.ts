import { findLegos, slotsFor, type BlockConfig } from './blocks.js';
import { isLegacyCatalogId } from './page-spec.js';

function boundToLegacy(block: BlockConfig): boolean {
  if (block.legacy === true) return true;
  if (block.defaults?.source && isLegacyCatalogId(block.defaults.source)) return true;
  const locked = (slotsFor(block).query ?? []).filter(type => type.includes('@'));
  return locked.length > 0 && locked.every(isLegacyCatalogId);
}

export function runLegoFind(input: {
  group?: string;
  draw?: string;
  source?: string;
  fieldType?: string;
  type?: string;
  query?: string;
}): { summary: string; data: unknown } {
  const group = input.group?.trim();
  const draw = input.draw?.trim();
  const source = input.source?.trim();
  const fieldType = (input.fieldType ?? input.type)?.trim();
  const query = input.query?.trim();
  if (!group && !draw && !source && !fieldType && !query) {
    return { summary: 'Name a group, a draw, a field type, a query, or a source.', data: [] };
  }
  if (source && isLegacyCatalogId(source)) {
    return { summary: `${source} is retired. Read a saved table with tables.query@1 and the table name.`, data: [] };
  }
  const found = findLegos({
    ...(group ? { group } : {}),
    ...(draw ? { draw } : {}),
    ...(source ? { source } : {}),
    ...(fieldType ? { fieldType } : {}),
    ...(query ? { query } : {}),
    // A block that is bound to a legacy source is not offered. The model may not choose that source.
    leaveOut: boundToLegacy
  });
  const rows = found.slice(0, 24);
  const named = [
    group ? `group ${group}` : '',
    draw ? `draw ${draw}` : '',
    fieldType ? `fieldType ${fieldType}` : '',
    query ? `query ${query}` : '',
    source ? `source ${source}` : ''
  ].filter(Boolean).join(', ');
  return { summary: `${rows.length} legos for ${named}`, data: rows };
}
