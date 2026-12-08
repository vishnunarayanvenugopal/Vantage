import { fail, manifestSchema, type Manifest, type Policy } from '@life-os/kernel-contracts';
export function validatePolicy(input: unknown, policy: Policy): Manifest {
  const m = manifestSchema.parse(input);
  const approved = policy[m.id] ?? fail(`unapproved module: ${m.id}`);
  if (m.ownerDomain !== approved.ownerDomain || !approved.versions.includes(m.version)) fail('unapproved owner/version');
  for (const key of ['provides', 'reads', 'writes'] as const) {
    if (new Set(m[key]).size !== m[key].length || m[key].some(value => !approved[key].includes(value))) fail(`forbidden ${key}`);
  }
  if (m.networkEgress.length || m.secrets.length || m.subprocesses) fail('forbidden side effects');
  if (m.schemaRange[0] > m.schemaRange[1] || !(m.schemaRange[0] <= 1 && m.schemaRange[1] >= 1)) fail('unsupported data schema');
  return m;
}
