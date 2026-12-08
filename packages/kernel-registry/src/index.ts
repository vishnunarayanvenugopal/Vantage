import { satisfies, validRange } from 'semver';
import { fail, type Contracts, type ModuleDefinition, type Policy } from '@life-os/kernel-contracts';
import { validatePolicy } from '@life-os/kernel-policy';
export class Registry {
  #modules = new Map<string, ModuleDefinition>();
  constructor(private readonly contracts: Contracts, private readonly policy: Policy) {}
  register(definition: ModuleDefinition): void {
    const manifest = validatePolicy(definition.manifest, this.policy);
    const key = `${manifest.id}@${manifest.version}`;
    if (this.#modules.has(key)) fail('immutable version already registered');
    if (Object.keys(definition.handlers).sort().join() !== [...manifest.provides].sort().join()) fail('manifest/handler mismatch');
    for (const capability of manifest.provides) if (!this.contracts[capability]) fail(`unknown capability: ${capability}`);
    for (const dep of manifest.dependencies) if (!validRange(dep.range)) fail('invalid dependency range');
    // Copy metadata so subsequent caller mutation cannot rewrite registered versions.
    this.#modules.set(key, { manifest: structuredClone(manifest), handlers: { ...definition.handlers } });
  }
  resolve(bundle: Readonly<Record<string, string>>): ReadonlyMap<string, ModuleDefinition> {
    const modules = new Map<string, ModuleDefinition>();
    for (const [id, version] of Object.entries(bundle)) {
      const found = this.#modules.get(`${id}@${version}`) ?? fail(`unknown version: ${id}@${version}`);
      modules.set(id, { manifest: structuredClone(found.manifest), handlers: { ...found.handlers } });
    }
    const providers = new Map<string, string>();
    for (const [id, mod] of modules) for (const cap of mod.manifest.provides) {
      if (providers.has(cap)) fail(`ambiguous provider: ${cap}`);
      providers.set(cap, id);
    }
    for (const [id, { manifest: m }] of modules) {
      if (new Set(m.dependencies.map(d => d.module)).size !== m.dependencies.length) fail('duplicate dependency');
      for (const dep of m.dependencies) {
        const target = modules.get(dep.module) ?? fail(`missing dependency: ${dep.module}`);
        if (!satisfies(target.manifest.version, dep.range)) fail('incompatible dependency version');
      }
      for (const req of m.requires) {
        const operation = this.contracts[req.capability] ?? fail('unknown required capability');
        const provider = providers.get(req.capability) ?? fail('missing capability provider');
        if (operation.contractVersion !== req.contractVersion || operation.semantics !== req.semantics) fail('incompatible capability contract');
        if (provider !== id && !m.dependencies.some(d => d.module === provider)) fail('undeclared provider dependency');
      }
    }
    const visited = new Set<string>(), visiting = new Set<string>();
    const visit = (id: string): void => {
      if (visiting.has(id)) fail('dependency cycle');
      if (visited.has(id)) return;
      visiting.add(id);
      for (const dep of modules.get(id)!.manifest.dependencies) visit(dep.module);
      visiting.delete(id); visited.add(id);
    };
    for (const id of modules.keys()) visit(id);
    return modules;
  }
}
