#!/usr/bin/env node
/**
 * 180-Scenario Conversation Evaluation Harness for Vantage.
 *
 * Default Safe Mode (--dry-run, when --execute is NOT passed):
 *   - Validates all 180 scenarios in tooling/conversation-scenarios-180.json
 *   - Computes upfront token, quota & cost estimates across GCP Vertex AI,
 *     Gemini Free Tier, and Custom/OpenAI-compatible providers
 *   - Prints category counts & Markdown cost table and exits 0 with 0 LLM calls.
 *
 * Execution Mode (--execute):
 *   node tooling/run-180-conversation-eval.mjs --execute \
 *     --provider=vertex|gemini-free|openai-compatible \
 *     [--limit=N] [--category=<cat>] [--out=/tmp/vantage-180-eval-report.md]
 */

import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');
const SCENARIOS_PATH = join(__dirname, 'conversation-scenarios-180.json');

const VALID_CATEGORIES = [
  'food_logging',
  'weight_physique',
  'muscle_training',
  'create_tracker',
  'modify_tracker_data',
  'dashboards_visuals',
  'coaching_vague_edge'
];

const EXPECTED_CATEGORY_COUNTS = {
  food_logging: 35,
  weight_physique: 25,
  muscle_training: 30,
  create_tracker: 25,
  modify_tracker_data: 25,
  dashboards_visuals: 20,
  coaching_vague_edge: 20
};

const KNOWN_BUILTIN_TOOLS = new Set([
  'table.query',
  'table.change',
  'calculation.run',
  'formula.run',
  'starter.list',
  'profile.save',
  'entry.propose',
  'tracker.propose',
  'workspace.snapshot',
  'tracker.list',
  'tracker.read',
  'tracker.design',
  'table.improve',
  'table.restore',
  'tracker.correct',
  'tracker.revise',
  'view.current',
  'view.compose',
  'data.read',
  'lego.find',
  'web.lookup',
  'web.read',
  'page.insight',
  'page.show',
  'page.list',
  'page.open',
  'page.add_block',
  'block.save',
  'block.promote',
  'record.add',
  'measure.link',
  'page.save',
  'note.remember',
  'note.forget',
  'journal.export',
  'page.hide',
  'change.confirm',
  'change.cancel',
  'entry.remove'
]);

const MUTATING_OR_STAGING_TOOLS = new Set([
  'tracker.propose',
  'entry.propose',
  'tracker.design',
  'table.improve',
  'table.restore',
  'tracker.correct',
  'tracker.revise',
  'table.change',
  'entry.remove',
  'page.add_block',
  'page.save',
  'block.save',
  'block.promote',
  'record.add',
  'measure.link',
  'profile.save',
  'note.remember',
  'note.forget',
  'change.confirm',
  'change.cancel'
]);

const CALLS_PER_TURN = 2.1;
const INPUT_TOKENS_PER_CALL = 3200;
const OUTPUT_TOKENS_PER_CALL = 240;
const USD_TO_INR = 85;
const GCP_FREE_CREDIT_INR = 13000;
const GEMINI_FREE_DAILY_CAP = 200;

function parseArgs(argv) {
  const opts = {
    execute: false,
    dryRun: false,
    provider: 'vertex',
    scenarios: null,
    limit: null,
    category: null,
    out: '/tmp/vantage-180-eval-report.md',
    zone: 'Asia/Kolkata',
    help: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--execute') {
      opts.execute = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--provider' || arg.startsWith('--provider=')) {
      const val = arg === '--provider' ? argv[++i] : arg.slice('--provider='.length);
      opts.provider = String(val ?? '').trim();
    } else if (arg === '--scenarios' || arg.startsWith('--scenarios=')) {
      const val = arg === '--scenarios' ? argv[++i] : arg.slice('--scenarios='.length);
      if (!val) throw new Error('Missing value for --scenarios');
      opts.scenarios = resolve(val);
    } else if (arg === '--limit' || arg.startsWith('--limit=')) {
      const val = arg === '--limit' ? argv[++i] : arg.slice('--limit='.length);
      const parsed = Number(val);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --limit value: ${val}`);
      }
      opts.limit = parsed;
    } else if (arg === '--category' || arg.startsWith('--category=')) {
      const val = arg === '--category' ? argv[++i] : arg.slice('--category='.length);
      opts.category = String(val ?? '').trim();
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      const val = arg === '--out' ? argv[++i] : arg.slice('--out='.length);
      if (!val) throw new Error('Missing value for --out');
      opts.out = resolve(val);
    } else if (arg === '--zone' || arg.startsWith('--zone=')) {
      const val = arg === '--zone' ? argv[++i] : arg.slice('--zone='.length);
      if (!val) throw new Error('Missing value for --zone');
      opts.zone = val;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.dryRun) opts.execute = false;
  if (!['vertex', 'gemini-free', 'openai-compatible'].includes(opts.provider)) {
    throw new Error(`Invalid --provider "${opts.provider}". Expected: vertex | gemini-free | openai-compatible`);
  }
  if (opts.category && !VALID_CATEGORIES.includes(opts.category)) {
    throw new Error(`Invalid --category "${opts.category}". Valid: ${VALID_CATEGORIES.join(', ')}`);
  }
  return opts;
}

function loadAndValidateScenarios(path = SCENARIOS_PATH, isCustom = false) {
  const raw = readFileSync(path, 'utf8');
  const scenarios = JSON.parse(raw);
  if (!Array.isArray(scenarios)) {
    throw new Error('Scenarios file must contain a JSON array');
  }
  if (!isCustom && scenarios.length < 180) {
    throw new Error(`Expected at least 180 scenarios, found ${scenarios.length}`);
  }
  if (isCustom && scenarios.length === 0) {
    throw new Error('Custom scenarios file must contain at least 1 scenario');
  }

  const seenIds = new Set();
  const categoryCounts = Object.fromEntries(VALID_CATEGORIES.map(c => [c, 0]));
  const errors = [];

  scenarios.forEach((item, index) => {
    const expectedId = `TC-${String(index + 1).padStart(3, '0')}`;
    if (!item || typeof item !== 'object') {
      errors.push(`Index ${index}: must be an object`);
      return;
    }
    if (typeof item.id !== 'string' || !/^TC-\d{3}$/.test(item.id)) {
      errors.push(`Index ${index}: invalid id "${String(item.id)}"`);
    } else {
      if (seenIds.has(item.id)) errors.push(`Duplicate id: ${item.id}`);
      if (!isCustom && item.id !== expectedId) errors.push(`Expected id ${expectedId} at index ${index}, got ${item.id}`);
      seenIds.add(item.id);
    }

    if (typeof item.category !== 'string' || !VALID_CATEGORIES.includes(item.category)) {
      errors.push(`${item.id ?? index}: invalid category "${String(item.category)}"`);
    } else {
      categoryCounts[item.category] += 1;
    }

    if (typeof item.title !== 'string' || !item.title.trim()) {
      errors.push(`${item.id ?? index}: missing non-empty title`);
    }

    if (!Array.isArray(item.turns) || item.turns.length === 0 || item.turns.some(t => typeof t !== 'string' || !t.trim())) {
      errors.push(`${item.id ?? index}: turns must be a non-empty array of non-empty strings`);
    }

    if (!Array.isArray(item.expectedToolsAny)) {
      errors.push(`${item.id ?? index}: expectedToolsAny must be an array`);
    } else {
      for (const toolName of item.expectedToolsAny) {
        if (typeof toolName !== 'string' || !KNOWN_BUILTIN_TOOLS.has(toolName)) {
          errors.push(`${item.id ?? index}: unknown tool "${String(toolName)}" in expectedToolsAny`);
        }
      }
    }

    if (typeof item.expectsVisual !== 'boolean') {
      errors.push(`${item.id ?? index}: expectsVisual must be boolean`);
    }
    if (typeof item.expectsSavedOrStaged !== 'boolean') {
      errors.push(`${item.id ?? index}: expectsSavedOrStaged must be boolean`);
    }
  });

  if (!isCustom) {
    for (const [cat, expectedCount] of Object.entries(EXPECTED_CATEGORY_COUNTS)) {
      if (categoryCounts[cat] < expectedCount) {
        errors.push(`Category ${cat}: expected at least ${expectedCount} cases, got ${categoryCounts[cat]}`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Scenario validation failed:\n- ${errors.slice(0, 20).join('\n- ')}`);
  }

  return scenarios;
}

function computeEstimates(scenarios) {
  const scenarioCount = scenarios.length;
  const totalTurns = scenarios.reduce((sum, item) => sum + item.turns.length, 0);
  const estimatedCalls = Math.round(totalTurns * CALLS_PER_TURN);
  const estimatedInputTokens = estimatedCalls * INPUT_TOKENS_PER_CALL;
  const estimatedOutputTokens = estimatedCalls * OUTPUT_TOKENS_PER_CALL;

  const calcModelCost = (inPer1M, outPer1M) => {
    const usd = (estimatedInputTokens / 1_000_000) * inPer1M + (estimatedOutputTokens / 1_000_000) * outPer1M;
    const inr = usd * USD_TO_INR;
    const creditPct = (inr / GCP_FREE_CREDIT_INR) * 100;
    return { usd, inr, creditPct };
  };

  const avgCallsPerScenario = estimatedCalls / Math.max(1, scenarioCount);
  const freeTierMaxScenariosPerDay = Math.floor(GEMINI_FREE_DAILY_CAP / avgCallsPerScenario);

  return {
    scenarioCount,
    totalTurns,
    estimatedCalls,
    estimatedInputTokens,
    estimatedOutputTokens,
    vertexLite: calcModelCost(0.10, 0.40),
    vertexFlash: calcModelCost(0.15, 0.60),
    freeTierMaxScenariosPerDay
  };
}

function formatInt(n) {
  return new Intl.NumberFormat('en-US').format(n);
}

function printDryRunSummary(allScenarios, selectedScenarios, opts) {
  const est = computeEstimates(selectedScenarios);
  const lines = [];

  lines.push('# Vantage Conversation Evaluation — Dry-Run Estimate');
  lines.push('');
  lines.push(`- **Validation**: PASS (${allScenarios.length} scenarios valid${opts.scenarios ? ` from \`${opts.scenarios}\`` : ', IDs TC-001..TC-180 verified'}, 0 LLM calls executed)`);
  if (opts.category || opts.limit) {
    lines.push(`- **Active Filter**: ${selectedScenarios.length} scenarios selected` +
      `${opts.category ? ` (category=${opts.category})` : ''}` +
      `${opts.limit ? ` (limit=${opts.limit})` : ''}`);
  }
  lines.push(`- **Workload Estimate**: ${est.scenarioCount} scenarios, ${est.totalTurns} user turns, ~${formatInt(est.estimatedCalls)} model calls (${CALLS_PER_TURN} calls/turn)`);
  lines.push(`- **Token Estimate**: ~${formatInt(est.estimatedInputTokens)} input tokens (${formatInt(INPUT_TOKENS_PER_CALL)}/call) + ~${formatInt(est.estimatedOutputTokens)} output tokens (${formatInt(OUTPUT_TOKENS_PER_CALL)}/call)`);
  lines.push('');
  lines.push('## Upfront Token, Quota & Cost Comparison');
  lines.push('');
  lines.push('| Provider / Model | Pricing (per 1M tokens) | Est. USD | Est. INR (`₹`) | % of ₹13,000 GCP Credit | Out-of-Pocket | Quota / Notes |');
  lines.push('|---|---|---:|---:|---:|---:|---|');
  lines.push(
    `| **GCP Vertex AI \`gemini-2.5-flash-lite\`** | $0.10 in / $0.40 out | $${est.vertexLite.usd.toFixed(4)} | ₹${est.vertexLite.inr.toFixed(2)} | ${est.vertexLite.creditPct.toFixed(2)}% | **₹0.00** | Zero-training (\`asia-south1\`), covered by ₹13,000 credit |`
  );
  lines.push(
    `| **GCP Vertex AI \`gemini-2.0-flash\`** | $0.15 in / $0.60 out | $${est.vertexFlash.usd.toFixed(4)} | ₹${est.vertexFlash.inr.toFixed(2)} | ${est.vertexFlash.creditPct.toFixed(2)}% | **₹0.00** | Zero-training (\`asia-south1\`), covered by ₹13,000 credit |`
  );
  lines.push(
    `| **Gemini Free Tier API Key** | ₹0.00 (Free Tier) | $0.0000 | ₹0.00 | 0.00% | **₹0.00** | **200 req/day** cap (~${est.freeTierMaxScenariosPerDay} scenarios/day max; ~85 single-turn/day) |`
  );
  lines.push(
    '| **Custom / External (`LIFE_OS_CUSTOM_EVAL_CMD` or `OPENAI_BASE_URL`)** | External / Local | $0.0000 | ₹0.00 | 0.00% | **₹0.00** (GCP) | Uses `OPENAI_BASE_URL` + `OPENAI_API_KEY` + `OPENAI_MODEL` or custom command |'
  );
  lines.push('');
  lines.push('## Category Breakdown');
  lines.push('');
  lines.push('| Category | Scenarios | User Turns | Expects Visual | Expects Saved/Staged |');
  lines.push('|---|---:|---:|---:|---:|');

  for (const cat of VALID_CATEGORIES) {
    const rows = selectedScenarios.filter(item => item.category === cat);
    if (rows.length === 0) continue;
    const turns = rows.reduce((sum, item) => sum + item.turns.length, 0);
    const visuals = rows.filter(item => item.expectsVisual).length;
    const writes = rows.filter(item => item.expectsSavedOrStaged).length;
    lines.push(`| \`${cat}\` | ${rows.length} | ${turns} | ${visuals} | ${writes} |`);
  }

  lines.push(`| **Total** | **${est.scenarioCount}** | **${est.totalTurns}** | **${selectedScenarios.filter(s => s.expectsVisual).length}** | **${selectedScenarios.filter(s => s.expectsSavedOrStaged).length}** |`);
  lines.push('');
  lines.push('To execute live evaluation against an isolated ephemeral workspace, pass `--execute` explicitly:');
  lines.push('`node tooling/run-180-conversation-eval.mjs --execute --provider=vertex --limit=25`');
  lines.push('');

  process.stdout.write(lines.join('\n'));
}

function splitCommand(commandLine) {
  const trimmed = commandLine.trim();
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed) && parsed.every(part => typeof part === 'string' && part.length > 0)) {
      return parsed;
    }
  }
  return trimmed.split(/\s+/).filter(Boolean);
}

function createOpenAiCompatibleAdapter() {
  const baseUrl = (process.env.OPENAI_BASE_URL ?? '').trim().replace(/\/+$/, '');
  const apiKey = (process.env.OPENAI_API_KEY ?? '').trim();
  const model = (process.env.OPENAI_MODEL ?? '').trim();
  if (!baseUrl || !apiKey || !model) {
    throw new Error('openai-compatible provider requires OPENAI_BASE_URL, OPENAI_API_KEY, and OPENAI_MODEL');
  }
  return {
    id: `openai-compatible/${model}`,
    async generate(messages, seed) {
      const started = Date.now();
      const res = await globalThis.fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          messages: messages.map(m => ({ role: m.role, content: m.content })),
          temperature: 0.1,
          max_tokens: 4096,
          seed,
          response_format: { type: 'json_object' }
        }),
        signal: globalThis.AbortSignal.timeout(90_000)
      });
      if (!res.ok) {
        throw new Error(`openai-compatible HTTP ${res.status}`);
      }
      const data = await res.json();
      const choice = data?.choices?.[0];
      const text = choice?.message?.content;
      if (typeof text !== 'string' || !text.trim()) {
        throw new Error('openai-compatible model returned empty content');
      }
      return {
        text,
        model: typeof data?.model === 'string' ? data.model : model,
        usage: data?.usage ?? null,
        finishReason: typeof choice?.finish_reason === 'string' ? choice.finish_reason : null,
        wallMs: Math.round(Date.now() - started)
      };
    }
  };
}

function createEvalAdapter(provider, CommandBuilder) {
  const customCmd = (process.env.LIFE_OS_CUSTOM_EVAL_CMD ?? '').trim();
  if (customCmd) {
    const parts = splitCommand(customCmd);
    const model = (process.env.LIFE_OS_CUSTOM_EVAL_MODEL ?? 'custom-eval').trim();
    return new CommandBuilder(parts, model, 90_000);
  }
  if (provider === 'vertex') {
    const model = (process.env.VERTEX_MODEL ?? 'gemini-2.5-flash-lite').trim();
    return new CommandBuilder(['node', join(__dirname, 'vertex-zero-training-adapter.mjs')], model, 90_000);
  }
  if (provider === 'gemini-free') {
    const model = (process.env.VANTAGE_GEMINI_MODEL ?? 'gemini-flash-lite-latest').trim();
    return new CommandBuilder(['node', join(__dirname, 'gemini-free-tier-adapter.mjs')], model, 90_000);
  }
  if (provider === 'openai-compatible') {
    return createOpenAiCompatibleAdapter();
  }
  throw new Error(`Unsupported provider: ${provider}`);
}

const EVAL_TABLES_TO_WIPE = [
  'conversation_pending',
  'tracker_entries',
  'table_goals',
  'table_settings',
  'table_undo',
  'tracker_contracts',
  'food_entries',
  'weight_measurements',
  'conversation_signals',
  'conversation_exchanges',
  'conversation_turns',
  'conversation_notes',
  'personal_layouts'
];

async function wipeWorkspace(owner, workspace) {
  for (const table of EVAL_TABLES_TO_WIPE) {
    await owner.query(`DELETE FROM ${table} WHERE workspace=$1`, [workspace]).catch(() => undefined);
  }
}

async function seedBaselineWorkspace(owner, workspace, adoptExistingFills, saveEntry) {
  const startersPath = join(REPO_ROOT, 'apps', 'health-web', 'src', 'table-starters.json');
  const starters = JSON.parse(readFileSync(startersPath, 'utf8')).starters ?? [];
  const wanted = ['Meals', 'Weight', 'Body training', 'Spending'];
  const idByName = new Map();

  for (const name of wanted) {
    const starter = starters.find(item => item.name === name);
    if (!starter) continue;
    const id = randomUUID();
    idByName.set(starter.name, id);
    await owner.query(
      `INSERT INTO tracker_contracts (id, workspace, owner, name, version, time_field, fields)
       VALUES ($1, $2, 'owner', $3, 1, $4, $5::jsonb)`,
      [id, workspace, starter.name, starter.timeField, JSON.stringify(starter.fields)]
    );
  }

  const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const dMinus1 = new Date(Date.parse(`${todayStr}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const dMinus2 = new Date(Date.parse(`${todayStr}T00:00:00Z`) - 2 * 86_400_000).toISOString().slice(0, 10);

  if (saveEntry) {
    const seedEntries = [
      ['Weight', dMinus2, { on_date: dMinus2, weight: 85.1 }],
      ['Weight', dMinus1, { on_date: dMinus1, weight: 84.8 }],
      ['Weight', todayStr, { on_date: todayStr, weight: 84.5 }],
      ['Meals', todayStr, { on_date: todayStr, name: 'boiled egg', amount: 2, unit: 'count', energy_kcal: 144, protein_g: 12.6, fat_g: 9.6, carbs_g: 0.8 }],
      ['Body training', dMinus1, { on_date: dMinus1, exercise: 'Bench press', muscle: 'Middle chest', load_kg: 60, reps: 10, rpe: 8.5, done: true }]
    ];
    for (const [tName, dayVal, vals] of seedEntries) {
      const tid = idByName.get(tName);
      if (!tid) continue;
      await saveEntry(owner, workspace, 'owner', 'owner', tid, vals, `${dayVal}T08:00:00+05:30`, 'Asia/Kolkata', randomUUID()).catch(() => undefined);
    }
  }
  if (adoptExistingFills) {
    await adoptExistingFills(owner, workspace, 'owner').catch(() => undefined);
  }

  const savedPages = [
    {
      name: 'Physique dashboard',
      spec: {
        schemaVersion: 1,
        title: 'Physique dashboard',
        queries: [{ id: 'weight', source: 'health.weight.rolling-average@1', params: { days: 30 } }],
        components: [
          { id: 'heading', lego: 'ui.heading@1', text: 'Physique dashboard', placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } },
          { id: 'weight-chart', lego: 'ui.line-chart@1', title: 'Weight', query: 'weight', xField: 'localDate', yField: 'averageKg', unit: 'kg', placement: { row: 2, column: 1, span: 12, mobileSpan: 12 } }
        ]
      }
    },
    {
      name: 'Physique',
      spec: {
        schemaVersion: 1,
        title: 'Physique',
        queries: [{ id: 'weight', source: 'health.weight.rolling-average@1', params: { days: 30 } }],
        components: [
          { id: 'heading', lego: 'ui.heading@1', text: 'Physique', placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } },
          { id: 'weight-chart', lego: 'ui.line-chart@1', title: 'Weight', query: 'weight', xField: 'localDate', yField: 'averageKg', unit: 'kg', placement: { row: 2, column: 1, span: 12, mobileSpan: 12 } }
        ]
      }
    },
    {
      name: 'Body building',
      spec: {
        schemaVersion: 1,
        title: 'Body building',
        queries: [{ id: 'bt', source: 'health.tracker.series@1', params: { days: 30, name: 'Body training' } }],
        components: [
          { id: 'heading', lego: 'ui.heading@1', text: 'Body building', placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } }
        ]
      }
    },
    {
      name: 'Morning',
      spec: {
        schemaVersion: 1,
        title: 'Morning',
        queries: [{ id: 'weight', source: 'health.weight.rolling-average@1', params: { days: 7 } }],
        components: [
          { id: 'heading', lego: 'ui.heading@1', text: 'Morning', placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } }
        ]
      }
    },
    {
      name: 'Nutrition',
      spec: {
        schemaVersion: 1,
        title: 'Nutrition',
        queries: [{ id: 'meals', source: 'health.tracker.series@1', params: { days: 7, name: 'Meals' } }],
        components: [
          { id: 'heading', lego: 'ui.heading@1', text: 'Nutrition', placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } }
        ]
      }
    }
  ];

  for (const page of savedPages) {
    await owner.query(
      `INSERT INTO personal_layouts (workspace, username, description, layout_name, status, release_id)
       SELECT $1, 'owner', $2::jsonb, $3, 'active', id
       FROM personal_release WHERE workspace=$1 AND status='active'`,
      [workspace, JSON.stringify(page.spec), page.name]
    );
  }
}

async function loginSession(baseUrl, password) {
  const res = await globalThis.fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { origin: baseUrl, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password })
  });
  if (res.status !== 200) {
    throw new Error(`Login failed with HTTP ${res.status}`);
  }
  return res.headers.get('set-cookie').split(';')[0];
}

async function sendChatTurn(baseUrl, cookie, message, zone, current) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await globalThis.fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { cookie, origin: baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ message, zone, ...(current ? { current } : {}) })
    });
    const text = await res.text();
    if (res.status === 429 && attempt === 0) {
      await delay(61_000);
      continue;
    }
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = { reply: text.slice(0, 300), meta: { tools: [] } };
    }
    return { status: res.status, ...body };
  }
  return { status: 429, reply: 'rate limited', meta: { tools: [] } };
}

function judgeScenario(scenario, turnResults) {
  const problems = [];
  const toolsCalled = [...new Set(turnResults.flatMap(t => Array.isArray(t.meta?.tools) ? t.meta.tools : []))];
  const hasUi = turnResults.some(t => Boolean(t.ui));
  const hasPendingOrSaved = turnResults.some(t =>
    Boolean(t.pending) ||
    Boolean(t.undo) ||
    (Array.isArray(t.meta?.tools) && t.meta.tools.some(name => MUTATING_OR_STAGING_TOOLS.has(name)))
  );

  const badHttp = turnResults.find(t => t.status !== 200);
  if (badHttp) {
    problems.push(`http_${badHttp.status}`);
  }
  const replies = turnResults.map(t => String(t.reply ?? '')).join('\n');
  if (/Ask me again/i.test(replies)) {
    problems.push('model_fallback');
  }
  if (scenario.expectedToolsAny.length > 0) {
    const matched = scenario.expectedToolsAny.some(expected => toolsCalled.includes(expected));
    if (!matched) {
      problems.push(`missing_expected_tool(${scenario.expectedToolsAny.join('|')})`);
    }
  } else if (!scenario.expectsSavedOrStaged) {
    const accidentalWrite = toolsCalled.filter(name => MUTATING_OR_STAGING_TOOLS.has(name));
    if (accidentalWrite.length > 0) {
      problems.push(`unexpected_write(${accidentalWrite.join(',')})`);
    }
  }

  if (scenario.expectsVisual && !hasUi) {
    problems.push('missing_ui');
  }
  if (scenario.expectsSavedOrStaged && !hasPendingOrSaved) {
    problems.push('missing_saved_or_staged');
  }

  return {
    passed: problems.length === 0,
    problems,
    toolsCalled,
    hasUi,
    hasPendingOrSaved
  };
}

function escapeMdCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function buildMarkdownReport(results, opts) {
  const total = results.length;
  const passed = results.filter(r => r.passed).length;
  const failed = total - passed;
  const totalMs = results.reduce((sum, r) => sum + r.latencyMs, 0);
  const avgMs = total ? Math.round(totalMs / total) : 0;

  const lines = [];
  lines.push('# Vantage 180-Scenario Conversation Evaluation Report');
  lines.push('');
  lines.push(`- **Timestamp**: ${new Date().toISOString()}`);
  lines.push(`- **Provider**: \`${opts.provider}\``);
  lines.push(`- **Passed**: ${passed}/${total} (${total ? ((passed / total) * 100).toFixed(1) : '0.0'}%)`);
  lines.push(`- **Failed**: ${failed}`);
  lines.push(`- **Average Latency**: ${avgMs} ms`);
  lines.push('');
  lines.push('## Category Breakdown');
  lines.push('');
  lines.push('| Category | Total | Passed | Failed | Avg Latency (ms) |');
  lines.push('|---|---:|---:|---:|---:|');

  for (const cat of VALID_CATEGORIES) {
    const subset = results.filter(r => r.category === cat);
    if (subset.length === 0) continue;
    const catPassed = subset.filter(r => r.passed).length;
    const catAvg = Math.round(subset.reduce((sum, r) => sum + r.latencyMs, 0) / subset.length);
    lines.push(`| \`${cat}\` | ${subset.length} | ${catPassed} | ${subset.length - catPassed} | ${catAvg} |`);
  }

  lines.push('');
  lines.push('## Scenario Results');
  lines.push('');
  lines.push('| ID | Category | Title | Result | Tools Called | UI | Saved/Staged | Latency (ms) | Notes |');
  lines.push('|---|---|---|---|---|---|---|---:|---|');

  for (const r of results) {
    lines.push(
      `| ${r.id} | \`${r.category}\` | ${escapeMdCell(r.title)} | ${r.passed ? 'PASS' : 'FAIL'} | ` +
      `${escapeMdCell(r.toolsCalled.join(', ') || 'none')} | ${r.hasUi ? 'yes' : 'no'} | ` +
      `${r.hasPendingOrSaved ? 'yes' : 'no'} | ${r.latencyMs} | ${escapeMdCell(r.problems.join('; ') || 'ok')} |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

async function runLiveEvaluation(scenarios, opts) {
  // Ensure tsx loader is active when dynamically importing TypeScript modules from apps/.
  if (!process.execArgv.some(arg => arg.includes('tsx'))) {
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', __filename, ...process.argv.slice(2)],
      { stdio: 'inherit', env: process.env }
    );
    process.exit(child.status ?? 1);
  }

  const [{ Pool }, { CommandBuilder }, { createComposerAgent, createConversationAgent }, { startLocalDatabase }, { startWeb }, { adoptExistingFills }, { saveEntry }] =
    await Promise.all([
      import('pg'),
      import('../apps/builder/src/command-provider.ts'),
      import('../apps/health-web/src/composer-agent.ts'),
      import('../apps/health-web/src/local-db.ts'),
      import('../apps/health-web/src/server.ts'),
      import('../apps/health-web/src/field-fill.ts'),
      import('../apps/health-web/src/trackers.ts')
    ]);

  const adapter = createEvalAdapter(opts.provider, CommandBuilder);
  const db = await startLocalDatabase(undefined, 'personal');
  const workspace = `personal-${randomBytes(8).toString('hex')}`;
  const username = 'owner';
  const password = `eval-${randomBytes(8).toString('hex')}`;
  const salt = '0123456789abcdef0123456789abcdef';
  const owner = new Pool({ connectionString: db.ownerUrl });
  let web;

  try {
    await owner.query("UPDATE runtime_identity SET workspace=$1 WHERE role_name='health_personal_runtime'", [workspace]);
    await owner.query('UPDATE personal_release SET workspace=$1', [workspace]);
    await owner.query("UPDATE personal_runtime_owner SET workspace=$1, owner=$2 WHERE workspace='synthetic-personal'", [workspace, username]);

    web = await startWeb(
      db.personalUrl(),
      [{ username, workspace, salt, digest: scryptSync(password, salt, 64).toString('hex') }],
      0,
      undefined,
      undefined,
      'personal',
      createComposerAgent(adapter),
      createConversationAgent(adapter)
    );

    const cookiePool = [];
    for (let c = 0; c < 8; c += 1) {
      cookiePool.push(await loginSession(web.url, password));
    }

    const results = [];
    for (let idx = 0; idx < scenarios.length; idx += 1) {
      const scenario = scenarios[idx];
      await wipeWorkspace(owner, workspace);
      await seedBaselineWorkspace(owner, workspace, adoptExistingFills, saveEntry);
      const cookie = cookiePool[idx % cookiePool.length];

      const started = Date.now();
      const turnResults = [];
      let currentPage = null;

      for (const message of scenario.turns) {
        const res = await sendChatTurn(web.url, cookie, message, opts.zone, currentPage);
        turnResults.push(res);
        if (res.ui?.pageSpec) currentPage = res.ui.pageSpec;
        if (res.status !== 200) break;
      }

      const latencyMs = Date.now() - started;
      const judged = judgeScenario(scenario, turnResults);
      const row = {
        id: scenario.id,
        category: scenario.category,
        title: scenario.title,
        ...judged,
        latencyMs
      };
      results.push(row);
      process.stdout.write(
        `${row.passed ? 'PASS' : 'FAIL'} ${row.id} [${row.category}] (${row.latencyMs}ms) tools=[${row.toolsCalled.join(',')}] ui=${row.hasUi} ${row.problems.join('; ')}\n`
      );
    }

    const report = buildMarkdownReport(results, opts);
    mkdirSync(dirname(opts.out), { recursive: true });
    writeFileSync(opts.out, report, 'utf8');
    const failed = results.filter(r => !r.passed).length;
    process.stdout.write(`\nReport written to ${opts.out} (${results.length - failed}/${results.length} passed)\n`);
    if (failed > 0) process.exitCode = 1;
  } finally {
    await web?.close();
    await owner?.end();
    await db?.close();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      'Usage: node tooling/run-180-conversation-eval.mjs [--dry-run] [--execute] ' +
      '[--scenarios=<path>] [--provider=vertex|gemini-free|openai-compatible] [--limit=N] [--category=<cat>] [--out=<path>]\n'
    );
    return;
  }

  const allScenarios = loadAndValidateScenarios(opts.scenarios ?? SCENARIOS_PATH, Boolean(opts.scenarios));
  let selected = allScenarios;
  if (opts.category) {
    selected = selected.filter(item => item.category === opts.category);
  }
  if (opts.limit !== null) {
    selected = selected.slice(0, opts.limit);
  }

  if (!opts.execute) {
    printDryRunSummary(allScenarios, selected, opts);
    return;
  }

  await runLiveEvaluation(selected, opts);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
