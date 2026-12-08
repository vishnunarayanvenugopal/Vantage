import { scryptSync } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createComposerAgent, createConversationAgent } from '../apps/health-web/src/composer-agent.js';
import {
  conversationTurn,
  replyInProgress,
  staticSystemPrefix,
  type ConversationTurnInput
} from '../apps/health-web/src/conversation-runtime.js';
import { runLegoFind } from '../apps/health-web/src/lego-find.js';
import { startLocalDatabase } from '../apps/health-web/src/local-db.js';
import { layoutPage } from '../apps/health-web/src/page-spec.js';
import { personalLatest } from '../apps/health-web/src/personal-adaptive.js';
import { startWeb } from '../apps/health-web/src/server.js';
import { clearMcpCache, mcpAllowlist, toolGuide } from '../apps/health-web/src/tool-registry.js';
import { addNote } from '../apps/health-web/src/user-notes.js';
import { listTrackers, saveEntry, saveTracker } from '../apps/health-web/src/trackers.js';

const workspace = 'personal-0000000000000001';
const ownerName = 'owner';
const password = 'synthetic-chat-harness-pass';
const salt = '0123456789abcdef0123456789abcdef';
const accounts = [{ username: ownerName, workspace, salt, digest: scryptSync(password, salt, 64).toString('hex') }];
const home = mkdtempSync(join(tmpdir(), 'chat-harness-cache-'));

let database: Awaited<ReturnType<typeof startLocalDatabase>> | undefined;
let admin: Pool | undefined;
let runtime: Pool | undefined;

beforeAll(async () => {
  process.env.LIFE_OS_HOME = home;
  database = await startLocalDatabase(undefined, 'personal');
  if (!database.personalUrl) throw new Error('personal database url missing');
  admin = new Pool({ connectionString: database.ownerUrl });
  await admin.query("UPDATE runtime_identity SET workspace=$1 WHERE role_name='health_personal_runtime'", [workspace]);
  await admin.query('UPDATE personal_release SET workspace=$1', [workspace]);
  runtime = new Pool({ connectionString: database.personalUrl() });
}, 120_000);

afterAll(async () => {
  delete process.env.LIFE_OS_MCP_ALLOWLIST;
  clearMcpCache();
  await runtime?.end();
  await admin?.end();
  await database?.close();
  rmSync(home, { recursive: true, force: true });
}, 60_000);

function pool(): Pool {
  if (!runtime) throw new Error('database did not start');
  return runtime;
}

describe('chat harness prompt caching, lego discovery, SSE streaming, and MCP schema caching', () => {
  it('keeps the >15k static system prefix byte-for-byte identical across dates, rows, notes, and open views', async () => {
    delete process.env.LIFE_OS_MCP_ALLOWLIST;
    clearMcpCache();

    expect(Object.is(toolGuide(), toolGuide())).toBe(true);
    const prefix = staticSystemPrefix();
    expect(prefix.length).toBeGreaterThan(15_000);
    expect(prefix).toContain(toolGuide());

    let systemDayOne = '';
    await conversationTurn({
      pool: pool(),
      workspace,
      owner: ownerName,
      sessionKey: 'prefix-day-one',
      message: 'hello',
      day: { localDate: '2026-11-28', timeZone: 'UTC' },
      router: undefined as never,
      context: undefined as never,
      composer: undefined as never,
      registered: false,
      allowUi: true,
      generate: async messages => {
        if (!systemDayOne) systemDayOne = messages[0]?.content ?? '';
        return { text: JSON.stringify({ action: 'final', reply: 'Hi there!', did: ['none'] }), model: 'synthetic' };
      }
    });

    const chapters = await saveTracker(pool(), workspace, ownerName, {
      name: 'Chapters',
      timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'pages', label: 'Pages', type: 'number', unit: 'pages', required: false },
        { name: 'shelf', label: 'Shelf', type: 'text', required: false }
      ]
    });
    await saveEntry(
      pool(), workspace, ownerName, ownerName, chapters.id,
      { on_date: '2026-12-01', pages: 42, shelf: 'fiction' },
      '2026-12-01T09:00:00.000Z', 'Asia/Kolkata', 'prefix-entry-1'
    );
    await addNote(pool(), workspace, ownerName, 'Prefers hardcover editions');

    const openPage = layoutPage({
      title: 'Chapters Desk',
      queries: [{ id: 'q', source: 'tables.query@1', params: { name: 'Chapters' } }],
      components: [{ id: 'head', lego: 'ui.heading@1', text: 'Chapters Desk' }]
    });

    let systemDayTwo = '';
    await conversationTurn({
      pool: pool(),
      workspace,
      owner: ownerName,
      sessionKey: 'prefix-day-two',
      message: 'what is on my desk?',
      day: { localDate: '2026-12-01', timeZone: 'Asia/Kolkata' },
      current: openPage,
      interrupted: true,
      router: undefined as never,
      context: undefined as never,
      composer: undefined as never,
      registered: false,
      allowUi: true,
      generate: async messages => {
        if (!systemDayTwo) systemDayTwo = messages[0]?.content ?? '';
        return { text: JSON.stringify({ action: 'final', reply: 'Chapters Desk is open.', did: ['none'] }), model: 'synthetic' };
      }
    });

    expect(systemDayOne.slice(0, prefix.length)).toBe(prefix);
    expect(systemDayTwo.slice(0, prefix.length)).toBe(prefix);
    expect(systemDayOne.slice(0, prefix.length)).toBe(systemDayTwo.slice(0, prefix.length));
    expect(systemDayOne.slice(prefix.length)).not.toBe(systemDayTwo.slice(prefix.length));
    expect(systemDayTwo.slice(prefix.length)).toContain('Chapters today:');
    expect(systemDayTwo.slice(prefix.length)).toContain('Chapters Desk');
  });

  it('discovers common legos via lego.find and builds a Reading tracker + custom reusable-lego dashboard in chat', async () => {
    const byFieldType = runLegoFind({ fieldType: 'number' }).data as Array<{ id: string }>;
    expect(byFieldType.map(item => item.id)).toEqual(expect.arrayContaining([
      'ui.kpi@1',
      'ui.line-chart@1',
      'ui.goal@1',
      'ui.ring@1',
      'ui.calendar@1'
    ]));
    const byFocusDraw = runLegoFind({ draw: 'focus-now' }).data as Array<{ id: string }>;
    expect(byFocusDraw.map(item => item.id)).toContain('ui.focus-now@1');
    const byFocusGroup = runLegoFind({ group: 'focus' }).data as Array<{ id: string }>;
    expect(byFocusGroup.map(item => item.id)).toContain('ui.focus-now@1');
    const byFocusQuery = runLegoFind({ query: 'next item' }).data as Array<{ id: string }>;
    expect(byFocusQuery.map(item => item.id)).toContain('ui.focus-now@1');
    const byCompare = runLegoFind({ group: 'compare' }).data as Array<{ id: string }>;
    expect(byCompare.map(item => item.id)).toContain('ui.matrix@1');
    const byMap = runLegoFind({ group: 'map' }).data as Array<{ id: string }>;
    expect(byMap.map(item => item.id)).toContain('ui.region-map@1');
    const byNumbers = runLegoFind({ group: 'numbers' }).data as Array<{ id: string }>;
    expect(byNumbers.map(item => item.id)).toContain('ui.metric-summary@1');

    if (!database?.personalUrl) throw new Error('personal database url missing');
    const web = await startWeb(database.personalUrl(), accounts, 0, undefined, undefined, 'personal');
    try {
      const signedIn = await fetch(`${web.url}/api/login`, {
        method: 'POST',
        headers: { origin: web.url, 'content-type': 'application/json' },
        body: JSON.stringify({ username: ownerName, password })
      });
      expect(signedIn.status).toBe(200);

      // Drive conversationTurn directly with router/context via a scripted multi-step build sequence.
      const designSteps = [
        {
          action: 'tools',
          calls: [
            { tool: 'lego.find', input: { fieldType: 'number' } },
            { tool: 'lego.find', input: { draw: 'focus-now' } }
          ]
        },
        {
          action: 'tool',
          tool: 'tracker.design',
          input: {
            contract: {
              name: 'Reading',
              timeField: 'on_date',
              fields: [
                { name: 'on_date', label: 'Date', type: 'date', required: true },
                { name: 'book_title', label: 'Title', type: 'text', required: false },
                { name: 'shelf', label: 'Shelf', type: 'text', required: false },
                { name: 'stage', label: 'Stage', type: 'text', required: false },
                { name: 'pages', label: 'Pages', type: 'number', unit: 'pages', required: false },
                { name: 'bookmarks', label: 'Bookmarks', type: 'number', required: false }
              ]
            },
            goals: [{ field: 'pages', comparator: 'at-least', value: 140, period: 'week' }],
            calculations: [{
              name: 'Daily pace',
              unit: 'pages',
              expression: 'total / 7',
              inputs: {
                total: { table: 'Reading', field: 'pages', aggregate: 'sum', period: 'week' }
              }
            }],
            blocks: [
              { title: 'Pages this week', lego: 'ui.kpi@1', shows: { field: 'pages', aggregate: 'sum' }, period: 'week' },
              { title: 'Weekly target', lego: 'ui.goal@1', shows: { goal: 'pages' }, period: 'week' },
              { title: 'Pages over days', lego: 'ui.area@1', shows: { field: 'pages', aggregate: 'sum' }, period: 'all' },
              { title: 'Daily pace', lego: 'ui.line-chart@1', shows: { calculation: 'Daily pace' }, period: 'week' }
            ],
            labelField: 'shelf'
          }
        },
        {
          action: 'final',
          reply: 'Ready to create Reading with a 140-page weekly goal, Daily pace calculation, and dashboard. Say yes to save.',
          did: ['staged'],
          asksToSave: true
        }
      ];

      let cursor = 0;
      const proposed = await conversationTurn({
        pool: pool(),
        workspace,
        owner: ownerName,
        sessionKey: 'build-reading',
        message: 'Create a Reading tracker with weekly page goals and reusable blocks',
        day: { localDate: '2026-12-01', timeZone: 'UTC' },
        router: undefined as never,
        context: undefined as never,
        composer: createComposerAgent(null),
        registered: false,
        allowUi: true,
        generate: async () => ({ text: JSON.stringify(designSteps[cursor++] ?? { action: 'final', reply: '[]' }), model: 'synthetic' })
      });

      expect(proposed.pending?.kind).toBe('table-setup');
      expect(proposed.meta.toolTrace.every(item => item.ok === true)).toBe(true);
      expect(proposed.steps.map(step => step.label)).toEqual([
        'Choosing blocks',
        'Choosing blocks',
        'Planning the table'
      ]);

      const confirmed = await conversationTurn({
        pool: pool(),
        workspace,
        owner: ownerName,
        sessionKey: 'build-reading',
        message: 'yes',
        day: { localDate: '2026-12-01', timeZone: 'UTC' },
        router: undefined as never,
        context: undefined as never,
        composer: createComposerAgent(null),
        registered: false,
        allowUi: true
      });
      expect(confirmed.reply).toContain('Created the Reading table');

      const reading = (await listTrackers(pool(), workspace, ownerName)).find(item => item.name === 'Reading');
      expect(reading).toBeDefined();
      await saveEntry(
        pool(), workspace, ownerName, ownerName, reading!.id,
        { on_date: '2026-12-01', book_title: 'Craft Notes', shelf: 'Studio', stage: 'Active', pages: 35 },
        '2026-12-01T10:00:00.000Z', 'UTC', 'reading-row-1'
      );

      // Now build and save a custom Reading dashboard via /api/chat with page.show + page.save!
      const showAndSaveSteps = [
        {
          action: 'tool',
          tool: 'page.show',
          input: {
            page: {
              title: 'Reading Studio',
              queries: [
                { id: 'rows', source: 'tables.query@1', params: { name: 'Reading', request: JSON.stringify({ table: 'Reading' }) } }
              ],
              components: [
                { id: 'spot', lego: 'ui.focus-now@1', title: 'Read next', query: 'rows', labelField: 'book_title', groupField: 'shelf' },
                { id: 'grid', lego: 'ui.matrix@1', title: 'By shelf and stage', query: 'rows', rowField: 'shelf', columnField: 'stage', labelField: 'book_title' },
                { id: 'total', lego: 'ui.kpi@1', title: 'Pages read', query: 'rows', valueField: 'pages', aggregation: 'sum', unit: 'pages' },
                { id: 'cal', lego: 'ui.calendar@1', title: 'Daily pages', query: 'rows', xField: 'on_date', yField: 'pages' }
              ]
            }
          }
        },
        {
          action: 'tool',
          tool: 'page.save',
          input: { name: 'Reading Studio' }
        },
        {
          action: 'final',
          reply: 'Reading Studio is open and saved.',
          did: ['read', 'saved']
        }
      ];
      let pageCursor = 0;
      const cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!;
      await web.close();

      const chatWeb = await startWeb(
        database.personalUrl(),
        accounts,
        0,
        undefined,
        undefined,
        'personal',
        createComposerAgent(null),
        createConversationAgent({
          id: 'synthetic-chat',
          generate: async () => ({
            text: JSON.stringify(showAndSaveSteps[pageCursor++] ?? { action: 'final', reply: '[]' }),
            model: 'synthetic-chat',
            usage: null,
            finishReason: 'stop',
            wallMs: 1
          })
        })
      );
      try {
        const loginRes = await fetch(`${chatWeb.url}/api/login`, {
          method: 'POST',
          headers: { origin: chatWeb.url, 'content-type': 'application/json' },
          body: JSON.stringify({ username: ownerName, password })
        });
        const chatCookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
        const res = await fetch(`${chatWeb.url}/api/chat`, {
          method: 'POST',
          headers: { cookie: chatCookie, origin: chatWeb.url, 'content-type': 'application/json' },
          body: JSON.stringify({ message: 'Build and save my Reading Studio dashboard' })
        });
        expect(res.status).toBe(200);
        const turn = await res.json() as {
          reply: string;
          steps: Array<{ label: string }>;
          ui?: { kind: string; pageSpec: { components: Array<{ id: string; lego: string; draw?: string }> } };
          meta: { toolTrace: Array<{ name: string; ok?: boolean }> };
        };
        expect(turn.meta.toolTrace).toEqual([
          expect.objectContaining({ name: 'page.show', ok: true }),
          expect.objectContaining({ name: 'page.save', ok: true })
        ]);
        expect(turn.reply).toContain('Reading Studio is open and saved.');
        expect(turn.steps.map(step => step.label)).toEqual([
          'Drawing the dashboard',
          'Saving the dashboard'
        ]);
        expect(turn.ui?.kind).toBe('page');
        const draws = turn.ui?.pageSpec.components.map(component => component.draw);
        expect(draws).toEqual(['text', 'focus-now', 'matrix', 'number', 'calendar']);
        const savedView = await personalLatest(pool(), workspace, ownerName, 'Reading Studio');
        expect(savedView?.name).toBe('Reading Studio');
      } finally {
        await chatWeb.close();
      }
      void cookie;
    } finally {
      await web.close().catch(() => undefined);
    }
  });

  it('streams status, tool, ui, mid-escape-safe token chunks, and done in real time over POST /api/chat', async () => {
    expect(replyInProgress('{"action":"final","reply":"Line one\\')).toBe('Line one');
    expect(replyInProgress('{"action":"final","reply":"Line one\\nLine two \\')).toBe('Line one\nLine two ');
    expect(replyInProgress('{"action":"final","reply":"Line one\\nLine two \\"quoted\\" \\u00')).toBe('Line one\nLine two "quoted" ');
    expect(replyInProgress('{"action":"final","reply":"Line one\\nLine two \\"quoted\\" \\u0041"}')).toBe('Line one\nLine two "quoted" A');

    if (!database?.personalUrl) throw new Error('personal database url missing');
    let callIndex = 0;
    const sseWeb = await startWeb(
      database.personalUrl(),
      accounts,
      0,
      undefined,
      undefined,
      'personal',
      createComposerAgent(null),
      createConversationAgent({
        id: 'synthetic-sse',
        generate: async (_messages, _seed, onPartial) => {
          callIndex += 1;
          if (callIndex === 1) {
            return {
              text: JSON.stringify({ action: 'tool', tool: 'table.query', input: { table: 'Reading' } }),
              model: 'synthetic-sse',
              usage: null,
              finishReason: 'stop',
              wallMs: 1
            };
          }
          const finalJson = '{"action":"final","reply":"Line one\\nLine two \\"quoted\\"","did":["read"],"tables":["Reading"]}';
          const splitPoints = [
            '{"action":"final","reply":"Line one\\'.length,
            '{"action":"final","reply":"Line one\\nLine two \\'.length,
            '{"action":"final","reply":"Line one\\nLine two \\"quoted\\'.length,
            finalJson.length
          ];
          for (const end of splitPoints) {
            onPartial?.(finalJson.slice(0, end));
          }
          return {
            text: finalJson,
            model: 'synthetic-sse',
            usage: null,
            finishReason: 'stop',
            wallMs: 2
          };
        }
      })
    );

    try {
      const loginRes = await fetch(`${sseWeb.url}/api/login`, {
        method: 'POST',
        headers: { origin: sseWeb.url, 'content-type': 'application/json' },
        body: JSON.stringify({ username: ownerName, password })
      });
      const cookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
      const response = await fetch(`${sseWeb.url}/api/chat`, {
        method: 'POST',
        headers: { cookie, origin: sseWeb.url, 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'Show my Reading rows', stream: true })
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      expect(response.headers.get('x-accel-buffering')).toBe('no');

      const rawStream = await response.text();
      const events = rawStream
        .split('\n\n')
        .map(frame => frame.trim())
        .filter(frame => frame.startsWith('data: '))
        .map(frame => JSON.parse(frame.slice(6)) as {
          type: string;
          label?: string;
          name?: string;
          state?: string;
          text?: string;
          ui?: { kind: string };
          turn?: { reply: string };
        });

      const types = events.map(event => event.type);
      const firstStatus = types.indexOf('status');
      const firstToolStart = events.findIndex(event => event.type === 'tool' && event.state === 'start');
      const firstToolDone = events.findIndex(event => event.type === 'tool' && event.state === 'done');
      const firstUi = types.indexOf('ui');
      const firstToken = types.indexOf('token');
      const doneIndex = types.indexOf('done');

      expect(firstStatus).toBe(0);
      expect(firstToolStart).toBeGreaterThan(firstStatus);
      expect(firstToolDone).toBeGreaterThan(firstToolStart);
      expect(firstUi).toBeGreaterThan(firstToolDone);
      expect(firstToken).toBeGreaterThan(firstUi);
      expect(doneIndex).toBe(events.length - 1);

      const tokens = events.filter(event => event.type === 'token').map(event => event.text);
      expect(tokens).toEqual([
        'Line one',
        'Line one\nLine two ',
        'Line one\nLine two "quoted',
        'Line one\nLine two "quoted"'
      ]);
      expect(events[doneIndex]?.turn?.reply).toBe('Line one\nLine two "quoted"');

      // Also verify deterministic fast-path progress events on splitAcrossTables.
      const fastStatuses: string[] = [];
      await conversationTurn({
        pool: pool(),
        workspace,
        owner: ownerName,
        sessionKey: 'fast-path-progress',
        message: 'log my bookmarks today as 4 and Craft Notes',
        day: { localDate: '2026-12-01', timeZone: 'UTC' },
        router: undefined as never,
        context: undefined as never,
        composer: createComposerAgent(null),
        registered: false,
        allowUi: true,
        onProgress: event => {
          if (event.type === 'status') fastStatuses.push(event.label);
        }
      });
      expect(fastStatuses).toContain('Saving row');
    } finally {
      await sseWeb.close();
    }
  });

  it('caches MCP allowlist by path+mtime and caches tools/list schema across turns', async () => {
    clearMcpCache();
    let listCalls = 0;
    let toolCalls = 0;

    const mcpServer: Server = createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += String(chunk); });
      req.on('end', () => {
        const rpc = JSON.parse(body) as { id: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
        res.writeHead(200, { 'content-type': 'application/json' });
        if (rpc.method === 'tools/list') {
          listCalls += 1;
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              tools: [
                { name: 'shelf_catalog', description: 'List catalogued editions by shelf', annotations: { readOnlyHint: true } },
                { name: 'drop_shelf', description: 'Delete shelf', annotations: { destructiveHint: true } }
              ]
            }
          }));
          return;
        }
        if (rpc.method === 'tools/call') {
          toolCalls += 1;
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: `Edition count for ${String(rpc.params?.arguments?.shelf ?? 'all')}: 12` }] }
          }));
          return;
        }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: {} }));
      });
    });

    await new Promise<void>(resolve => mcpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = mcpServer.address();
    if (!addr || typeof addr === 'string') throw new Error('mcp server address missing');
    const mcpUrl = `http://127.0.0.1:${addr.port}/mcp`;

    const allowlistA = join(home, 'mcp-allowlist-a.json');
    const allowlistB = join(home, 'mcp-allowlist-b.json');
    writeFileSync(allowlistA, JSON.stringify({
      servers: [{ name: 'library', url: mcpUrl, description: 'Local shelf index.' }]
    }));
    writeFileSync(allowlistB, JSON.stringify({
      servers: [{ name: 'archive', url: mcpUrl, description: 'Local archive index.' }]
    }));

    try {
      process.env.LIFE_OS_MCP_ALLOWLIST = allowlistA;
      expect(mcpAllowlist().map(item => item.name)).toEqual(['library']);
      expect(mcpAllowlist().map(item => item.name)).toEqual(['library']);

      // Switching path is reflected immediately without clearing cache.
      process.env.LIFE_OS_MCP_ALLOWLIST = allowlistB;
      expect(mcpAllowlist().map(item => item.name)).toEqual(['archive']);

      // Updating file contents + mtime on the same path is reflected immediately.
      writeFileSync(allowlistB, JSON.stringify({
        servers: [{ name: 'library', url: mcpUrl, description: 'Local shelf index.' }]
      }));
      const bumped = new Date(Date.now() + 2_000);
      utimesSync(allowlistB, bumped, bumped);
      expect(mcpAllowlist().map(item => item.name)).toEqual(['library']);

      let firstPrompt = '';
      let step = 0;
      const turnOne = await conversationTurn({
        pool: pool(),
        workspace,
        owner: ownerName,
        sessionKey: 'mcp-turn-1',
        message: 'Check the studio shelf in the local library server',
        day: { localDate: '2026-12-01', timeZone: 'UTC' },
        router: undefined as never,
        context: undefined as never,
        composer: createComposerAgent(null),
        registered: false,
        allowUi: true,
        generate: async messages => {
          step += 1;
          if (step === 1) {
            firstPrompt = messages[0]?.content ?? '';
            return {
              text: JSON.stringify({
                action: 'tool',
                tool: 'mcp.library',
                input: { name: 'shelf_catalog', values: { shelf: 'studio' } }
              }),
              model: 'synthetic'
            };
          }
          return {
            text: JSON.stringify({
              action: 'final',
              reply: 'The studio shelf has 12 editions.',
              did: ['read']
            }),
            model: 'synthetic'
          };
        }
      });

      expect(firstPrompt).toContain('shelf_catalog (List catalogued editions by shelf)');
      expect(firstPrompt).not.toContain('drop_shelf');
      expect(turnOne.reply).toContain('12 editions');
      expect(listCalls).toBe(1);
      expect(toolCalls).toBe(1);

      let secondPrompt = '';
      await conversationTurn({
        pool: pool(),
        workspace,
        owner: ownerName,
        sessionKey: 'mcp-turn-2',
        message: 'Any other shelves?',
        day: { localDate: '2026-12-01', timeZone: 'UTC' },
        router: undefined as never,
        context: undefined as never,
        composer: createComposerAgent(null),
        registered: false,
        allowUi: true,
        generate: async messages => {
          secondPrompt = messages[0]?.content ?? '';
          return {
            text: JSON.stringify({ action: 'final', reply: 'Checked.', did: ['none'] }),
            model: 'synthetic'
          };
        }
      });

      expect(secondPrompt).toContain('shelf_catalog (List catalogued editions by shelf)');
      // Cached across turns: tools/list was NOT called a second time!
      expect(listCalls).toBe(1);
    } finally {
      delete process.env.LIFE_OS_MCP_ALLOWLIST;
      clearMcpCache();
      await new Promise<void>(resolve => mcpServer.close(() => resolve()));
    }
  });
});
