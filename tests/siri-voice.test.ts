import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  clearPending,
  loadPendingRows,
  stagePending,
  type Pending
} from '../apps/health-web/src/conversation-pending.js';
import {
  buildSiriVoiceUnauthorizedPayload,
  classifyVoiceUtterance,
  executeSiriVoiceTurn,
  formatVoiceConversationReply,
  handleSiriVoiceHttpRequest,
  resolveSiriStudioVoice,
  type SiriVoiceTurnPayload
} from '../apps/health-web/src/siri-voice.js';

const READING_TRACKER_ID = '11111111-1111-4111-8111-111111111111';
const VALID_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const WORKSPACE = 'personal-00000000000000e5';

type StoredReadingRow = {
  on_date: string;
  pages: number;
  shelf: string;
};

function createInMemoryReadingStore() {
  const pendingByKey = new Map<string, { kind: string; payload: Pending; threadId: string | null }>();
  const savedRows: StoredReadingRow[] = [];

  const pool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('SELECT kind, payload, table_key, thread_id FROM conversation_pending')) {
        const rows = [...pendingByKey.entries()].map(([tableKey, entry]) => ({
          kind: entry.kind,
          payload: entry.payload,
          table_key: tableKey,
          thread_id: entry.threadId
        }));
        return { rows };
      }
      if (sql.includes('SELECT kind, payload FROM conversation_pending')) {
        const key = String(params[1] ?? 'workspace');
        const entry = pendingByKey.get(key);
        return { rows: entry ? [{ kind: entry.kind, payload: entry.payload }] : [] };
      }
      if (sql.includes('INSERT INTO conversation_pending')) {
        const kind = String(params[2] ?? '');
        const payload = JSON.parse(String(params[3] ?? '{}')) as Pending;
        const tableKey = String(params[4] ?? 'workspace');
        const threadId = params[5] ? String(params[5]) : null;
        pendingByKey.set(tableKey, { kind, payload, threadId });
        return { rows: [] };
      }
      if (sql.includes('DELETE FROM conversation_pending')) {
        if (params.length >= 2) {
          pendingByKey.delete(String(params[1]));
        } else {
          pendingByKey.clear();
        }
        return { rows: [] };
      }
      return { rows: [] };
    }
  } as unknown as Pool;

  return { pool, savedRows };
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) throw new Error('Body too large');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

describe('siri-voice pure helpers (generic Reading shapes)', () => {
  it('resolves shorthand studio voice names and defaults to Aoede', () => {
    expect(resolveSiriStudioVoice()).toBe('en-IN-Chirp3-HD-Aoede');
    expect(resolveSiriStudioVoice('Aoede')).toBe('en-IN-Chirp3-HD-Aoede');
    expect(resolveSiriStudioVoice('kore')).toBe('en-IN-Chirp3-HD-Kore');
    expect(resolveSiriStudioVoice('puck')).toBe('en-IN-Chirp3-HD-Puck');
    expect(resolveSiriStudioVoice('en-US-Chirp3-HD-Aoede')).toBe('en-US-Chirp3-HD-Aoede');
  });

  it('strips markdown formatting and table pipes into crisp spoken sentences', () => {
    const raw =
      '### Reading Summary\n- **42 pages** on `Fiction`\n| Date | Pages |\n| --- | --- |\n| 2026-12-03 | 42 |';
    const spoken = formatVoiceConversationReply(raw);
    expect(spoken).not.toContain('*');
    expect(spoken).not.toContain('#');
    expect(spoken).not.toContain('|');
    expect(spoken).toContain('42 pages');
  });

  it('distinguishes silence, sign-offs, and proposal rejections ("no" / "cancel")', () => {
    expect(classifyVoiceUtterance('   ', false)).toEqual({ kind: 'silence' });
    expect(classifyVoiceUtterance('done', false)).toEqual({ kind: 'signoff', spokenReply: 'Talk soon!' });
    expect(classifyVoiceUtterance("that's all, thanks!", true)).toEqual({
      kind: 'signoff',
      spokenReply: 'Talk soon!'
    });
    // Bare "no" never prematurely ends a conversation
    expect(classifyVoiceUtterance('no', true)).toEqual({ kind: 'turn', message: 'no' });
    expect(classifyVoiceUtterance('no', false)).toEqual({ kind: 'turn', message: 'no' });
    // "cancel" routes to conversationTurn when a pending proposal is active, and ends when idle
    expect(classifyVoiceUtterance('cancel', true)).toEqual({ kind: 'turn', message: 'cancel' });
    expect(classifyVoiceUtterance('cancel', false)).toEqual({ kind: 'signoff', spokenReply: 'Talk soon!' });
  });

  it('embeds Studio Chirp 3 HD MP3 base64 when TTS succeeds and falls back cleanly when unavailable', async () => {
    const fakeMp3 = Buffer.from('ID3-synthetic-mp3-payload', 'utf8');
    const withAudio = await executeSiriVoiceTurn({
      utterance: 'Read my latest shelf note',
      voice: 'Aoede',
      hasPendingProposal: false,
      runTurn: async () => ({
        spoken: 'You read **30 pages** today.',
        reply: 'You read **30 pages** today.',
        saved: false
      }),
      synthesizeSpeech: async text => ({
        audio: Buffer.concat([fakeMp3, Buffer.from(text, 'utf8')]),
        mimeType: 'audio/mpeg',
        voice: 'en-IN-Chirp3-HD-Aoede'
      })
    });
    expect(withAudio.payload.ok).toBe(true);
    expect(withAudio.payload.spokenReply).toBe('You read 30 pages today.');
    expect(withAudio.payload.endConversation).toBe(false);
    expect(withAudio.payload.endSignal).toBe('no');
    expect(withAudio.payload.hasAudio).toBe(true);
    expect(withAudio.payload.audioReady).toBe('yes');
    expect(withAudio.payload.audioBase64).toBeTruthy();

    const fallback = await executeSiriVoiceTurn({
      utterance: 'Read my latest shelf note',
      hasPendingProposal: false,
      runTurn: async () => ({
        spoken: 'You read 30 pages today.',
        reply: 'You read 30 pages today.',
        saved: false
      }),
      synthesizeSpeech: async () => {
        throw new Error('Cloud TTS offline');
      }
    });
    expect(fallback.payload.hasAudio).toBe(false);
    expect(fallback.payload.audioReady).toBe('no');
    expect(fallback.payload.audioBase64).toBeNull();
    expect(fallback.payload.spokenReply).toBe('You read 30 pages today.');
  });
});

describe('/api/v1/siri/voice HTTP multi-turn conversation & signed Shortcut', () => {
  const store = createInMemoryReadingStore();
  let server: Server;
  let baseUrl = '';

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== '/api/v1/siri/voice') {
        res.writeHead(404).end();
        return;
      }
      const queryToken = url.searchParams.get('token') ?? '';
      const bearerToken = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
      const token = bearerToken || queryToken;
      if (token !== VALID_TOKEN) {
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(buildSiriVoiceUnauthorizedPayload()));
        return;
      }

      await handleSiriVoiceHttpRequest({
        req,
        res,
        url,
        readBody: readJsonBody,
        checkRateLimit: () => ({ allowed: true }),
        hasPendingProposal: async () => (await loadPendingRows(store.pool, WORKSPACE)).length > 0,
        synthesizeSpeech: async text => ({
          audio: Buffer.from(`ID3:${text}`, 'utf8'),
          mimeType: 'audio/mpeg',
          voice: 'en-IN-Chirp3-HD-Aoede'
        }),
        runTurn: async (message: string) => {
          const pendingRows = await loadPendingRows(store.pool, WORKSPACE);
          const waiting = pendingRows[0]?.pending;
          const lower = message.trim().toLowerCase();

          if (waiting && lower === 'yes') {
            if (waiting.kind === 'tracker-commit') {
              store.savedRows.push({
                on_date: '2026-12-03',
                pages: Number(waiting.values.pages ?? 0),
                shelf: String(waiting.values.shelf ?? '')
              });
            }
            await clearPending(store.pool, WORKSPACE);
            return {
              spoken: `Saved ${store.savedRows.at(-1)?.pages ?? 0} pages on shelf ${store.savedRows.at(-1)?.shelf ?? ''} to Reading.`,
              reply: 'Saved to Reading.',
              saved: true
            };
          }

          if (waiting && (lower === 'no' || lower === 'cancel')) {
            await clearPending(store.pool, WORKSPACE);
            return {
              spoken: 'Nothing was saved. What would you like instead?',
              reply: 'Nothing was saved. What would you like instead?',
              saved: false
            };
          }

          const match = /(\d+)\s+pages\s+on\s+(\w+)/i.exec(message);
          if (match) {
            const pages = Number(match[1]);
            const shelf = String(match[2]);
            await stagePending(store.pool, WORKSPACE, 'reader', {
              kind: 'tracker-commit',
              trackerId: READING_TRACKER_ID,
              name: 'Reading',
              values: { on_date: '2026-12-03', pages, shelf },
              occurredAt: '2026-12-03T10:00:00Z',
              timeZone: 'Asia/Kolkata',
              idempotencyKey: `idem-${pages}-${shelf}`
            });
            return {
              spoken: `Ready to add ${pages} pages on shelf ${shelf} to Reading. Shall I save this?`,
              reply: `Ready to add **${pages} pages** on shelf \`${shelf}\` to Reading. Shall I save this?`,
              saved: false
            };
          }

          return {
            spoken: `You have ${store.savedRows.length} Reading entries today.`,
            reply: `You have ${store.savedRows.length} Reading entries today.`,
            saved: false
          };
        }
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
  });

  it('returns 401 with helpful spoken instructions and endSignal=yes when token is missing', async () => {
    const res = await fetch(`${baseUrl}/api/v1/siri/voice?q=hello`);
    expect(res.status).toBe(401);
    const body = (await res.json()) as SiriVoiceTurnPayload;
    expect(body.ok).toBe(false);
    expect(body.endConversation).toBe(true);
    expect(body.endSignal).toBe('yes');
    expect(body.spokenReply).toContain('Vantage');
  });

  it('runs multi-turn staging, rejects with "no" without hanging up, and confirms with "yes" on turn 2+', async () => {
    // Turn 1: Propose 42 pages on Fiction -> stages pending proposal, keeps conversation open
    const turn1Res = await fetch(
      `${baseUrl}/api/v1/siri/voice?token=${VALID_TOKEN}&q=${encodeURIComponent('Log 42 pages on Fiction')}`
    );
    expect(turn1Res.status).toBe(200);
    const turn1 = (await turn1Res.json()) as SiriVoiceTurnPayload;
    expect(turn1.ok).toBe(true);
    expect(turn1.endConversation).toBe(false);
    expect(turn1.endSignal).toBe('no');
    expect(turn1.saved).toBe(false);
    expect(turn1.hasAudio).toBe(true);
    expect(turn1.audioReady).toBe('yes');
    expect(Buffer.from(turn1.audioBase64!, 'base64').toString('utf8')).toContain('42 pages');
    expect(store.savedRows).toHaveLength(0);

    // Turn 2: Reject pending proposal with "no" -> clears pending, does NOT end conversation!
    const turn2Res = await fetch(`${baseUrl}/api/v1/siri/voice`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_TOKEN}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({ text: 'no' })
    });
    expect(turn2Res.status).toBe(200);
    const turn2 = (await turn2Res.json()) as SiriVoiceTurnPayload;
    expect(turn2.ok).toBe(true);
    expect(turn2.endConversation).toBe(false);
    expect(turn2.endSignal).toBe('no');
    expect(turn2.saved).toBe(false);
    expect(turn2.spokenReply.toLowerCase()).toContain('nothing was saved');
    expect(store.savedRows).toHaveLength(0);

    // Turn 3: Stage corrected 55 pages on SciFi
    const turn3Res = await fetch(
      `${baseUrl}/api/v1/siri/voice?token=${VALID_TOKEN}&q=${encodeURIComponent('Log 55 pages on SciFi')}`
    );
    expect(turn3Res.status).toBe(200);
    const turn3 = (await turn3Res.json()) as SiriVoiceTurnPayload;
    expect(turn3.endConversation).toBe(false);
    expect(turn3.saved).toBe(false);

    // Turn 4: Confirm with "yes" -> saves row and stays ready for follow-up!
    const turn4Res = await fetch(`${baseUrl}/api/v1/siri/voice?token=${VALID_TOKEN}&q=yes`);
    expect(turn4Res.status).toBe(200);
    const turn4 = (await turn4Res.json()) as SiriVoiceTurnPayload;
    expect(turn4.ok).toBe(true);
    expect(turn4.saved).toBe(true);
    expect(turn4.endConversation).toBe(false);
    expect(turn4.endSignal).toBe('no');
    expect(turn4.spokenReply).toContain('Saved 55 pages on shelf SciFi');
    expect(store.savedRows).toEqual([{ on_date: '2026-12-03', pages: 55, shelf: 'SciFi' }]);
  });

  it('ends conversation cleanly on sign-off phrases ("done", "that\'s all", "bye") and empty silence, and supports format=mp3', async () => {
    for (const phrase of ['done', "that's all", 'bye']) {
      const res = await fetch(
        `${baseUrl}/api/v1/siri/voice?token=${VALID_TOKEN}&q=${encodeURIComponent(phrase)}`
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as SiriVoiceTurnPayload;
      expect(body.ok).toBe(true);
      expect(body.endConversation).toBe(true);
      expect(body.endSignal).toBe('yes');
      expect(body.spokenReply).toBe('Talk soon!');
      expect(body.hasAudio).toBe(true);
    }

    const silenceRes = await fetch(`${baseUrl}/api/v1/siri/voice?token=${VALID_TOKEN}&q=`);
    expect(silenceRes.status).toBe(200);
    const silenceBody = (await silenceRes.json()) as SiriVoiceTurnPayload;
    expect(silenceBody.ok).toBe(true);
    expect(silenceBody.endConversation).toBe(true);
    expect(silenceBody.endSignal).toBe('yes');
    expect(silenceBody.spokenReply).toBe('');
    expect(silenceBody.hasAudio).toBe(false);

    const mp3Res = await fetch(
      `${baseUrl}/api/v1/siri/voice?token=${VALID_TOKEN}&format=mp3&q=${encodeURIComponent('done')}`
    );
    expect(mp3Res.status).toBe(200);
    expect(mp3Res.headers.get('content-type')).toBe('audio/mpeg');
    expect(mp3Res.headers.get('x-vantage-end-conversation')).toBe('yes');
    const mp3Bytes = Buffer.from(await mp3Res.arrayBuffer());
    expect(mp3Bytes.toString('utf8')).toBe('ID3:Talk soon!');
  });

  it('ships an authentic Apple-signed (AEA1) Vantage.shortcut in public/', () => {
    const shortcutPath = join(import.meta.dirname, '..', 'apps', 'health-web', 'public', 'Vantage.shortcut');
    const bytes = readFileSync(shortcutPath);
    expect(bytes.subarray(0, 4).toString('ascii')).toBe('AEA1');
    expect(bytes.length).toBeGreaterThan(10_000);
  });
});
