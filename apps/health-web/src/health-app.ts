import {userFeatures} from './features.js';
import {compositionContracts,compositionModule} from '../../feature-composition/src/module.js';
import {appearanceContracts} from '../../appearance/src/contracts.js';
import {appearanceModule} from '../../appearance/src/module.js';
import {financeContracts} from '../../finance/src/contracts.js';
import {financeModule} from '../../finance/src/module.js';
import {syntheticFinanceRepository} from '../../finance/src/fixtures.js';
import type { FinanceRepository } from '../../finance/src/fixtures.js';
import { evolutionContracts } from '../../evolution/src/contracts.js';
import { evolutionModule } from '../../evolution/src/module.js';
import type { Pool } from 'pg';
import type { Context, Policy } from '@life-os/kernel-contracts';
import { Registry } from '@life-os/kernel-registry';
import { createRouter, localSessions } from '@life-os/kernel-router';
import { currentFoodModule } from '@life-os/lego-food';
import { nutritionModule } from '@life-os/lego-nutrition';
import { weightModule } from '@life-os/lego-weight';
import { dashboardModule } from '@life-os/lego-dashboard';
import { defaultBundle, policy } from '../../health-cli/src/app.js';
import { postgresFood } from '../../rollout/src/food-storage.js';
import { postgresWeight } from './storage.js';
import { contracts as healthContracts } from '@life-os/health-contracts/current';
const contracts={...healthContracts,...evolutionContracts,...appearanceContracts,...compositionContracts,...financeContracts};
import { contextModule, goalsModule } from './legos/context-goals.js';
import { currentNutritionModule, currentDashboardModule } from './legos/current-summary.js';

// Synthetic fixture owners are distinct from the shared demo workspace login.
import { fixtureOwners as financeOwners } from './fixture-owners.js';

export function webHealthApp(pool: Pool, workspaces: string[], ownerScoped = false, financeRepository: FinanceRepository = syntheticFinanceRepository()) {
    const issuedBase = localSessions(workspaces);
    const owners = new WeakMap<Context, string>();
    const issued = { validate: issuedBase.validate, issue(workspace: string, username: string) {
            const ctx = issuedBase.issue(workspace);
            owners.set(ctx, username);
            return ctx;
        } };
    function owner(context:Context) {
      const username=owners.get(context);
      if(!username)throw new Error('untrusted account owner');
      return username;
    }
    // The synthetic demo uses account-owner-scoped weight storage so two
    // accounts in the same workspace cannot read each other's readings. The
    // personal stable runtime keeps the legacy workspace-scoped behaviour.
    const weightOwner = ownerScoped ? owner : () => null;
    const food=currentFoodModule(pool,owner,postgresFood(pool,'1.0.0'));
    const extensions=[
      appearanceModule(pool,owner,async context=>(await userFeatures(pool,context.workspaceId,owner(context))).some(feature=>feature.id==='dark-mode@1'&&feature.enabled)),
      evolutionModule(pool,owner),compositionModule(),
      financeModule(financeRepository, owner, username => financeOwners[username] ?? username),
      contextModule(pool),goalsModule(pool),currentNutritionModule(),currentDashboardModule()
    ];
    // Reviewed Phase 1 synthetic extension allowlist. Kernel validation stays the authority.
    const allowed: Policy = { ...policy,
      'platform.composition':{ownerDomain:'platform.composition',versions:['1.0.0'],provides:Object.keys(compositionContracts),reads:[],writes:[]},
      'platform.appearance':{ownerDomain:'platform.appearance',versions:['1.0.0'],provides:Object.keys(appearanceContracts),reads:['appearance.preferences.own'],writes:['appearance.preferences.own']},
      'platform.evolution':{ownerDomain:'platform.evolution',versions:['1.0.0'],provides:Object.keys(evolutionContracts),reads:['evolution.requests.own'],writes:['evolution.requests.own']},
        'health.food': { ownerDomain: 'health.food', versions: ['1.2.0'], provides: ['food.create','food.list','food.catalog','food.current-list', 'food.history', 'food.revise', 'food.save-template', 'food.list-templates', 'food.log-template'], reads: ['food.catalog','food.entries.own', 'food.revisions.own', 'food.templates.own'], writes: ['food.entries.own', 'food.revisions.own', 'food.templates.own'] },
        'health.context': { ownerDomain: 'health.context', versions: ['1.0.0'], provides: ['context.get', 'context.set'], reads: ['context.own'], writes: ['context.own'] },
        'health.goals': { ownerDomain: 'health.goals', versions: ['1.0.0'], provides: ['goals.get', 'goals.set'], reads: ['goals.own'], writes: ['goals.own'] },
        'health.nutrition.current': { ownerDomain: 'health.nutrition.current', versions: ['1.0.0'], provides: ['nutrition.summarize-current'], reads: [], writes: [] },
        'health.dashboard.current': { ownerDomain: 'health.dashboard.current', versions: ['1.0.0'], provides: ['dashboard.current-summary'], reads: [], writes: [] },
        'finance.spend': { ownerDomain: 'finance.spend', versions: ['1.0.0'], provides: Object.keys(financeContracts), reads: ['finance.transactions.own'], writes: [] }
    };
    const registry = new Registry(contracts, allowed);
    for (const module of [food, nutritionModule(), weightModule(postgresWeight(pool), weightOwner), dashboardModule(), ...extensions])
        registry.register(module);
    const bundle = { ...defaultBundle, 'health.food': '1.2.0', ...Object.fromEntries(extensions.map(m => [m.manifest.id, m.manifest.version])) };
    return { router: createRouter(contracts, registry, bundle, issued.validate), issued, modules: [...registry.resolve(bundle).values()].map(m => ({ id: m.manifest.id, version: m.manifest.version, capabilities: m.manifest.provides })) };
}
