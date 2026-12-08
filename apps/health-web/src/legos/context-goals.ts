import type { Pool } from 'pg';
import type { Context, ModuleDefinition } from '@life-os/kernel-contracts';
import { moduleManifest } from '@life-os/health-contracts';
import { contracts } from '@life-os/health-contracts/current';
import { insertDailyContext, insertHealthGoals, readDailyContextValue, readHealthGoalsValue } from '../store-adapter.js';

function callerOwner(ownerOf: ((context: Context) => string) | undefined, ctx: Context) {
    if (!ownerOf) return undefined;
    const owner = ownerOf(ctx);
    if (typeof owner !== 'string' || owner.length === 0) throw new Error('This read needs the caller owner and workspace');
    return owner;
}

export function contextModule(pool: Pool, ownerOf?: (context: Context) => string): ModuleDefinition {
    const manifest = moduleManifest('health.context', ['context.get', 'context.set'], [], [{ module: 'health.food', range: '^1.0.0' }], ['context.own'], ['context.own']);
    manifest.requires = [{ capability: 'food.current-list', contractVersion: 1, semantics: contracts['food.current-list'].semantics }];
    return { manifest, handlers: {
            async 'context.get'(input, ctx) {
                const q = contracts['context.get'].input.parse(input);
                return readDailyContextValue(pool, ctx.workspaceId, callerOwner(ownerOf, ctx), q.localDate);
            },
            async 'context.set'(input, ctx, broker) {
                const q = contracts['context.set'].input.parse(input);
                if (q.value.completeness === 'confirmed-zero' && (await broker.call('food.current-list', { localDate: q.localDate, timeZone: q.timeZone }) as unknown[]).length)
                    throw new Error('context conflicts with recorded food');
                await insertDailyContext(pool, ctx.workspaceId, callerOwner(ownerOf, ctx), q.localDate, JSON.stringify(q.value));
                return q.value;
            }
        } };
}
export function goalsModule(pool: Pool, ownerOf?: (context: Context) => string): ModuleDefinition {
    return { manifest: moduleManifest('health.goals', ['goals.get', 'goals.set'], [], [], ['goals.own'], ['goals.own']), handlers: {
            async 'goals.get'(input, ctx) {
                contracts['goals.get'].input.parse(input);
                return readHealthGoalsValue(pool, ctx.workspaceId, callerOwner(ownerOf, ctx));
            },
            async 'goals.set'(input, ctx) {
                const q = contracts['goals.set'].input.parse(input);
                await insertHealthGoals(pool, ctx.workspaceId, callerOwner(ownerOf, ctx), JSON.stringify(q.value));
                return q.value;
            }
        } };
}
