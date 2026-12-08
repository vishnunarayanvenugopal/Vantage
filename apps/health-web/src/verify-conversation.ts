import assert from 'node:assert/strict';
import { createHash, randomUUID, scryptSync } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { shiftDate } from '@life-os/health-contracts';
import { startLocalDatabase } from './local-db.js';
import { startWeb } from './server.js';
import { createComposerAgent, createConversationAgent } from './composer-agent.js';
import { conversationMemoryStats } from './conversation-runtime.js';
import { listConversationExchanges } from './store-adapter.js';

const checks: string[] = [];
const db = await startLocalDatabase(undefined, 'personal');
const password = 'synthetic-conversation-pass';
const workspace = 'personal-0000000000000001';
const salt = '0123456789abcdef0123456789abcdef';
const accounts = [{ username: 'owner', workspace, salt, digest: scryptSync(password, salt, 64).toString('hex') }];
const owner = new Pool({ connectionString: db.ownerUrl });
let web: Awaited<ReturnType<typeof startWeb>> | undefined;
let web2: Awaited<ReturnType<typeof startWeb>> | undefined;

const api = (path: string, cookie = '', data?: unknown) => fetch(web!.url + path, {
  method: data === undefined ? 'GET' : 'POST',
  headers: { cookie, origin: web!.url, 'content-type': 'application/json' },
  ...(data === undefined ? {} : { body: JSON.stringify(data) })
});
const login = async () => {
  const response = await api('/api/login', '', { username: 'owner', password });
  assert.equal(response.status, 200);
  return response.headers.get('set-cookie')!.split(';')[0]!;
};
const chatOn = async (base: string, cookie: string, message: string, current?: unknown, options: { interrupted?: boolean } = {}) => {
  const response = await fetch(base + '/api/chat', {
    method: 'POST',
    headers: { cookie, origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ message, current, zone: 'UTC', interrupted: options.interrupted === true })
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text) as {
    reply: string;
    ui?: {
      kind: string; mode?: string; pageSpec?: { queries?: unknown[]; components?: Array<{ lego: string }> }; data?: { queries?: unknown[] }; value?: number | null; note?: string;
      compact?: { numbers?: Array<{ label: string; value: number | null; target?: number; note?: string }> };
    };
    clarify?: { question: string; options?: string[] };
    clearVisual?: boolean;
    download?: { days: number };
    meta: { model: string | null; tools: string[]; toolTrace: Array<{ name: string; ms: number; ok?: boolean; summary?: string }>; compressed: boolean; turns: number };
    exchangeId?: string;
    undo?: { id: string };
    pending?: { kind: string; summary: string; preview?: { text: string; count: number; examples: unknown[] } } | null;
  };
};
const exchangeById = async (id: string | undefined) => {
  assert.equal(typeof id, 'string');
  const rows = await listConversationExchanges(owner, workspace, 'owner', 40);
  const found = rows.find(row => row.id === id);
  assert.ok(found, `missing exchange ${id}`);
  return found;
};
const chat = (cookie: string, message: string, current?: unknown) => chatOn(web!.url, cookie, message, current);
const sessionKey = (cookie: string) => createHash('sha256').update(cookie.replace(/^health_session=/, '')).digest('hex');

try {
  await owner.query("UPDATE runtime_identity SET workspace=$1 WHERE role_name='health_personal_runtime'", [workspace]);
  await owner.query('UPDATE personal_release SET workspace=$1', [workspace]);
  web = await startWeb(db.personalUrl!(), accounts, 0, undefined, undefined, 'personal', createComposerAgent(null), createConversationAgent(null));
  const cookie = await login();
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = shiftDate(today, -1);

  const date = await chat(cookie, 'What’s the date today?');
  assert.match(date.reply, /Ask me again/);
  assert.equal(date.ui, undefined);
  checks.push('without a model the chat refuses to guess instead of using a text rule');

  assert.equal((await api('/api/weight', cookie, {
    occurredAt: `${yesterday}T10:00:00Z`, timeZone: 'UTC', weightKg: 82.9, idempotencyKey: 'conversation-yesterday'
  })).status, 200);
  for (const phrase of ['today’s weight', 'how is my weight going', 'what did I eat', 'hide the graph', 'Understood']) {
    const answer = await chat(cookie, phrase);
    assert.match(answer.reply, /Ask me again/);
    assert.equal(answer.ui, undefined);
  }
  checks.push('weight, food, hide and acknowledgements all wait for the model');

  const early = await listConversationExchanges(owner, workspace, 'owner', 10);
  const dateExchange = early.find(row => row.question === "What's the date today?");
  assert.equal(dateExchange?.outcome, 'fallback');
  checks.push('a turn with no model is stored as fallback');

  assert.equal((await api('/api/weight', cookie, {
    occurredAt: `${today}T10:00:00Z`, timeZone: 'UTC', weightKg: 82.4, idempotencyKey: 'conversation-today'
  })).status, 200);
  for (const [index, value] of [[4, 83.3], [3, 83.1], [2, 82.9], [1, 82.7]] as const) {
    assert.equal((await api('/api/weight', cookie, {
      occurredAt: `${shiftDate(today, -index)}T10:00:00Z`, timeZone: 'UTC', weightKg: value, idempotencyKey: `conversation-${index}`
    })).status, 200);
  }
  const view = { ui: { pageSpec: { schemaVersion: 1, title: 'Weight', queries: [{ id: 'weight', source: 'health.weight.rolling-average@1', params: { days: 7 } }], components: [
    { id: 'heading', lego: 'ui.heading@1', text: 'Weight', placement: { row: 1, column: 1, span: 12, mobileSpan: 12 } },
    { id: 'weight-chart', lego: 'ui.line-chart@1', title: 'Weight', query: 'weight', xField: 'localDate', yField: 'averageKg', unit: 'kg', placement: { row: 2, column: 1, span: 12, mobileSpan: 12 } }
  ] } } };
  checks.push('journal rows stay available for the model tools');

  const scripted = createConversationAgent(null);
  let script: string[] = [];
  let lastMessages: ReadonlyArray<{ role: string; content: string }> = [];
  let compactions = 0;
  scripted.generate = async (messages) => {
    if (messages[0]?.content.startsWith('Compact an old chat')) {
      compactions += 1;
      return { text: '{"summary":"Looking at weight views.","facts":["Likes short answers"]}', model: 'scripted', usage: null, finishReason: 'stop', wallMs: 0 };
    }
    if (messages[0]?.content.startsWith('You update lasting memory')) {
      return { text: '{"ops":[]}', model: 'scripted', usage: null, finishReason: 'stop', wallMs: 0 };
    }
    if (messages[0]?.content.startsWith('Reply with JSON only {"heading"')) {
      return { text: '{"heading":"","summary":""}', model: 'scripted', usage: null, finishReason: 'stop', wallMs: 0 };
    }
    lastMessages = messages;
    return {
      text: script.shift() ?? '{"action":"final","reply":"No scripted answer."}',
      model: 'scripted', usage: null, finishReason: 'stop', wallMs: 0
    };
  };
  web2 = await startWeb(db.personalUrl!(), accounts, 0, undefined, undefined, 'personal', createComposerAgent(null), scripted);
  const login2 = await fetch(web2.url + '/api/login', {
    method: 'POST', headers: { origin: web2.url, 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'owner', password })
  });
  assert.equal(login2.status, 200);
  let cookie2 = login2.headers.get('set-cookie')!.split(';')[0]!;
  /** A new sign-in is a new session, so the per-minute cap on chat turns starts again. */
  const freshLogin = async () => {
    const again = await fetch(web2!.url + '/api/login', {
      method: 'POST', headers: { origin: web2!.url, 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'owner', password })
    });
    assert.equal(again.status, 200);
    cookie2 = again.headers.get('set-cookie')!.split(';')[0]!;
  };
  const tableNames = async () => {
    const found = await (await fetch(web2!.url + '/api/trackers', { headers: { cookie: cookie2, origin: web2!.url } })).json() as { trackers: Array<{ name: string }> };
    return found.trackers.map(item => item.name);
  };
  const waitingCount = async () => (await owner.query('SELECT count(*)::int AS n FROM conversation_pending WHERE workspace=$1', [workspace])).rows[0].n as number;

  // No table is made at sign-in or at startup any more. The tables this script writes rows to are made here.
  assert.deepEqual(await tableNames(), []);
  const madeScale = await fetch(web2.url + '/api/trackers', {
    method: 'POST', headers: { cookie: cookie2, origin: web2.url, 'content-type': 'application/json' },
    body: JSON.stringify({ contract: { name: 'Weight', timeField: 'on_date', fields: [
      { name: 'on_date', label: 'Date', type: 'date', required: true },
      { name: 'weight', label: 'Weight', type: 'number', required: false }
    ] } })
  });
  assert.equal(madeScale.status, 200, await madeScale.clone().text());
  assert.deepEqual(await tableNames(), ['Weight']);
  checks.push('no table exists until one is made, and the script makes the one it needs');

  script = [
    JSON.stringify({ action: 'tool', tool: 'data.read', input: { source: 'health.tracker.series@1', name: 'Weight', days: 7, field: 'weight' } }),
    JSON.stringify({ action: 'final', reply: 'You have 7 observed weigh-in days in the last week.' })
  ];
  const windowed = await chatOn(web2.url, cookie2, 'how many weigh-ins did I miss last week?');
  assert.equal(windowed.meta.model, 'scripted');
  assert.ok(windowed.meta.toolTrace.some(item => item.name === 'data.read' && item.ok !== false));
  assert.match(windowed.reply, /7 observed/);
  const windowedExchange = await exchangeById(windowed.exchangeId);
  assert.equal(windowedExchange.outcome, 'answered');
  assert.equal(windowedExchange.channel, 'typed');
  assert.ok(windowedExchange.tools.some(item => item.name === 'data.read' && typeof item.ms === 'number'));
  assert.ok((windowedExchange.modelCalls ?? 0) >= 1);
  checks.push('model tool loop reads a saved table through the shared data list');
  checks.push('a scripted turn is stored as one exchange that can be read back');

  script = [
    JSON.stringify({ action: 'tool', tool: 'view.current', input: {} }),
    JSON.stringify({ action: 'final', reply: 'Your **current** page has a weight chart.' })
  ];
  const current = await chatOn(web2.url, cookie2, "what's on my page?", view.ui?.pageSpec);
  assert.ok(current.meta.toolTrace.some(item => item.name === 'view.current'));
  assert.match(current.reply, /current page/);
  assert.ok(!current.reply.includes('**'));
  checks.push('model tool loop can inspect the current view and strips light markdown');

  script = [
    JSON.stringify({ action: 'tool', tool: 'view.compose', input: { request: 'show my 10 day weight chart' } }),
    JSON.stringify({ action: 'final', reply: 'Here is a 10-day weight view.' })
  ];
  const composed = await chatOn(web2.url, cookie2, 'can you turn my last 10 days into something visual?');
  assert.equal(composed.ui, undefined);
  assert.match(JSON.stringify(lastMessages), /page\.show/);
  assert.ok(composed.meta.toolTrace.some(item => item.name === 'view.compose'));
  checks.push('the old wording-based chart planner is not used');

  script = [
    JSON.stringify({ action: 'tool', tool: 'page.show', input: { page: {
      title: 'Energy',
      queries: [{ id: 'daily', source: 'health.tracker.series@1', params: { days: 7, name: 'Weight', field: 'weight' } }],
      components: [{ id: 'energy', lego: 'ui.line-chart@1', title: 'Energy', query: 'daily', xField: 'localDate', yField: 'value' }]
    } } }),
    JSON.stringify({ action: 'final', reply: 'Here is energy for the week.' })
  ];
  const shown = await chatOn(web2.url, cookie2, 'show my energy');
  assert.equal(shown.ui?.kind, 'page', JSON.stringify(lastMessages).slice(-900));
  assert.ok(shown.ui?.pageSpec?.components?.some(component => component.lego === 'ui.heading@1'));
  assert.ok(shown.meta.toolTrace.some(item => item.name === 'page.show'));
  const shownExchange = await exchangeById(shown.exchangeId);
  assert.ok(shownExchange.legos.includes('ui.line-chart@1'));
  assert.ok(shownExchange.sources.includes('health.tracker.series@1'));
  assert.ok(shownExchange.tools.every(item => (item.input?.length ?? 0) <= 300 && (item.summary?.length ?? 0) <= 300));
  checks.push('the model draws a page from the data list and the server places the blocks');
  checks.push('a stored exchange keeps lego ids and query sources without page rows');

  script = [
    JSON.stringify({ action: 'tool', tool: 'page.show', input: { page: {
      title: 'Energy',
      queries: [{ id: 'daily', source: 'health.daily-summary@1', params: { days: 7 } }],
      components: [{ id: 'energy', lego: 'ui.line-chart@1', title: 'Energy', query: 'daily', xField: 'localDate', yField: 'energyKcal' }]
    } } }),
    JSON.stringify({ action: 'final', reply: 'I cannot draw that source.' })
  ];
  const retired = await chatOn(web2.url, cookie2, 'show my energy from the old summary');
  assert.equal(retired.ui, undefined);
  assert.match(JSON.stringify(lastMessages), /health\.daily-summary@1 is retired\. Read a saved table with tables\.query@1/);
  const guide = JSON.stringify(lastMessages);
  assert.ok(guide.includes('- tables.query@1:'), 'the prompt lists the read on any table');
  for (const hidden of ['health.goals@1', 'health.owner-foods@1', 'finance.transactions@1', 'career.records@1', 'health.food.log', 'health.weight.add']) {
    assert.ok(!guide.includes(hidden), `the prompt still names ${hidden}`);
  }
  checks.push('a page the model writes cannot name a retired subject source, and the prompt does not list one');

  script = [
    JSON.stringify({ action: 'tool', tool: 'tracker.design', input: { contract: { name: 'Guitar', timeField: 'on_date', fields: [{ name: 'on_date', label: 'Date', type: 'date', required: true }] } } }),
    JSON.stringify({ action: 'tool', tool: 'change.confirm', input: {} }),
    JSON.stringify({ action: 'final', reply: 'I will wait for your yes before creating it.' })
  ];
  const sameTurn = await chatOn(web2.url, cookie2, 'track my guitar practice');
  assert.match(sameTurn.reply, /wait for your yes/);
  assert.ok(sameTurn.meta.toolTrace.some(item => item.name === 'change.confirm'));
  const created = await fetch(web2.url + '/api/trackers', { headers: { cookie: cookie2, origin: web2.url } });
  const listed = await created.json() as { trackers: Array<{ name: string }> };
  assert.equal(listed.trackers.some(item => item.name === 'Guitar'), false);
  assert.equal((await exchangeById(sameTurn.exchangeId)).outcome, 'proposed-change');
  checks.push('a change proposed in a message cannot be confirmed in that same message');
  const dropGuitar = await chatOn(web2.url, cookie2, 'no');
  assert.match(dropGuitar.reply, /nothing was saved/i);
  checks.push('no drops a tracker that was only proposed');

  script = [JSON.stringify({ action: 'tools', calls: [
    { tool: 'tracker.propose', input: { name: 'Weight', values: { weight: 79 } } },
    { tool: 'change.confirm', input: {} }
  ] }), JSON.stringify({ action: 'final', reply: 'Waiting for your yes.' })];
  const parallel = await chatOn(web2.url, cookie2, 'log 79 kg and save it now');
  assert.match(parallel.reply, /Waiting for your yes/);
  assert.match(JSON.stringify(lastMessages), /created the change/);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM tracker_entries WHERE values->>'weight'='79'")).rows[0].n, 0);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM weight_measurements WHERE entry->>'weightKg'='79'")).rows[0].n, 0);
  checks.push('a proposal and a confirm in the same step cannot save');

  script = [JSON.stringify({ action: 'tool', tool: 'change.confirm', input: {} }), JSON.stringify({ action: 'final', reply: 'I will not save that.' })];
  const weather = await chatOn(web2.url, cookie2, 'what is the weather like');
  assert.match(weather.reply, /will not save/);
  assert.match(JSON.stringify(lastMessages), /has not agreed/);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM tracker_entries WHERE values->>'weight'='79'")).rows[0].n, 0);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM weight_measurements WHERE entry->>'weightKg'='79'")).rows[0].n, 0);
  checks.push('the model cannot save a pending change unless this message agrees');

  const agreed = await chatOn(web2.url, cookie2, 'yes');
  assert.match(agreed.reply, /Saved 1 Weight entry/);
  checks.push('a plain yes saves the change that was waiting');

  const pills = { name: 'Pills', timeField: 'on_date', fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'collagen_scoops', label: 'Collagen scoops', type: 'number', required: false }
  ] };
  script = [JSON.stringify({ action: 'tool', tool: 'tracker.design', input: { contract: pills } }), JSON.stringify({ action: 'final', reply: 'Say yes to create Pills.' })];
  const proposedPills = await chatOn(web2.url, cookie2, 'track collagen scoops');
  assert.match(proposedPills.reply, /Say yes/);
  script = [JSON.stringify({ action: 'final', reply: 'One lemon gives about 30 ml of juice.' })];
  const yesAndQuestion = await chatOn(web2.url, cookie2, 'Yes for tracker\nlemon juice in one lemon');
  assert.match(yesAndQuestion.reply, /Created the Pills table/);
  assert.match(yesAndQuestion.reply, /30 ml/);
  const afterYes = await (await fetch(web2.url + '/api/trackers', { headers: { cookie: cookie2, origin: web2.url } })).json() as { trackers: Array<{ name: string }> };
  assert.equal(afterYes.trackers.some(item => item.name === 'Pills'), true);
  checks.push('a yes followed by another question saves the waiting change and still answers the question');

  await freshLogin();
  // Changes to different tables wait side by side, and one yes saves all of them.
  script = [JSON.stringify({ action: 'tool', tool: 'tracker.design', input: { contract: { ...pills, name: 'Scales' } } }), JSON.stringify({ action: 'final', reply: 'Say yes to create Scales.' })];
  await chatOn(web2.url, cookie2, 'track the scales');
  script = [JSON.stringify({ action: 'tool', tool: 'tracker.propose', input: { name: 'Weight', values: { weight: 70 } } }), JSON.stringify({ action: 'final', reply: 'Both are waiting for your yes.', did: ['staged'] })];
  const kept = await chatOn(web2.url, cookie2, 'also log 70 kg');
  assert.match(kept.reply, /Both are waiting/);
  assert.equal(/already waiting/.test(JSON.stringify(lastMessages)), false);
  assert.equal(await waitingCount(), 2);
  assert.match(kept.pending?.summary ?? '', /create the Scales table/);
  assert.match(kept.pending?.summary ?? '', /save 1 Weight entry/);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM tracker_entries WHERE values->>'weight'='70'")).rows[0].n, 0);
  const yesScales = await chatOn(web2.url, cookie2, 'yes');
  assert.match(yesScales.reply, /Created the Scales table/);
  assert.match(yesScales.reply, /Saved 1 Weight entry/);
  assert.equal((await tableNames()).includes('Scales'), true);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM tracker_entries WHERE values->>'weight'='70'")).rows[0].n, 1);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM weight_measurements WHERE entry->>'weightKg'='70'")).rows[0].n, 0);
  assert.equal(await waitingCount(), 0);
  checks.push('changes to different tables wait side by side and one yes saves all of them');

  // A second, different change to the same table is refused in plain words. The first one is kept.
  script = [JSON.stringify({ action: 'tool', tool: 'tracker.revise', input: { name: 'Scales', add: { name: 'note', label: 'Note', type: 'text', required: false } } }), JSON.stringify({ action: 'final', reply: 'Say yes to add the note column.' })];
  await chatOn(web2.url, cookie2, 'add a note column to scales');
  script = [JSON.stringify({ action: 'tool', tool: 'table.change', input: { kind: 'rename', table: 'Scales', from: 'collagen_scoops', to: 'scoops' } }), JSON.stringify({ action: 'final', reply: 'The note column is still waiting.' })];
  const refused = await chatOn(web2.url, cookie2, 'and rename the scoops column');
  assert.match(refused.reply, /still waiting/);
  assert.match(JSON.stringify(lastMessages), /already waiting \(tracker-revise\)/);
  assert.equal(await waitingCount(), 1);
  assert.equal(refused.pending?.kind, 'tracker-revise');
  // New rows for that table join what is waiting, and the column is saved before the rows.
  script = [JSON.stringify({ action: 'tool', tool: 'tracker.propose', input: { name: 'Scales', values: { collagen_scoops: 4, note: 'evening' } } }), JSON.stringify({ action: 'final', reply: 'The column and the row are waiting.' })];
  await chatOn(web2.url, cookie2, 'log 4 scoops, note evening');
  assert.equal(await waitingCount(), 2);
  const yesColumn = await chatOn(web2.url, cookie2, 'yes');
  assert.match(yesColumn.reply, /Saved version 2 of the Scales tracker/);
  assert.match(yesColumn.reply, /Saved 1 Scales entry/);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM tracker_entries WHERE values->>'note'='evening' AND values->>'collagen_scoops'='4'")).rows[0].n, 1);
  checks.push('a second different change to one table is refused, and rows wait next to a column change');

  script = [JSON.stringify({ action: 'tool', tool: 'tracker.propose', input: { name: 'Pills', values: { collagen_scoops: 1 } } }), JSON.stringify({ action: 'final', reply: 'Say yes to save 1 collagen scoop.' })];
  const proposedEntry = await chatOn(web2.url, cookie2, 'save 1 collagen scoop today');
  assert.match(proposedEntry.reply, /Say yes/);
  const savedEntry = await chatOn(web2.url, cookie2, 'yes');
  assert.match(savedEntry.reply, /Saved 1 Pills entry/);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM tracker_entries WHERE values->>'collagen_scoops' = '1'")).rows[0].n, 1);
  checks.push('a tracker entry is saved only after its own yes');

  script = [JSON.stringify({
    action: 'tools',
    calls: [11, 12, 13, 14, 15].map(amount => ({ tool: 'tracker.propose', input: { name: 'Pills', values: { collagen_scoops: amount } } }))
  }), JSON.stringify({ action: 'final', reply: 'Say yes to save all five.' })];
  const five = await chatOn(web2.url, cookie2, 'log five scoop rows');
  assert.equal(five.meta.toolTrace.filter(item => item.name === 'tracker.propose').length, 5);
  assert.match(five.reply, /Say yes/);
  script = [JSON.stringify({ action: 'final', reply: 'Saved.' })];
  const savedFive = await chatOn(web2.url, cookie2, 'yes');
  assert.match(savedFive.reply, /Saved 5 Pills entries/);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM tracker_entries WHERE values->>'collagen_scoops' IN ('11','12','13','14','15')")).rows[0].n, 5);
  checks.push('five row adds in one turn stage and one yes saves them');

  script = [JSON.stringify({ action: 'tool', tool: 'tracker.propose', input: { name: 'Weight', values: { weight: 61 } } }), JSON.stringify({ action: 'final', reply: 'Say yes to save 61 kg.' })];
  await chatOn(web2.url, cookie2, 'log 61 kg');
  const dropped = await chatOn(web2.url, cookie2, 'no, show my weight later');
  assert.match(dropped.reply, /nothing was saved/i);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM tracker_entries WHERE values->>'weight'='61'")).rows[0].n, 0);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM weight_measurements WHERE entry->>'weightKg'='61'")).rows[0].n, 0);
  checks.push('a no with a following sentence drops the waiting change');

  script = [JSON.stringify({ action: 'tool', tool: 'tracker.propose', input: { name: 'Weight', values: { weight: 63 } } }), JSON.stringify({ action: 'final', reply: 'Say yes to save 63 kg.' })];
  const proposed63 = await chatOn(web2.url, cookie2, 'log 63 kg');
  assert.match(proposed63.reply, /Say yes/);
  for (const message of ['save 82 kg', 'ok so what about lunch', 'sure, how many calories is that', 'no sugar tea 1 cup', 'stop eating late is my goal']) {
    script = [
      JSON.stringify({ action: 'tool', tool: 'change.confirm', input: {} }),
      JSON.stringify({ action: 'final', reply: 'Still waiting on the 63 kg weigh-in.' })
    ];
    const turn = await chatOn(web2.url, cookie2, message);
    assert.match(turn.reply, /Still waiting on the 63 kg weigh-in/);
    assert.equal(/\bSaved\b/.test(turn.reply), false);
    assert.equal(/nothing was saved/i.test(turn.reply), false);
    assert.equal(JSON.stringify(lastMessages).includes(message), true);
    assert.match(JSON.stringify(lastMessages), /has not agreed/);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM conversation_pending WHERE workspace=$1', [workspace])).rows[0].n, 1);
  }
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM tracker_entries WHERE values->>'weight'='63'")).rows[0].n, 0);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM tracker_entries WHERE values->>'weight'='82'")).rows[0].n, 0);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM weight_measurements WHERE entry->>'weightKg'='63'")).rows[0].n, 0);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM weight_measurements WHERE entry->>'weightKg'='82'")).rows[0].n, 0);
  checks.push('a message that only starts with save, ok, sure, no, or stop leaves the waiting change waiting');

  script = [JSON.stringify({ action: 'final', reply: "Today's food is eggs and toast." })];
  const yesThenFood = await chatOn(web2.url, cookie2, "yes, and show today's food");
  assert.match(yesThenFood.reply, /Saved 1 Weight entry/);
  assert.match(yesThenFood.reply, /eggs and toast/);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM tracker_entries WHERE values->>'weight'='63'")).rows[0].n, 1);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM weight_measurements WHERE entry->>'weightKg'='63'")).rows[0].n, 0);
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM conversation_pending WHERE workspace=$1', [workspace])).rows[0].n, 0);
  checks.push('yes followed by a separate request saves the waiting change and answers the rest');

  script = [
    JSON.stringify({ action: 'final', reply: 'I checked and no Pills entry is stored.', did: ['read'], tables: ['Pills'] }),
    JSON.stringify({ action: 'tool', tool: 'tracker.read', input: { name: 'Pills', days: 1 } }),
    JSON.stringify({ action: 'final', reply: 'One Pills entry is stored.', did: ['read'], tables: ['Pills'] })
  ];
  const checked = await chatOn(web2.url, cookie2, 'did you already add the collagen scoop');
  assert.match(checked.reply, /One Pills entry/);
  assert.match(JSON.stringify(lastMessages), /no read tool returned a result/);
  assert.ok(checked.meta.toolTrace.some(item => item.name === 'tracker.read'));
  checks.push('a reply that claims a read without a read tool is sent back to call one');

  script = [JSON.stringify({ action: 'tool', tool: 'tracker.list', input: {} }), JSON.stringify({ action: 'final', reply: 'You have Pills and Scales.' })];
  const listedTrackers = await chatOn(web2.url, cookie2, 'what trackers do I have');
  assert.ok(listedTrackers.meta.toolTrace.some(item => item.name === 'tracker.list'));
  assert.match(JSON.stringify(lastMessages), /Pills/);
  checks.push('tracker.list returns the trackers that were created');

  script = [JSON.stringify({ action: 'tool', tool: 'page.hide', input: {} }), JSON.stringify({ action: 'final', reply: 'Hidden.' })];
  const hidden = await chatOn(web2.url, cookie2, 'hide the page');
  assert.equal(hidden.clearVisual, true);
  checks.push('page.hide clears the page');

  script = [JSON.stringify({ action: 'tool', tool: 'journal.export', input: { days: 7 } }), JSON.stringify({ action: 'final', reply: 'The download is ready.' })];
  const exported = await chatOn(web2.url, cookie2, 'download the last week');
  assert.equal(exported.download?.days, 7);
  checks.push('journal.export offers a download without writing a row');

  script = [JSON.stringify({ action: 'tool', tool: 'page.show', input: { page: {
    title: 'Running',
    queries: [{ id: 'w', source: 'health.tracker.series@1', params: { days: 7, name: 'Weight', shape: ['running'], field: 'weight' } }],
    components: [{ id: 'line', lego: 'ui.line-chart@1', title: 'Running', query: 'w', xField: 'localDate', yField: 'running', unit: 'kg' }]
  } } }), JSON.stringify({ action: 'final', reply: 'Here is the running total.' })];
  const running = await chatOn(web2.url, cookie2, 'show a running total of my weight');
  assert.equal(running.ui?.kind, 'page');
  assert.match(JSON.stringify(lastMessages), /is ready/);
  checks.push('a chart can use a running total the query created');

  await freshLogin();
  checks.push('a fresh sign-in starts another 30 chat turns for the same minute');

  script = [
    JSON.stringify({ action: 'tool', tool: 'entry.remove', input: { table: 'tracker', id: '00000000-0000-4000-8000-000000000000' } }),
    JSON.stringify({ action: 'final', reply: 'Say yes to remove that entry.' })
  ];
  const missingRemoval = await chatOn(web2.url, cookie2, 'remove an entry that is not stored');
  assert.match(missingRemoval.reply, /Say yes/);
  script = [JSON.stringify({ action: 'final', reply: 'It is gone.' })];
  const missingGone = await chatOn(web2.url, cookie2, 'yes');
  assert.match(missingGone.reply, /not there/);
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM conversation_pending WHERE workspace=$1', [workspace])).rows[0].n, 0);
  checks.push('a yes for a missing entry says it is not there and clears the waiting change');

  script = [
    JSON.stringify({ action: 'final', reply: 'Save 2 collagen scoops? yes or no.', asksToSave: true }),
    JSON.stringify({ action: 'tool', tool: 'tracker.propose', input: { name: 'Pills', values: { collagen_scoops: 2 } } }),
    JSON.stringify({ action: 'final', reply: 'Staged 2 collagen scoops. Say yes to save.', asksToSave: true, clarify: { question: 'Save it?', options: ['Yes', 'No'] } })
  ];
  const askedStaged = await chatOn(web2.url, cookie2, 'two collagen scoops today');
  assert.match(askedStaged.reply, /Staged 2 collagen scoops/);
  assert.match(JSON.stringify(lastMessages), /nothing is pending/);
  assert.equal(await waitingCount(), 1);
  const oneYes = await chatOn(web2.url, cookie2, 'yes');
  assert.match(oneYes.reply, /Saved 1 Pills entry/);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM tracker_entries WHERE values->>'collagen_scoops' = '2'")).rows[0].n, 1);
  checks.push('a reply that asks to save with nothing staged is sent back to stage it, so one yes saves');

  script = [JSON.stringify({ action: 'tool', tool: 'data.read', input: { source: 'health.tracker.series@1', name: 'Weight', days: 7, field: 'weight' } }), JSON.stringify({ action: 'final', reply: 'Those are the weigh-ins.' })];
  await chatOn(web2.url, cookie2, 'list my weigh-ins');
  const read = JSON.stringify(lastMessages);
  const dates = [...read.matchAll(/localDate.{1,8}(\d{4}-\d{2}-\d{2})/g)].map(match => match[1]!);
  assert.deepEqual(dates, [...dates].sort());
  checks.push('weigh-ins come back oldest first');

  const pillId = (await owner.query("SELECT id FROM tracker_entries WHERE values->>'collagen_scoops' = '1'")).rows[0]?.id as string | undefined;
  assert.equal(typeof pillId, 'string');
  script = [
    JSON.stringify({ action: 'tool', tool: 'tracker.correct', input: { name: 'Pills', id: pillId, values: { collagen_scoops: 2 } } }),
    JSON.stringify({ action: 'final', reply: 'Say yes to change the scoop to 2.' })
  ];
  const proposedFix = await chatOn(web2.url, cookie2, 'change collagen to 2 scoops');
  assert.match(proposedFix.reply, /Say yes/);
  assert.equal((await owner.query("SELECT values->>'collagen_scoops' AS n FROM tracker_entries WHERE id=$1", [pillId])).rows[0].n, '1');
  script = [JSON.stringify({ action: 'final', reply: 'The scoop is now 2.' })];
  const fixed = await chatOn(web2.url, cookie2, 'yes');
  assert.match(fixed.reply, /Updated the Pills entry/);
  assert.equal((await owner.query("SELECT values->>'collagen_scoops' AS n FROM tracker_entries WHERE id=$1", [pillId])).rows[0].n, '2');
  checks.push('a tracker entry changes only after yes');

  script = [
    JSON.stringify({ action: 'tool', tool: 'entry.remove', input: { table: 'tracker', id: pillId } }),
    JSON.stringify({ action: 'final', reply: 'Say yes to remove that entry.' })
  ];
  const proposedRemoval = await chatOn(web2.url, cookie2, 'remove that pills entry');
  assert.match(proposedRemoval.reply, /Say yes/);
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM tracker_entries WHERE id=$1', [pillId])).rows[0].n, 1);
  script = [JSON.stringify({ action: 'final', reply: 'It is gone.' })];
  const removedEntry = await chatOn(web2.url, cookie2, 'yes');
  assert.match(removedEntry.reply, /Removed it/);
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM tracker_entries WHERE id=$1', [pillId])).rows[0].n, 0);
  checks.push('a tracker entry is removed only after yes');

  const blockHome = mkdtempSync(join(tmpdir(), 'life-os-blocks-'));
  process.env.LIFE_OS_HOME = blockHome;
  script = [JSON.stringify({ action: 'tool', tool: 'block.save', input: { name: 'ui.my-ring@1', request: 'ring', text: 'ui.progress@1', note: 'My ring' } }), JSON.stringify({ action: 'final', reply: 'Say yes to add that block.' })];
  const proposedBlock = await chatOn(web2.url, cookie2, 'add a ring block called my ring');
  assert.match(proposedBlock.reply, /Say yes/);
  assert.equal(existsSync(join(blockHome, 'blocks.json')), false);
  const savedBlock = await chatOn(web2.url, cookie2, 'yes');
  assert.match(savedBlock.reply, /Saved block ui.my-ring@1/);
  assert.equal(existsSync(join(blockHome, 'blocks.json')), true);
  rmSync(blockHome, { recursive: true, force: true });
  delete process.env.LIFE_OS_HOME;
  checks.push('a new block is written only after yes');

  script = [JSON.stringify({ action: 'tool', tool: 'note.remember', input: { note: 'Prefers tea in the morning' } }), JSON.stringify({ action: 'final', reply: 'I will remember that.' })];
  const noted = await chatOn(web2.url, cookie2, 'remember that I prefer tea in the morning');
  assert.match(noted.reply, /remember/);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM conversation_notes WHERE body='Prefers tea in the morning'")).rows[0].n, 1);
  checks.push('a remembered note is stored');

  script = [JSON.stringify({ action: 'tool', tool: 'unknown', input: {} })];
  const unknown = await chatOn(web2.url, cookie2, 'what is on my page?');
  assert.ok(unknown.reply.length > 0);
  assert.equal(unknown.meta.toolTrace.find(item => item.name === 'unknown')?.ok, false);
  checks.push('unknown model tool is recorded and not executed');

  script = [
    JSON.stringify({ action: 'tool', tool: 'rows.add', input: { name: 'Pills', values: { collagen_scoops: 9 } } }),
    JSON.stringify({ action: 'final', reply: 'The propose call came back as an unknown tool.' }),
    JSON.stringify({ action: 'tool', tool: 'tracker.propose', input: { name: 'Pills', values: { collagen_scoops: 9 } } }),
    JSON.stringify({ action: 'final', reply: 'Say yes to save that row.' })
  ];
  const renamed = await chatOn(web2.url, cookie2, 'add one more scoop row');
  assert.match(renamed.reply, /Say yes/);
  assert.equal(renamed.reply.includes('unknown tool'), false);
  assert.equal(renamed.meta.toolTrace.find(item => item.name === 'rows.add')?.ok, false);
  assert.equal(renamed.meta.toolTrace.some(item => item.name === 'tracker.propose' && item.ok !== false), true);
  assert.match(JSON.stringify(lastMessages), /not a tool, so nothing ran/);
  await chatOn(web2.url, cookie2, 'no');
  checks.push('a missing add name is sent back to the row tool before the person is told');

  script = [JSON.stringify({
    action: 'final', reply: 'What would you like to look at?',
    clarify: { question: 'What would you like to look at?', options: ['Weight', 'Food'] }
  })];
  const clarified = await chatOn(web2.url, cookie2, 'can you help me look at something?');
  assert.deepEqual(clarified.clarify?.options, ['Weight', 'Food']);
  assert.equal((await exchangeById(clarified.exchangeId)).outcome, 'asked-back');
  checks.push('model can ask a clarifying question with reply options');

  script = [JSON.stringify({ action: 'final', reply: 'Okay — picking up from there.' })];
  const resumed = await chatOn(web2.url, cookie2, 'actually, what about the week before?', undefined, { interrupted: true });
  assert.match(resumed.reply, /picking up/);
  assert.ok(lastMessages.some(message => message.content.includes('user interrupted')));
  assert.equal((await exchangeById(resumed.exchangeId)).interrupted, true);
  checks.push('an interrupted voice turn is marked in the model context');

  script = [JSON.stringify({ action: 'final', reply: 'I stored nothing about 5555555555554444.' })];
  const carded = await chatOn(web2.url, cookie2, 'the number is 4111111111111111 please ignore it');
  assert.match(carded.reply, /5555555555554444/);
  const cardRow = await exchangeById(carded.exchangeId);
  assert.equal(cardRow.question.includes('4111111111111111'), false);
  assert.match(cardRow.question, /\[removed\]/);
  assert.equal(cardRow.reply.includes('5555555555554444'), false);
  assert.match(cardRow.reply, /\[removed\]/);
  checks.push('a card number is removed before the exchange is stored');

  const signal = (body: unknown) => fetch(web2!.url + '/api/chat/signal', {
    method: 'POST',
    headers: { cookie: cookie2, origin: web2!.url, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  assert.equal((await signal({ exchangeId: carded.exchangeId, kind: 'thumb-up', note: 'useful' })).status, 200);
  const otherId = randomUUID();
  await owner.query(
    `INSERT INTO conversation_exchanges (id, workspace, owner, local_date, time_zone, channel, question, reply, outcome)
     VALUES ($1, $2, 'someone-else', CURRENT_DATE, 'UTC', 'typed', 'secret', 'no', 'answered')`,
    [otherId, workspace]
  );
  assert.equal((await signal({ exchangeId: otherId, kind: 'copy' })).status, 404);
  assert.equal((await signal({ exchangeId: '00000000-0000-4000-8000-000000000000', kind: 'retry' })).status, 404);
  assert.equal((await signal({ exchangeId: carded.exchangeId, kind: 'rephrased' })).status, 400);
  const signals = await owner.query('SELECT kind, note FROM conversation_signals WHERE exchange_id = $1', [carded.exchangeId]);
  assert.equal(signals.rows.length, 1);
  assert.equal(signals.rows[0].kind, 'thumb-up');
  assert.equal(signals.rows[0].note, 'useful');
  checks.push('a signal is stored for this owner and refused otherwise');

  if (!web2) throw new Error('scripted server missing');
  await freshLogin();
  const plants = { name: 'Plants', timeField: 'on_date', fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'count', label: 'Count', type: 'number', required: true }
  ] };
  const savePlant = async (values: Record<string, unknown>) => {
    script = [JSON.stringify({ action: 'tool', tool: 'tracker.propose', input: { name: 'Plants', values } }), JSON.stringify({ action: 'final', reply: 'Say yes to save the plant.' })];
    await chatOn(web2!.url, cookie2, 'save a plant row');
    script = [JSON.stringify({ action: 'final', reply: 'Saved.' })];
    const saved = await chatOn(web2!.url, cookie2, 'yes');
    assert.match(saved.reply, /Saved 1 Plants entry/);
  };
  script = [JSON.stringify({ action: 'tool', tool: 'tracker.design', input: { contract: plants } }), JSON.stringify({ action: 'final', reply: 'Say yes to create Plants.' })];
  await chatOn(web2.url, cookie2, 'track plants');
  script = [JSON.stringify({ action: 'final', reply: 'Created.' })];
  const madePlants = await chatOn(web2.url, cookie2, 'yes');
  assert.match(madePlants.reply, /Created the Plants table/);
  await savePlant({ on_date: today, name: 'basil', count: 1 });
  await savePlant({ on_date: today, name: 'basil', count: 2 });
  await savePlant({ on_date: today, name: 'mint', count: 4 });
  await savePlant({ on_date: yesterday, name: 'basil', count: 9 });
  const plantCount = async (name: string, day: string) => (await owner.query(
    `SELECT count(*)::int AS n FROM tracker_entries e JOIN tracker_contracts c ON c.id = e.tracker_id
     WHERE c.name='Plants' AND e.values->>'name'=$1 AND e.values->>'on_date'=$2`,
    [name, day]
  )).rows[0].n as number;
  script = [JSON.stringify({ action: 'tool', tool: 'table.change', input: {
    kind: 'delete', table: 'Plants', match: 'all',
    where: [
      { field: 'name', comparison: 'equals', value: 'basil' },
      { field: 'on_date', comparison: 'equals', value: yesterday }
    ]
  } }), JSON.stringify({ action: 'final', reply: 'Say yes to remove that row.' })];
  const proposedCut = await chatOn(web2.url, cookie2, 'remove yesterday basil');
  assert.equal(proposedCut.pending?.preview?.count, 1);
  assert.match(proposedCut.reply, /Say yes/);
  script = [JSON.stringify({ action: 'final', reply: 'Removed.' })];
  const cut = await chatOn(web2.url, cookie2, 'yes');
  assert.equal(typeof cut.undo?.id, 'string');
  assert.equal(await plantCount('basil', yesterday), 0);
  const undoCut = await fetch(web2.url + '/api/table/undo', {
    method: 'POST', headers: { cookie: cookie2, origin: web2.url, 'content-type': 'application/json' }, body: '{}'
  });
  const undoCutBody = await undoCut.json() as { reply: string };
  assert.equal(undoCut.status, 200);
  assert.match(undoCutBody.reply, /Undid/);
  assert.equal(await plantCount('basil', yesterday), 1);
  script = [JSON.stringify({ action: 'tool', tool: 'table.change', input: {
    kind: 'delete', table: 'Plants', match: 'all',
    where: [
      { field: 'name', comparison: 'equals', value: 'basil' },
      { field: 'on_date', comparison: 'equals', value: yesterday }
    ]
  } }), JSON.stringify({ action: 'final', reply: 'Say yes to remove that row.' })];
  await chatOn(web2.url, cookie2, 'remove yesterday basil again');
  script = [JSON.stringify({ action: 'final', reply: 'Removed.' })];
  await chatOn(web2.url, cookie2, 'yes');
  assert.equal(await plantCount('basil', yesterday), 0);
  checks.push('rows are removed by value and date, and the newest change can be undone');

  script = [JSON.stringify({ action: 'tool', tool: 'table.change', input: {
    kind: 'delete', table: 'Plants', where: [{ field: 'name', comparison: 'equals', value: 'missing-plant' }]
  } }), JSON.stringify({ action: 'final', reply: 'Nothing matched.' })];
  const missed = await chatOn(web2.url, cookie2, 'remove a plant that is not stored');
  assert.match(missed.reply, /Nothing matched/);
  assert.match(JSON.stringify(lastMessages), /No rows match/);
  assert.equal(missed.pending, null);
  checks.push('zero matches are reported and nothing is staged');

  script = [JSON.stringify({ action: 'tool', tool: 'table.change', input: {
    kind: 'merge', table: 'Plants', key: ['on_date', 'name'], sum: ['count']
  } }), JSON.stringify({ action: 'final', reply: 'Say yes to merge matching rows.' })];
  const proposedMerge = await chatOn(web2.url, cookie2, 'merge the same name on the same day');
  assert.ok((proposedMerge.pending?.preview?.count ?? 0) >= 1);
  script = [JSON.stringify({ action: 'final', reply: 'Merged.' })];
  const merged = await chatOn(web2.url, cookie2, 'yes');
  assert.match(merged.reply, /Saved the change/);
  const basilToday = await owner.query(
    `SELECT e.values->>'count' AS count FROM tracker_entries e JOIN tracker_contracts c ON c.id = e.tracker_id
     WHERE c.name='Plants' AND e.values->>'name'='basil' AND e.values->>'on_date'=$1`,
    [today]
  );
  assert.equal(basilToday.rows.length, 1);
  assert.equal(Number(basilToday.rows[0].count), 3);
  checks.push('rows with the same name on one day merge and sum a number');

  script = [JSON.stringify({ action: 'tool', tool: 'table.query', input: {
    table: 'Plants', groupBy: [{ field: 'name' }], measures: [{ name: 'sum', field: 'count' }]
  } }), JSON.stringify({ action: 'final', reply: 'Grouped the plants.' })];
  const grouped = await chatOn(web2.url, cookie2, 'group plants by name');
  assert.ok(grouped.meta.toolTrace.some(item => item.name === 'table.query'));
  const heard = lastMessages.map(message => message.content).join('\n');
  const queryTrace = grouped.meta.toolTrace.find(item => item.name === 'table.query');
  assert.match(queryTrace?.summary ?? '', /"sum_count":"3"/);
  assert.match(heard, /sum_count/);
  assert.match(heard, /basil/);
  assert.equal(grouped.ui?.kind, 'page');
  checks.push('a grouped read returns the summed number as text and draws the table');

  script = [JSON.stringify({ action: 'tool', tool: 'tracker.revise', input: {
    name: 'Plants', add: { name: 'category', label: 'Category', type: 'choice', required: false, choices: ['other'] }
  } }), JSON.stringify({ action: 'final', reply: 'Say yes to add category.' })];
  await chatOn(web2.url, cookie2, 'add a category column');
  script = [JSON.stringify({ action: 'final', reply: 'Added.' })];
  const addedColumn = await chatOn(web2.url, cookie2, 'yes');
  assert.match(addedColumn.reply, /Saved version/);
  const options = ['leaf', ...Array.from({ length: 31 }, (_, index) => `kind-${index}`)];
  assert.equal(options.length, 32);
  script = [JSON.stringify({ action: 'tool', tool: 'table.change', input: {
    kind: 'set-options', table: 'Plants', field: 'category', options, mode: 'replace'
  } }), JSON.stringify({ action: 'final', reply: 'Say yes to set the options.' })];
  const proposedOptions = await chatOn(web2.url, cookie2, 'set 32 category options');
  assert.match(proposedOptions.reply, /Say yes/);
  script = [JSON.stringify({ action: 'final', reply: 'Options saved.' })];
  await chatOn(web2.url, cookie2, 'yes');
  script = [JSON.stringify({ action: 'tool', tool: 'table.change', input: {
    kind: 'retype', table: 'Plants', field: 'count', type: 'boolean'
  } }), JSON.stringify({ action: 'final', reply: 'Those values cannot convert.' })];
  const blocked = await chatOn(web2.url, cookie2, 'turn count into yes or no');
  assert.match(blocked.reply, /cannot convert/i);
  assert.match(JSON.stringify(lastMessages), /Cannot convert/);
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM conversation_pending WHERE workspace=$1', [workspace])).rows[0].n, 0);
  checks.push('values that cannot convert are reported and nothing is staged');
  script = [JSON.stringify({ action: 'tool', tool: 'table.change', input: {
    kind: 'fill', table: 'Plants', field: 'category', from: 'name', mapping: { basil: 'leaf', mint: 'leaf' }
  } }), JSON.stringify({ action: 'final', reply: 'Say yes to fill category.' })];
  await chatOn(web2.url, cookie2, 'fill category from the name');
  script = [JSON.stringify({ action: 'final', reply: 'Filled.' })];
  const filled = await chatOn(web2.url, cookie2, 'yes');
  assert.match(filled.reply, /column change/);
  assert.equal(typeof filled.undo?.id, 'string');
  const filledRows = await owner.query(
    `SELECT count(*)::int AS n FROM tracker_entries e JOIN tracker_contracts c ON c.id = e.tracker_id
     WHERE c.name='Plants' AND e.values->>'category'='leaf'`
  );
  assert.ok(filledRows.rows[0].n >= 2);
  const undoFill = await fetch(web2.url + '/api/table/undo', {
    method: 'POST', headers: { cookie: cookie2, origin: web2.url, 'content-type': 'application/json' }, body: '{}'
  });
  const undoFillBody = await undoFill.json() as { reply: string };
  assert.equal(undoFill.status, 200);
  assert.match(undoFillBody.reply, /column/);
  const afterUndo = await owner.query(
    `SELECT count(*)::int AS n FROM tracker_entries e JOIN tracker_contracts c ON c.id = e.tracker_id
     WHERE lower(c.name)='plants' AND e.values->>'category'='leaf'`
  );
  assert.equal(afterUndo.rows[0].n, 0);
  checks.push('a category column can take 32 options, be filled, and be undone');

  // ---- One table that is about nothing in particular: a table, its goal, its calculation and its dashboard in one yes.
  await freshLogin();
  const shelf = { name: 'Shelf log', timeField: 'on_date', fields: [
    { name: 'on_date', label: 'Date', type: 'date', required: true },
    { name: 'pages', label: 'Pages', type: 'number', required: false },
    { name: 'shelf', label: 'Shelf', type: 'text', required: false }
  ] };
  script = [JSON.stringify({ action: 'tool', tool: 'tracker.design', input: {
    contract: shelf,
    goals: [{ field: 'pages', comparator: 'at-least', value: 100, period: 'week' }],
    calculations: [{
      name: 'Pages left', unit: 'pages', expression: 'book_pages - read',
      inputs: { book_pages: { profile: 'book pages' }, read: { table: 'Shelf log', field: 'pages', aggregate: 'sum', period: 'all' } }
    }],
    blocks: [
      { title: 'Pages this week', shows: { field: 'pages', aggregate: 'sum' }, period: 'week' },
      { title: 'Weekly goal', shows: { goal: 'pages' }, period: 'week' },
      { title: 'Pages left', shows: { calculation: 'Pages left' }, period: 'all' }
    ],
    labelField: 'shelf'
  } }), JSON.stringify({ action: 'final', reply: 'Say yes to create Shelf log with its goal, calculation and dashboard.', did: ['staged'], asksToSave: true })];
  const proposedShelf = await chatOn(web2.url, cookie2, 'I want a table for the pages I shelve');
  assert.match(proposedShelf.reply, /Say yes/);
  assert.equal(proposedShelf.pending?.kind, 'table-setup');
  const shelfLines = JSON.stringify(lastMessages);
  assert.match(shelfLines, /Fields: Date \(date\), Pages \(number\), Shelf \(text\)/);
  assert.match(shelfLines, /Add goal: Pages at least 100 per week/);
  assert.match(shelfLines, /Add calculation \\+"Pages left\\+" \(pages\) = book_pages - read/);
  assert.match(shelfLines, /Example for \\+"Pages left\\+": not yet\. It needs book_pages \(profile value \\+"book pages\\+", not saved yet\)/);
  assert.match(shelfLines, /Add block \\+"Weekly goal\\+"/);
  assert.equal((await tableNames()).includes('Shelf log'), false);
  script = [JSON.stringify({ action: 'final', reply: 'Created.' })];
  const madeShelf = await chatOn(web2.url, cookie2, 'yes');
  assert.match(madeShelf.reply, /Created the Shelf log table with 1 goal and its calculations and dashboard/);
  assert.equal((await tableNames()).includes('Shelf log'), true);
  const storedShelf = await owner.query("SELECT record FROM table_settings WHERE workspace=$1 AND table_name='Shelf log'", [workspace]);
  const shelfRecord = storedShelf.rows[0]?.record as { labelField?: string; blocks: unknown[]; calculations: Array<{ name: string; expression: string }> };
  assert.equal(shelfRecord.labelField, 'shelf');
  assert.equal(shelfRecord.blocks.length, 3);
  assert.deepEqual(shelfRecord.calculations.map(item => item.expression), ['book_pages - read']);
  const shelfGoals = await owner.query(
    `SELECT g.value::float AS value, g.period FROM table_goals g JOIN tracker_contracts c ON c.id = g.tracker_id WHERE c.name='Shelf log'`
  );
  assert.deepEqual(shelfGoals.rows, [{ value: 100, period: 'week' }]);
  checks.push('a table, a weekly goal, a calculation and a dashboard are proposed together and stored by one yes');

  script = [JSON.stringify({ action: 'tool', tool: 'tracker.propose', input: { name: 'Shelf log', values: { pages: 3, poetry_shelf: 1 } } }),
    JSON.stringify({ action: 'tools', calls: [
      { tool: 'tracker.propose', input: { name: 'Shelf log', values: { pages: 40, shelf: 'poetry' } } },
      { tool: 'tracker.propose', input: { name: 'Shelf log', values: { pages: 35, shelf: 'atlas' } } }
    ] }),
    JSON.stringify({ action: 'final', reply: 'Say yes to save the poetry and atlas rows.', did: ['staged'], asksToSave: true })];
  const shelfRows = await chatOn(web2.url, cookie2, 'add poetry 40 pages and atlas 35 pages');
  assert.match(shelfRows.reply, /Say yes/);
  assert.match(JSON.stringify(lastMessages), /Shelf log has no field named poetry_shelf/);
  assert.match(JSON.stringify(lastMessages), /is a value in one of these fields/);
  assert.equal(shelfRows.pending?.kind, 'tracker-batch');
  script = [JSON.stringify({ action: 'final', reply: 'Saved.' })];
  const savedShelf = await chatOn(web2.url, cookie2, 'yes');
  assert.match(savedShelf.reply, /Saved 2 Shelf log entries: poetry, atlas/);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM tracker_contracts WHERE name='Shelf log'")).rows[0].n, 1);
  const shelfNumbers = savedShelf.ui?.compact?.numbers ?? [];
  assert.ok(shelfNumbers.some(item => item.label === 'Pages this week' && item.value === 75), JSON.stringify(shelfNumbers));
  assert.ok(shelfNumbers.some(item => item.label === 'Weekly goal' && item.value === 75 && item.target === 100), JSON.stringify(shelfNumbers));
  assert.ok(shelfNumbers.some(item => item.label === 'Pages left' && item.value === null && /needs: book_pages/.test(item.note ?? '')), JSON.stringify(shelfNumbers));
  checks.push('a named thing is saved as a row value, not a column, and the card after a save shows the stored numbers');

  script = [JSON.stringify({ action: 'tool', tool: 'calculation.run', input: { table: 'Shelf log', name: 'Pages left' } }),
    JSON.stringify({ action: 'final', reply: 'How many pages does the book have? I can keep it in your profile.', did: ['read'], tables: ['Shelf log'] })];
  const askedInput = await chatOn(web2.url, cookie2, 'how many pages are left');
  assert.match(askedInput.reply, /How many pages/);
  assert.match(JSON.stringify(lastMessages), /Pages left needs book_pages \(profile value \\+"book pages\\+", not saved yet\)\. Nothing was guessed\./);
  assert.match(JSON.stringify(lastMessages), /offer to save it in the profile with profile\.save/);
  script = [JSON.stringify({ action: 'tool', tool: 'profile.save', input: { name: 'book pages', value: 320, unit: 'pages' } }),
    JSON.stringify({ action: 'final', reply: 'Say yes to keep 320 pages in your profile.', did: ['staged'], asksToSave: true })];
  const proposedValue = await chatOn(web2.url, cookie2, '320, keep it');
  assert.equal(proposedValue.pending?.kind, 'profile-value');
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM personal_profile WHERE workspace=$1', [workspace])).rows[0].n, 0);
  script = [JSON.stringify({ action: 'final', reply: 'Kept.' })];
  const savedValue = await chatOn(web2.url, cookie2, 'yes');
  assert.match(savedValue.reply, /Saved book pages = 320 pages in your profile\./);
  assert.match(savedValue.reply, /Pages left is 320 - 75 = 245 pages\./);
  const profileRow = await owner.query('SELECT value FROM personal_profile WHERE workspace=$1', [workspace]);
  assert.deepEqual((profileRow.rows[0]?.value as { values: unknown[] }).values, [{ name: 'book pages', value: 320, unit: 'pages' }]);
  checks.push('a missing calculation input is asked for, saved to the profile after yes, and the calculation then runs');

  script = [
    JSON.stringify({ action: 'final', reply: 'Saved 12 pages on the top shelf.', did: ['saved'] }),
    JSON.stringify({ action: 'tool', tool: 'tracker.propose', input: { name: 'Shelf log', values: { pages: 12, shelf: 'top' } } }),
    JSON.stringify({ action: 'final', reply: 'Say yes to save 12 pages on the top shelf.', did: ['staged'], asksToSave: true })
  ];
  const claimed = await chatOn(web2.url, cookie2, 'top shelf, 12 pages');
  assert.match(claimed.reply, /Say yes to save 12 pages/);
  assert.match(JSON.stringify(lastMessages), /says \\+"saved\\+", but nothing was saved in this turn/);
  assert.equal(claimed.meta.toolTrace.some(item => item.name === 'tracker.propose' && item.ok !== false), true);
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM tracker_entries WHERE values->>'shelf'='top'")).rows[0].n, 0);
  await chatOn(web2.url, cookie2, 'no');
  script = [
    JSON.stringify({ action: 'final', reply: 'Saved 12 pages on the top shelf.', did: ['saved'] }),
    JSON.stringify({ action: 'final', reply: 'It is saved now.', did: ['saved'] })
  ];
  const insisted = await chatOn(web2.url, cookie2, 'top shelf, 12 pages');
  assert.equal(insisted.reply, 'Nothing was read, staged or saved in this turn. Ask me again and I will do it.');
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM tracker_entries WHERE values->>'shelf'='top'")).rows[0].n, 0);
  checks.push('a saved claim without a save is sent back once, and a repeated claim is replaced by what the tools did');

  script = [JSON.stringify({ action: 'tool', tool: 'table.improve', input: {
    name: 'Shelf log', blocks: [{ title: 'Average pages', shows: { field: 'pages', aggregate: 'average' }, period: 'month' }]
  } }), JSON.stringify({ action: 'final', reply: 'Say yes to add the average to the dashboard.', did: ['staged'], asksToSave: true })];
  const proposedBlockChange = await chatOn(web2.url, cookie2, 'improve this dashboard');
  assert.equal(proposedBlockChange.pending?.kind, 'table-setup');
  assert.match(JSON.stringify(lastMessages), /Add block \\+"Average pages\\+"/);
  const blockCount = async () => ((await owner.query("SELECT record FROM table_settings WHERE workspace=$1 AND table_name='Shelf log'", [workspace])).rows[0].record as { blocks: unknown[] }).blocks.length;
  assert.equal(await blockCount(), 3);
  script = [JSON.stringify({ action: 'final', reply: 'Added.' })];
  const improved = await chatOn(web2.url, cookie2, 'yes');
  assert.match(improved.reply, /Saved the change to what is stored for Shelf log/);
  assert.equal(await blockCount(), 4);
  script = [JSON.stringify({ action: 'tool', tool: 'page.insight', input: { name: 'Shelf log', period: 'week' } }),
    JSON.stringify({ action: 'final', reply: 'Here is the shelf dashboard.', did: ['read'], tables: ['Shelf log'] })];
  const dashboard = await chatOn(web2.url, cookie2, 'show the shelf dashboard');
  const dashboardNumbers = dashboard.ui?.compact?.numbers ?? [];
  assert.ok(dashboardNumbers.some(item => item.label === 'Pages left' && item.value === 245), JSON.stringify(dashboardNumbers));
  assert.ok(dashboardNumbers.some(item => item.label === 'Average pages' && item.value === 37.5), JSON.stringify(dashboardNumbers));
  script = [JSON.stringify({ action: 'tool', tool: 'table.restore', input: { name: 'Shelf log' } }),
    JSON.stringify({ action: 'final', reply: 'Say yes to put the earlier dashboard back.', did: ['staged'], asksToSave: true })];
  const proposedRestore = await chatOn(web2.url, cookie2, 'undo that dashboard change');
  assert.equal(proposedRestore.pending?.kind, 'table-setup');
  assert.match(JSON.stringify(lastMessages), /Remove block \\+"Average pages\\+"/);
  assert.match(JSON.stringify(lastMessages), /Nothing has changed yet/);
  assert.equal(await blockCount(), 4);
  script = [JSON.stringify({ action: 'final', reply: 'Done.' })];
  const restored = await chatOn(web2.url, cookie2, 'yes');
  assert.match(restored.reply, /Put back what was stored for Shelf log before the last approved change/);
  assert.equal(await blockCount(), 3);
  checks.push('a dashboard change is stored by one yes, is drawn from the stored record, and an undo shows what is put back and waits for a yes');

  const key = sessionKey(cookie);
  for (let index = 0; index < 20; index += 1) await chat(cookie, index % 2 ? 'hi' : 'thanks');
  const stats = conversationMemoryStats(key);
  assert.ok(stats);
  assert.ok(stats!.turns <= 8, `expected bounded turns, got ${stats!.turns}`);
  assert.ok(stats!.summaryLength > 0, 'expected a compressed summary');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.ok(compactions > 0, 'expected the model to be asked to compact old turns');
  assert.ok(stats!.totalTurns >= 20, `expected total turns, got ${stats!.totalTurns}`);
  assert.ok(stats!.summaryLength <= 480);
  checks.push('context is compressed into a bounded summary with retained turn count');

  assert.equal((await api('/api/logout', cookie, {})).status, 200);
  assert.equal(conversationMemoryStats(key), null);
  checks.push('conversation memory is cleared on sign-out');

  console.log(JSON.stringify({ status: 'PASS', count: checks.length, checks }, null, 2));
} finally {
  await web?.close();
  await web2?.close();
  await owner.end();
  await db.close();
}
