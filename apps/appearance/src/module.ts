import type { Pool } from 'pg';
import type { Context, ModuleDefinition } from '@life-os/kernel-contracts';
import { moduleManifest } from '@life-os/health-contracts';
import { appearanceContracts } from './contracts.js';
export function appearanceModule(pool: Pool, owner: (context: Context) => string, enabled: (context: Context) => Promise<boolean>): ModuleDefinition {
    return {
        manifest: moduleManifest('platform.appearance', Object.keys(appearanceContracts), [], [], ['appearance.preferences.own'], ['appearance.preferences.own']),
        handlers: {
            async 'appearance.get'(input, context) {
                appearanceContracts['appearance.get'].input.parse(input);
                const { rows } = await pool.query('SELECT mode FROM appearance_preferences WHERE workspace=$1 AND username=$2 ORDER BY revision DESC LIMIT 1', [context.workspaceId, owner(context)]);
                return { mode: rows[0]?.mode ?? 'light' };
            },
            async 'appearance.set'(input, context) {
                const choice = appearanceContracts['appearance.set'].input.parse(input);
                if (!await enabled(context))
                    throw new Error('feature disabled');
                await pool.query('INSERT INTO appearance_preferences(workspace,username,mode) VALUES($1,$2,$3)', [context.workspaceId, owner(context), choice.mode]);
                return choice;
            }
        }
    };
}
