import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Context, ModuleDefinition } from '@life-os/kernel-contracts';
import { dateInZone, moduleManifest } from '@life-os/health-contracts';
import { foodModule,parseFoodText,syntheticCatalog, type FoodRepository } from './index.js';
import { contracts, currentEntry } from '@life-os/health-contracts/current';
import { z } from 'zod';
type Entry = z.infer<typeof currentEntry>;
export function currentFoodModule(pool: Pool, owner: (ctx: Context) => string, repository:FoodRepository): ModuleDefinition {
    async function transaction<T>(workspace: string, action: (db: PoolClient) => Promise<T>) {
        const db = await pool.connect();
        try {
            await db.query('BEGIN');
            await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ['food-current:' + workspace]);
            const result = await action(db);
            await db.query('COMMIT');
            return result;
        }
        catch (error) {
            await db.query('ROLLBACK');
            throw error;
        }
        finally {
            db.release();
        }
    }
    async function history(db: PoolClient, workspace: string, id: string) {
        const original = await db.query('SELECT entry FROM food_entries WHERE workspace=$1 AND entry->>\'id\'=$2', [workspace, id]);
        if (!original.rows[0])
            throw new Error('entry unavailable');
        const revisions = await db.query('SELECT entry FROM food_revisions WHERE workspace=$1 AND entry_id=$2 ORDER BY revision', [workspace, id]);
        return [currentEntry.parse({ ...original.rows[0].entry, deleted: false }), ...revisions.rows.map(row => currentEntry.parse(row.entry))];
    }
    async function receipt(db: PoolClient, workspace: string, kind: string, input: unknown, action: () => Promise<unknown>) {
        const command = input as {
            idempotencyKey: string;
        }, fingerprint = JSON.stringify(input);
        const old = await db.query('SELECT fingerprint,result FROM food_receipts WHERE workspace=$1 AND kind=$2 AND retry_key=$3', [workspace, kind, command.idempotencyKey]);
        if (old.rows[0]) {
            if (old.rows[0].fingerprint !== fingerprint)
                throw new Error('idempotency conflict');
            return old.rows[0].result;
        }
        const result = await action();
        await db.query('INSERT INTO food_receipts(workspace,kind,retry_key,fingerprint,result) VALUES($1,$2,$3,$4,$5)', [workspace, kind, command.idempotencyKey, fingerprint, JSON.stringify(result)]);
        return result;
    }
    const base=foodModule('1.1.0',repository);
    const provides = [...base.manifest.provides,'food.catalog','food.current-list', 'food.history', 'food.revise', 'food.save-template', 'food.list-templates', 'food.log-template'];
    const manifest = moduleManifest('health.food', provides, [], [{ module: 'health.nutrition', range: '^1.0.0' }], ['food.catalog','food.entries.own', 'food.revisions.own', 'food.templates.own'], ['food.entries.own', 'food.revisions.own', 'food.templates.own']);
    manifest.version='1.2.0';
    manifest.requires = [{ capability: 'nutrition.calculate', contractVersion: 1, semantics: contracts['nutrition.calculate'].semantics }];
    return { manifest, handlers: { ...base.handlers,
            async 'food.catalog'(input) {
              contracts['food.catalog'].input.parse(input);
              return syntheticCatalog().map(item=>({...item,aliases:item.id==='eggs'?['whole eggs','count eggs']:item.id==='chicken'?['g raw chicken','grams raw chicken']:item.id==='rice'?['g cooked rice','grams cooked rice']:['ml milk']}));
            },
            async 'food.current-list'(input, ctx) {
                const q = contracts['food.current-list'].input.parse(input);
                const { rows } = await pool.query("SELECT COALESCE((SELECT r.entry FROM food_revisions r WHERE r.workspace=f.workspace AND r.entry_id=f.entry->>'id' ORDER BY revision DESC LIMIT 1),f.entry || '{\"deleted\":false}'::jsonb) AS entry FROM food_entries f WHERE workspace=$1", [ctx.workspaceId]);
                return rows.map(row => currentEntry.parse(row.entry)).filter(e => !e.deleted && dateInZone(e.occurredAt, q.timeZone) === q.localDate);
            },
            async 'food.history'(input, ctx) {
                const q = contracts['food.history'].input.parse(input);
                return transaction(ctx.workspaceId, async (db) => {
                    if ('entryId' in q)
                        return history(db, ctx.workspaceId, q.entryId);
                    const originals = await db.query('SELECT entry FROM food_entries WHERE workspace=$1', [ctx.workspaceId]);
                    const selected = originals.rows.filter(row => dateInZone(row.entry.occurredAt, q.timeZone) === q.localDate);
                    const result: Entry[] = [];
                    for (const row of selected)
                        result.push(...await history(db, ctx.workspaceId, row.entry.id));
                    return result;
                });
            },
            async 'food.revise'(input, ctx, broker) {
                const q = contracts['food.revise'].input.parse(input);
                if ((q.action === 'replace') !== Boolean(q.text))
                    throw new Error('invalid revision action');
                return transaction(ctx.workspaceId, db => receipt(db, ctx.workspaceId, 'revise', q, async () => {
                    const prior = (await history(db, ctx.workspaceId, q.entryId)).at(-1)!;
                    if (prior.revision !== q.expectedRevision || prior.deleted)
                        throw new Error('revision conflict');
                    const snapshot = q.action === 'delete' ? prior.snapshot : await broker.call('nutrition.calculate', parseFoodText(q.text!, '1.1.0'));
                    const next = currentEntry.parse({ ...prior, snapshot, revision: prior.revision + 1, deleted: q.action === 'delete' });
                    await db.query('INSERT INTO food_revisions(workspace,entry_id,revision,entry) VALUES($1,$2,$3,$4)', [ctx.workspaceId, next.id, next.revision, JSON.stringify(next)]);
                    return next;
                }));
            },
            async 'food.save-template'(input, ctx, broker) {
                const q = contracts['food.save-template'].input.parse(input);
                for(const item of q.items) await broker.call('nutrition.calculate',parseFoodText(item,'1.1.0'));
                return transaction(ctx.workspaceId, db => receipt(db, ctx.workspaceId, 'template:' + owner(ctx), q, async () => {
                    const old = await db.query('SELECT COALESCE(MAX(version),0) AS version FROM food_templates WHERE workspace=$1 AND username=$3 AND name=$2', [ctx.workspaceId, q.name, owner(ctx)]);
                    const result = { name: q.name, items: q.items, version: Number(old.rows[0].version) + 1 };
                    await db.query('INSERT INTO food_templates(workspace,name,version,template,username) VALUES($1,$2,$3,$4,$5)', [ctx.workspaceId, q.name, result.version, JSON.stringify(result), owner(ctx)]);
                    return result;
                }));
            },
            async 'food.list-templates'(input, ctx) {
                contracts['food.list-templates'].input.parse(input);
                return (await pool.query('SELECT DISTINCT ON(name) template FROM food_templates WHERE workspace=$1 AND username=$2 ORDER BY name,version DESC', [ctx.workspaceId, owner(ctx)])).rows.map(row => row.template);
            },
            async 'food.log-template'(input, ctx, broker) {
                const q = contracts['food.log-template'].input.parse(input);
                return transaction(ctx.workspaceId, db => receipt(db, ctx.workspaceId, 'log-template:' + owner(ctx), q, async () => {
                    const result = await db.query('SELECT template FROM food_templates WHERE workspace=$1 AND name=$2 AND version=$3 AND username=$4', [ctx.workspaceId, q.name, q.version, owner(ctx)]);
                    if (!result.rows[0])
                        throw new Error('entry unavailable');
                    const entries: Entry[] = [];
                    for (const text of result.rows[0].template.items as string[]) {
                        const key = 'template-' + randomUUID();
                        const snapshot = await broker.call('nutrition.calculate', parseFoodText(text, '1.1.0'));
                        const entry = currentEntry.parse({ id: 'food-' + randomUUID(), occurredAt: q.occurredAt, timeZone: q.timeZone, localDate: dateInZone(q.occurredAt, q.timeZone), snapshot, idempotencyKey: key, revision: 1, deleted: false });
                        const { deleted: _, ...legacy } = entry;
                        void _;
                        const command = { text, occurredAt: q.occurredAt, timeZone: q.timeZone, idempotencyKey: key };
                        await db.query('INSERT INTO food_entries(workspace,retry_key,fingerprint,entry) VALUES($1,$2,$3,$4)', [ctx.workspaceId, key, JSON.stringify(command), JSON.stringify(legacy)]);
                        entries.push(entry);
                    }
                    return entries;
                }));
            }
        } };
}
