import { createHash, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { CommandBuilder } from '../apps/builder/src/command-provider.ts';
import { createComposerAgent, createConversationAgent } from '../apps/health-web/src/composer-agent.ts';
import { startLocalDatabase } from '../apps/health-web/src/local-db.ts';
import { startWeb } from '../apps/health-web/src/server.ts';
import { builtinTools } from '../apps/health-web/src/tool-registry.ts';
import { DEFAULT_CONVERSATIONS_DIR, loadConversationCases } from '../tests/conversations/cases.ts';

const workers = 4;
const toolNames = new Set(builtinTools.map(tool => tool.name));
const outDir = process.env.LIFE_OS_RESULTS_DIR ?? 'tmp/conversation-results';
const outFile = join(outDir, process.argv.some(argument => argument.startsWith('--only=')) ? 'live-cases-retry.jsonl' : 'live-cases.jsonl');

function judge(item, turns) {
  const reply = turns.map(turn => String(turn.reply ?? '')).join('\n');
  const blob = JSON.stringify(turns);
  const used = new Set(turns.flatMap(turn => turn.meta?.tools ?? []));
  const problems = [];
  if (/Ask me again/.test(reply) && !/model|unreachable|cannot be reached/i.test(item.mustHappen)) problems.push('model fallback');
  if (/column "owner" does not exist/i.test(reply)) problems.push('owner column error');
  const forbidden = [...String(item.mustNotHappen ?? '').matchAll(/"([^"]{6,})"|“([^”]{6,})”/g)].map(match => match[1] || match[2]);
  for (const phrase of forbidden) {
    if (reply.toLowerCase().includes(phrase.toLowerCase())) problems.push(`said: ${phrase}`);
  }
  const required = [...item.mustHappen.matchAll(/\b[a-z][a-z0-9]*\.[a-z][a-z0-9]*/g)]
    .map(match => match[0])
    .filter(name => toolNames.has(name));
  for (const name of [...new Set(required)]) {
    if (!used.has(name) && !blob.includes(`"${name}"`)) problems.push(`missing ${name}`);
  }
  return { status: problems.length ? 'failed' : 'passed', problems, required };
}

async function prepareOwner(db) {
  const workspace = `personal-${randomBytes(8).toString('hex')}`;
  const username = 'owner';
  const password = `synthetic-${randomBytes(8).toString('hex')}`;
  const salt = '0123456789abcdef0123456789abcdef';
  const owner = new Pool({ connectionString: db.ownerUrl });
  await owner.query("UPDATE runtime_identity SET workspace=$1 WHERE role_name='health_personal_runtime'", [workspace]);
  await owner.query('UPDATE personal_release SET workspace=$1', [workspace]);
  await owner.query("UPDATE personal_runtime_owner SET workspace=$1, owner=$2 WHERE workspace='synthetic-personal'", [workspace, username]);
  const web = await startWeb(
    db.personalUrl(),
    [{ username, workspace, salt, digest: scryptSync(password, salt, 64).toString('hex') }],
    0, undefined, undefined, 'personal',
    createComposerAgent(model),
    createConversationAgent(model)
  );
  return { owner, web, password, workspace };
}

async function login(base, password) {
  const response = await fetch(base + '/api/login', {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password })
  });
  if (response.status !== 200) throw new Error(`login ${response.status}`);
  return response.headers.get('set-cookie').split(';')[0];
}

const openPage = {
  schemaVersion: 1,
  title: 'Weight',
  queries: [{ id: 'weight', source: 'health.weight.rolling-average@1', params: { days: 7 } }],
  components: [
    { id: 'heading', lego: 'ui.heading@1', text: 'Weight', placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } },
    { id: 'weight-chart', lego: 'ui.line-chart@1', title: 'Weight', query: 'weight', xField: 'localDate', yField: 'averageKg', unit: 'kg', placement: { row: 2, column: 1, span: 12, mobileSpan: 12 } }
  ]
};

async function post(base, cookie, path, data) {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { cookie, origin: base, 'content-type': 'application/json' },
    body: JSON.stringify(data)
  });
  return response.status;
}

async function seedCase(slot, item, cookie) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  if (item.id === 'F35') {
    const id = `food-${slot.workspace}-chapati`;
    const entry = {
      id, occurredAt: `${day}T04:30:00.000Z`, timeZone: 'Asia/Kolkata', localDate: day,
      idempotencyKey: 'seed-chapati', revision: 1,
      snapshot: {
        reference: {
          id: 'chapati', version: 'owner-food-v1', name: 'chapati', amount: 1, unit: 'count', preparation: 'cooked',
          nutrients: { energyKcal: 120, proteinG: 3, fatG: 1, carbsG: 24 },
          provenance: 'illustrative-synthetic-fixture', estimated: true
        },
        quantity: { amount: 1, unit: 'count', preparation: 'cooked' },
        nutrients: { energyKcal: 120, proteinG: 3, fatG: 1, carbsG: 24 }
      }
    };
    await slot.owner.query(
      'INSERT INTO food_entries (workspace, retry_key, fingerprint, entry) VALUES ($1,$2,$3,$4)',
      [slot.workspace, 'seed-chapati', id, JSON.stringify(entry)]
    );
  }
  if (item.id === 'W14') {
    const status = await post(slot.web.url, cookie, '/api/weight', {
      occurredAt: `${day}T04:30:00.000Z`, timeZone: 'Asia/Kolkata', weightKg: 82.4, idempotencyKey: 'seed-weight'
    });
    if (status !== 200) throw new Error(`weight seed ${status}`);
  }
  if (item.id === 'R31' || item.id === 'T03' || item.id === 'T08') {
    const fields = [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'collagen_scoops', label: 'Collagen', type: 'number', required: false },
      { name: 'creatine_spoons', label: 'Creatine', type: 'number', required: false }
    ];
    await slot.owner.query(
      `INSERT INTO tracker_contracts (id, workspace, owner, name, version, time_field, fields)
       VALUES ($1,$2,'owner','Supplements',1,'on_date',$3::jsonb)`,
      [randomUUID(), slot.workspace, JSON.stringify(fields)]
    );
  }
  if (item.id === 'P54') {
    await slot.owner.query(
      `INSERT INTO personal_layouts (workspace, username, description, layout_name, status, release_id)
       SELECT $1, 'owner', $2::jsonb, 'Morning', 'active', id FROM personal_release WHERE workspace=$1 AND status='active'`,
      [slot.workspace, JSON.stringify(openPage)]
    );
  }
}

function chatOptions(item) {
  if (item.id === 'R18') return { current: openPage };
  if (item.id === 'V22') return { interrupted: true };
  return {};
}

async function chat(base, cookie, message, options = {}) {
  const response = await fetch(base + '/api/chat', {
    method: 'POST',
    headers: { cookie, origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ message, zone: 'Asia/Kolkata', ...options })
  });
  const text = await response.text();
  if (response.status === 429) return { status: 429, reply: text, meta: { tools: [] } };
  let body;
  try { body = JSON.parse(text); } catch { body = { reply: text.slice(0, 300), meta: { tools: [] } }; }
  return { status: response.status, ...body };
}

async function wipe(owner, workspace) {
  const tables = ['conversation_pending', 'tracker_entries', 'tracker_contracts', 'food_entries', 'weight_measurements', 'conversation_signals', 'conversation_exchanges', 'conversation_turns', 'conversation_notes'];
  for (const table of tables) {
    await owner.query(`DELETE FROM ${table} WHERE workspace=$1`, [workspace]);
  }
}

async function runCase(slot, item) {
  if (item.turns.some(turn => turn.length > 500)) {
    return { id: item.id, file: item.file, status: 'failed', problems: ['a turn is longer than 500 characters'], replies: [] };
  }
  await wipe(slot.owner, slot.workspace);
  const cookie = await login(slot.web.url, slot.password);
  await seedCase(slot, item, cookie);
  const turns = [];
  for (const message of item.turns) {
    let result = await chat(slot.web.url, cookie, message, chatOptions(item));
    if (result.status === 429) {
      await new Promise(resolve => setTimeout(resolve, 61_000));
      result = await chat(slot.web.url, cookie, message);
    }
    turns.push({ status: result.status, reply: result.reply, meta: result.meta });
    if (result.status !== 200) break;
  }
  const judged = judge(item, turns);
  return {
    id: item.id,
    file: item.file,
    status: turns.some(turn => turn.status !== 200) ? 'failed' : judged.status,
    problems: [...(turns.some(turn => turn.status !== 200) ? [`http ${turns.find(turn => turn.status !== 200).status}`] : []), ...judged.problems],
    replies: turns.map(turn => String(turn.reply ?? '').slice(0, 240))
  };
}

const config = JSON.parse(readFileSync(join(homedir(), '.life-os', 'composer-runtime.json'), 'utf8'));
const model = new CommandBuilder(config.command, config.model, Number(config.timeoutMs ?? 90_000));
const only = process.argv.find(argument => argument.startsWith('--only='));
const onlyIds = only ? new Set(only.slice('--only='.length).split(',').filter(Boolean)) : null;
const loaded = loadConversationCases(DEFAULT_CONVERSATIONS_DIR);
const cases = loaded.files.flatMap(file => file.cases).filter(item => !onlyIds || onlyIds.has(item.id));
if (cases.length === 0) throw new Error('no cases selected');
mkdirSync(outDir, { recursive: true });
writeFileSync(outFile, '');
const slots = [];
try {
  for (let index = 0; index < workers; index += 1) {
    const db = await startLocalDatabase(undefined, 'personal');
    const slot = await prepareOwner(db);
    slots.push({ ...slot, db });
  }
  let cursor = 0;
  let passed = 0;
  let failed = 0;
  const take = () => {
    if (cursor >= cases.length) return null;
    const item = cases[cursor];
    cursor += 1;
    return item;
  };
  await Promise.all(slots.map(async slot => {
    for (;;) {
      const item = take();
      if (!item) return;
      const started = Date.now();
      let row;
      try {
        row = await runCase(slot, item);
      } catch (error) {
        row = { id: item.id, file: item.file, status: 'failed', problems: [error instanceof Error ? error.message : 'case failed'], replies: [] };
      }
      row.seconds = Math.round((Date.now() - started) / 1000);
      row.user = createHash('sha256').update(slot.workspace).digest('hex').slice(0, 8);
      if (row.status === 'passed') passed += 1;
      else failed += 1;
      writeFileSync(outFile, `${JSON.stringify(row)}\n`, { flag: 'a' });
      process.stdout.write(`${row.status} ${row.id} ${row.problems.join('; ')}\n`);
    }
  }));
  process.stdout.write(JSON.stringify({ status: failed ? 'FAIL' : 'PASS', passed, failed, total: cases.length, file: outFile }) + '\n');
} finally {
  for (const slot of slots) {
    await slot.web?.close();
    await slot.owner?.end();
    await slot.db?.close();
  }
}
