import type { z } from 'zod';
import { fail, type Context, type Contracts } from '@life-os/kernel-contracts';
import type { Registry } from '@life-os/kernel-registry';
// Local fixture sessions are issued by the composition root, never deserialized from commands.
export function localSessions(allowedWorkspaces: readonly string[]) {
  const issued = new WeakSet<Context>();
  return {
    issue(workspaceId: string): Context {
      if (!allowedWorkspaces.includes(workspaceId)) fail('workspace not authorized');
      const context = Object.freeze({ workspaceId }); issued.add(context); return context;
    },
    validate(context: Context): void { if (!issued.has(context)) fail('untrusted context'); }
  };
}
export function createRouter<C extends Contracts>(contracts: C, registry: Registry, bundle: Readonly<Record<string, string>>, validateContext: (ctx: Context) => void) {
  const modules = registry.resolve(bundle);
  const providers = new Map([...modules.values()].flatMap(m => m.manifest.provides.map(cap => [cap, m] as const)));
  async function dispatch(capability: string, input: unknown, context: Context, caller?: string): Promise<unknown> {
    validateContext(context);
    const operation = contracts[capability] ?? fail(`unknown capability: ${capability}`);
    const provider = providers.get(capability) ?? fail('capability unavailable');
    if (caller && !modules.get(caller)!.manifest.requires.some(req => req.capability === capability)) fail('undeclared capability call');
    const handler = provider.handlers[capability] ?? fail('missing handler');
    const output = await handler(operation.input.parse(input), context, {
      call: (target, value) => dispatch(target, value, context, provider.manifest.id)
    });
    return operation.output.parse(output);
  }
  return {
    call<K extends keyof C & string>(capability: K, input: z.input<C[K]['input']>, context: Context): Promise<z.output<C[K]['output']>> {
      return dispatch(capability, input, context) as Promise<z.output<C[K]['output']>>;
    }
  };
}
