import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ToolRegistry,
  runTool,
  toolRegistrationDigest,
  type ToolMetadata
} from '../../apps/agent-runtime/src/tools.js';

const baseMetadata: ToolMetadata = {
  id: 'synthetic.greeting',
  version: '1.0.0',
  owner: 'ar1a.synthetic',
  allowedCapabilities: ['planner', 'builder'],
  policyGrants: [],
  networkEgress: [],
  secrets: [],
  subprocess: false,
  maxExecutionMs: 1000,
  idempotency: 'pure',
  budget: 1,
  evidenceObligations: ['output digest', 'registration digest']
};

const inputSchema = z.strictObject({ name: z.string().min(1).max(40) });
const outputSchema = z.strictObject({
  greeting: z.string().min(1),
  tool: z.literal('synthetic.greeting@1.0.0')
});

function registryWith(overrides: Partial<ToolMetadata> = {}, run?: (input: unknown) => Promise<unknown>) {
  const registry = new ToolRegistry();
  registry.register({
    metadata: { ...baseMetadata, ...overrides },
    inputSchema,
    outputSchema,
    run:
      run ??
      (async (input) => {
        const { name } = input as { name: string };
        return { greeting: `Hello, ${name}. AR1A synthetic.`, tool: 'synthetic.greeting@1.0.0' };
      })
  });
  return registry;
}

describe('AR1A strict registered-tool enforcement', () => {
  it('runs a registered tool and returns stable digests', async () => {
    const registry = registryWith();
    const result = await runTool(registry, {
      id: 'synthetic.greeting',
      version: '1.0.0',
      input: { name: 'AR1A' },
      actor: 'builder'
    });
    expect(result.output).toEqual({ greeting: 'Hello, AR1A. AR1A synthetic.', tool: 'synthetic.greeting@1.0.0' });
    expect(result.registrationDigest).toBe(toolRegistrationDigest(registry.get('synthetic.greeting', '1.0.0')!));
    expect(result.inputDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(result.outputDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it('fails closed for an unregistered tool', async () => {
    await expect(
      runTool(registryWith(), { id: 'synthetic.unknown', version: '1.0.0', input: { name: 'x' }, actor: 'builder' })
    ).rejects.toThrow(/unregistered tool/);
  });

  it('fails closed for an undeclared capability', async () => {
    await expect(
      runTool(registryWith(), { id: 'synthetic.greeting', version: '1.0.0', input: { name: 'x' }, actor: 'verifier' })
    ).rejects.toThrow(/not allowed/);
  });

  it('fails closed for extra input fields', async () => {
    await expect(
      runTool(registryWith(), {
        id: 'synthetic.greeting',
        version: '1.0.0',
        input: { name: 'x', extra: true },
        actor: 'builder'
      })
    ).rejects.toThrow();
  });

  it('fails closed for network egress, secrets or subprocess requests', async () => {
    await expect(
      runTool(registryWith({ networkEgress: ['https://example.invalid'] }), {
        id: 'synthetic.greeting',
        version: '1.0.0',
        input: { name: 'x' },
        actor: 'builder'
      })
    ).rejects.toThrow(/network egress/);
    await expect(
      runTool(registryWith({ secrets: ['TOKEN'] }), {
        id: 'synthetic.greeting',
        version: '1.0.0',
        input: { name: 'x' },
        actor: 'builder'
      })
    ).rejects.toThrow(/secrets/);
    await expect(
      runTool(registryWith({ subprocess: true }), {
        id: 'synthetic.greeting',
        version: '1.0.0',
        input: { name: 'x' },
        actor: 'builder'
      })
    ).rejects.toThrow(/subprocess/);
  });

  it('fails closed when the budget is exhausted', async () => {
    await expect(
      runTool(registryWith(), {
        id: 'synthetic.greeting',
        version: '1.0.0',
        input: { name: 'x' },
        actor: 'builder',
        budget: 0
      })
    ).rejects.toThrow(/budget exhausted/);
  });

  it('fails closed on timeout', async () => {
    const registry = registryWith({ maxExecutionMs: 10 }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return { greeting: 'late', tool: 'synthetic.greeting@1.0.0' };
    });
    await expect(
      runTool(registry, { id: 'synthetic.greeting', version: '1.0.0', input: { name: 'x' }, actor: 'builder' })
    ).rejects.toThrow(/timeout/);
  });

  it('fails closed on output-schema mismatch', async () => {
    const registry = registryWith({}, async () => ({ greeting: 42, tool: 'synthetic.greeting@1.0.0' }));
    await expect(
      runTool(registry, { id: 'synthetic.greeting', version: '1.0.0', input: { name: 'x' }, actor: 'builder' })
    ).rejects.toThrow();
  });

  it('rejects duplicate registration and produces a deterministic registry digest', () => {
    const registry = registryWith();
    expect(() =>
      registry.register({
        metadata: baseMetadata,
        inputSchema,
        outputSchema,
        run: async () => ({ greeting: 'dup', tool: 'synthetic.greeting@1.0.0' })
      })
    ).toThrow(/already registered/);
    expect(registry.digest()).toBe(registryWith().digest());
  });
});
