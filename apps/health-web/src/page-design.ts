import { z } from 'zod';

const id = z.string().regex(/^n[a-zA-Z0-9_-]{1,40}$/, 'Choose a content node ID starting with n.');
const label = z.string().trim().min(1).max(100);
const base = { id, parent: id.nullable() };
const containers = ['section', 'row', 'column'] as const;
export const nodeSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...base, type:z.literal('healthTools') }),
  z.strictObject({ ...base, type:z.literal('trend'), binding:z.literal('weight7') }),
  z.strictObject({ ...base, type: z.enum(containers), tone: z.enum(['plain', 'lavender', 'mint']).optional(), gap:z.enum(['compact','comfortable','spacious']).optional() }),
  z.strictObject({ ...base, type: z.enum(['heading', 'text', 'submit', 'callout']), text: label }),
  z.strictObject({ ...base, type: z.literal('field'), text: label, placeholder: label.optional() }),
  z.strictObject({ ...base, type: z.literal('form'), binding: z.enum(['foodLog', 'weightLog']) }),
  z.strictObject({ ...base, type: z.literal('display'), binding: z.enum(['energy','protein','meals','weight7','weight28','spend']) }),
  z.strictObject({ ...base, type: z.literal('list'), binding: z.literal('foodLog') })
]);
type Node = z.infer<typeof nodeSchema>;
export function checkPage(nodes: Node[], bindings: string[]): string | undefined {
  const byId = new Map(nodes.map(node => [node.id, node]));
  if (byId.size !== nodes.length) return 'Each component needs a unique ID.';
  const roots = nodes.filter(node => node.parent === null);
  if (roots.length !== 1 || roots[0]?.type !== 'section') return 'Keep one outer page section.';
  if(nodes.filter(n=>n.type==='healthTools').length>1)return 'Use one Health tools component.';
  const forms = new Map<string, string[]>();
  const used = new Set<string>(), roles = new Set<string>();
  for (const node of nodes) {
    const children = nodes.filter(child => child.parent === node.id);
    const container = ['section','row','column','form'].includes(node.type);
    if (container && !children.length) return 'Add content to each layout group or remove the empty group.';
    if (!container && children.length) return 'Only layout groups and forms can contain other components.';
    let ancestor = node, depth = 0, owner: Node | undefined;
    while (ancestor.parent !== null) {
      const parent = byId.get(ancestor.parent);
      if (!parent || ++depth > 6) return 'Keep components attached to the page and within six nesting levels.';
      if (parent.type === 'form') owner = parent;
      ancestor = parent;
    }
    if (node.type === 'field' || node.type === 'submit') {
      if (!owner) return 'Place fields and submit buttons inside a bound form.';
      if (node.type === 'submit' && /\b(delete|erase|export|sign out|log out|cancel|preview|undo)\b/i.test(node.text)) return 'This button saves an entry. Give it a label that describes saving.';
      if (owner.type === 'form' && owner.binding === 'weightLog' && node.type === 'field' && /\b(lb|lbs|pounds?)\b/i.test(node.text+' '+(node.placeholder ?? ''))) return 'The Weight command takes kilograms. Use kg in the field label and example.';
      const controls = forms.get(owner.id) ?? [];
      controls.push(node.type); forms.set(owner.id, controls);
    }
    if ('binding' in node) {
      if (owner) return 'Keep bound forms and data displays outside other forms.';
      const role = node.type + node.binding;
      if (roles.has(role)) return 'Use each bound display, list or form only once.';
      roles.add(role); used.add(node.binding);
    }
  }
  for (const node of nodes.filter(node => node.type === 'form')) {
    const controls = forms.get(node.id) ?? [];
    if (controls.sort().join() !== 'field,submit') return 'Each form needs exactly one labelled input and one submit button.';
  }
  if (bindings.length !== used.size || bindings.some(binding => !used.has(binding))) return 'Request only the data bindings present on this page.';
}
