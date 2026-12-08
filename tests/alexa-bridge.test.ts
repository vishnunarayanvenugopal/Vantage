import { describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import {
  announceAlexaLimitIfEnabled,
  bindAlexaPersonVoiceId,
  buildAlexaSpeechResponse,
  clearAlexaSessionTurnBuffer,
  consumeAlexaPairCode,
  createAlexaPairCode,
  extractSpokenDigits,
  findAllLinkedAlexaAccounts,
  findLinkedAlexaAccount,
  isAlexaSignOffUtterance,
  listAlexaOutboundDevices,
  matchAccountBySpokenName,
  matchAlexaHouseholdDirective,
  normalizeSpokenPhonetics,
  prefixAlexaSpeakerConfirmation,
  prepareAlexaConversationalTurn,
  readAlexaStatus,
  resolveLinkedAlexaAccount,
  saveAlexaOutboundSettings,
  sendAlexaOutboundSpeech,
  setActiveAlexaWorkspace,
  trackAlexaSessionSpeaker,
  unlinkAlexaDevices,
  validAlexaBridgeUrl,
  validAlexaCertUrl,
  validateAlexaEnvelopeTimestampAndSkill
} from '../apps/health-web/src/alexa-bridge.js';
import { fillFromRules, registerFillSource, unregisterFillSource, unresolvedFillWarning } from '../apps/health-web/src/field-fill.js';

function createMockProfilePool() {
  const store = new Map<string, Record<string, unknown>>();
  const pool = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('SELECT value FROM personal_profile WHERE workspace')) {
        const ws = String(params[0] ?? '');
        const val = store.get(ws);
        return { rows: val ? [{ value: val }] : [] };
      }
      if (sql.includes('INSERT INTO personal_profile')) {
        const ws = String(params[0] ?? '');
        const val = JSON.parse(String(params[1] ?? '{}')) as Record<string, unknown>;
        store.set(ws, val);
        return { rows: [] };
      }
      if (sql.includes('UPDATE personal_profile SET value')) {
        const ws = String(params[0] ?? '');
        const val = JSON.parse(String(params[1] ?? '{}')) as Record<string, unknown>;
        store.set(ws, val);
        return { rows: [] };
      }
      if (sql.includes("WHERE value->'alexa'->'devices' @>")) {
        const needle = (JSON.parse(String(params[0] ?? '[]')) as Array<{ userIdHash: string }>)[0]?.userIdHash;
        const rows: Array<{ workspace: string; value: Record<string, unknown> }> = [];
        for (const [ws, val] of store) {
          const alexa = (val.alexa ?? {}) as { devices?: Array<{ userIdHash: string }> };
          if (alexa.devices?.some(d => d.userIdHash === needle)) {
            rows.push({ workspace: ws, value: val });
          }
        }
        return { rows };
      }
      return { rows: [] };
    }
  };
  return pool as unknown as Pool;
}

describe('Alexa voice bridge & 6-digit pairing (0 LLM tokens)', () => {
  it('enforces strict Amazon S3 certificate URL validation', () => {
    expect(validAlexaCertUrl('https://s3.amazonaws.com/echo.api/echo-api-cert-14.pem')).not.toBeNull();
    expect(validAlexaCertUrl('https://s3.amazonaws.com:443/echo.api/echo-api-cert.pem')).not.toBeNull();
    expect(validAlexaCertUrl('http://s3.amazonaws.com/echo.api/echo-api-cert.pem')).toBeNull();
    expect(validAlexaCertUrl('https://s3.amazonaws.com:8443/echo.api/echo-api-cert.pem')).toBeNull();
    expect(validAlexaCertUrl('https://evil.example.com/echo.api/echo-api-cert.pem')).toBeNull();
    expect(validAlexaCertUrl('https://s3.amazonaws.com/echo.api/../other/cert.pem')).toBeNull();
  });

  it('parses both spoken number words and digits into a 6-digit pairing code', () => {
    expect(extractSpokenDigits('link four eight two nine one zero')).toBe('482910');
    expect(extractSpokenDigits('pair code 7 3 1 9 0 5')).toBe('731905');
    expect(extractSpokenDigits('link 12345')).toBeNull();
  });

  it('pairs, resolves, and unlinks an Echo device cleanly without clobbering profile fields', async () => {
    const pool = createMockProfilePool();
    await pool.query('INSERT INTO personal_profile (workspace, value, updated_at) VALUES ($1, $2::jsonb, now())', [
      'personal-abcdef0123456789',
      JSON.stringify({ heightCm: 175 })
    ]);

    const pair = createAlexaPairCode('personal-abcdef0123456789', 'alexk', 1_000_000);
    expect(pair.code).toMatch(/^\d{6}$/);

    const linked = await consumeAlexaPairCode(pool, pair.spacedCode, 'amzn1.ask.account.TESTUSER1', 1_005_000);
    expect(linked).toEqual({ workspace: 'personal-abcdef0123456789', username: 'alexk' });

    const found = await findLinkedAlexaAccount(pool, 'amzn1.ask.account.TESTUSER1');
    expect(found).toEqual({ workspace: 'personal-abcdef0123456789', username: 'alexk' });

    const status = await readAlexaStatus(pool, 'personal-abcdef0123456789', 'alexk');
    expect(status.connected).toBe(true);
    expect(status.deviceCount).toBe(1);

    await unlinkAlexaDevices(pool, 'personal-abcdef0123456789', 'alexk');
    const afterUnlink = await findLinkedAlexaAccount(pool, 'amzn1.ask.account.TESTUSER1');
    expect(afterUnlink).toBeNull();
  });

  it('validates 150s replay window and strips markdown from spoken output', () => {
    const now = Date.parse('2026-12-02T10:00:00Z');
    expect(validateAlexaEnvelopeTimestampAndSkill({ request: { timestamp: '2026-12-02T09:59:30Z' } }, now)).toBeNull();
    expect(validateAlexaEnvelopeTimestampAndSkill({ request: { timestamp: '2026-12-02T09:50:00Z' } }, now)).toContain('Stale');

    const speech = buildAlexaSpeechResponse('**Saved** `2` items to [Tracker](/x).', false, 'Anything else?');
    expect(speech.response.outputSpeech.text).toBe('Saved 2 items to Tracker.');
    expect(speech.response.shouldEndSession).toBe(false);
  });

  it('validates SSRF-safe bridge URLs, masks stored API keys, lists physical Echo speakers, and speaks generic Reading limit notices', async () => {
    expect(validAlexaBridgeUrl('https://alexa-gcp.example.run.app/', false)?.toString()).toBe('https://alexa-gcp.example.run.app/');
    expect(validAlexaBridgeUrl('http://alexa-gcp.example.run.app', true)).toBeNull();
    expect(validAlexaBridgeUrl('https://169.254.169.254/latest', true)).toBeNull();
    expect(validAlexaBridgeUrl('https://192.168.1.50', true)).toBeNull();

    const pool = createMockProfilePool();
    const saved = await saveAlexaOutboundSettings(pool, 'personal-reading-ws', 'reader', {
      bridgeUrl: 'https://alexa-gcp.example.run.app/',
      apiKey: 'secret-bridge-key-123',
      device: 'Study Echo',
      announceLimits: true,
      announceChime: true
    });
    expect(saved).toEqual({
      configured: true,
      bridgeUrl: 'https://alexa-gcp.example.run.app',
      hasApiKey: true,
      device: 'Study Echo',
      announceLimits: true,
      announceChime: true
    });

    // Updating device without resending apiKey preserves existing secret without exposing it
    await saveAlexaOutboundSettings(pool, 'personal-reading-ws', 'reader', {
      bridgeUrl: 'https://alexa-gcp.example.run.app',
      device: 'Shelf Echo'
    });
    const status = await readAlexaStatus(pool, 'personal-reading-ws', 'reader');
    expect(status.outbound.hasApiKey).toBe(true);
    expect(status.outbound.device).toBe('Shelf Echo');
    expect(JSON.stringify(status)).not.toContain('secret-bridge-key-123');

    const calls: Array<{ url: string; init?: RequestInit | undefined }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith('/api/devices')) {
        return new Response(
          JSON.stringify({
            ready: true,
            devices: [
              { name: 'Shelf Echo', serialNumber: 'SN1', deviceFamily: 'ECHO', online: true },
              { name: 'This Device', serialNumber: 'SN2', deviceFamily: 'VOX', online: true }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true, device: 'Shelf Echo', text: 'ok' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    };

    const devList = await listAlexaOutboundDevices(pool, 'personal-reading-ws', 'reader', fakeFetch);
    expect(devList.devices).toEqual([
      { name: 'Shelf Echo', serialNumber: 'SN1', deviceFamily: 'ECHO', online: true }
    ]);

    const spoke = await sendAlexaOutboundSpeech(
      pool,
      'personal-reading-ws',
      'reader',
      { text: 'Read 25 pages from shelf A.' },
      fakeFetch
    );
    expect(spoke.device).toBe('Shelf Echo');

    const announced = await announceAlexaLimitIfEnabled(
      pool,
      'personal-reading-ws',
      'reader',
      { table: 'Reading', label: 'Pages', total: 42, limit: 30, relation: 'over' },
      fakeFetch
    );
    expect(announced).toBe(true);
    const lastBody = JSON.parse(String(calls.at(-1)?.init?.body ?? '{}')) as {
      text: string;
      device: string;
      announce: boolean;
    };
    expect(lastBody).toEqual({
      text: 'Vantage notice for Reading. Pages is 42, over your limit of 30.',
      device: 'Shelf Echo',
      announce: true
    });
  });

  it('supports two household members sharing one Echo speaker via voice switch or Amazon Voice ID', async () => {
    const pool = createMockProfilePool();
    const sharedEchoUser = 'amzn1.ask.account.SHARED_HOME_ECHO';
    const c1 = createAlexaPairCode('ws-alex', 'alex@example.com');
    const c2 = createAlexaPairCode('ws-priya', 'priya@example.com');

    await consumeAlexaPairCode(pool, c1.code, sharedEchoUser, Date.now(), 'amzn1.ask.person.ALEX');
    await consumeAlexaPairCode(pool, c2.code, sharedEchoUser, Date.now() + 1000, 'amzn1.ask.person.PRIYA');

    const all = await findAllLinkedAlexaAccounts(pool, sharedEchoUser);
    expect(all.map(a => a.workspace).sort()).toEqual(['ws-alex', 'ws-priya']);

    // Voice ID automatically selects Alex even when Priya paired most recently
    const byVoice = await findLinkedAlexaAccount(pool, sharedEchoUser, 'amzn1.ask.person.ALEX');
    expect(byVoice?.workspace).toBe('ws-alex');

    // Spoken switch directive switches active household profile
    const switchDir = matchAlexaHouseholdDirective('switch to alex', all);
    expect(switchDir).toEqual({ kind: 'switch', account: expect.objectContaining({ workspace: 'ws-alex' }) });
    setActiveAlexaWorkspace(sharedEchoUser, 'ws-alex');
    expect((await findLinkedAlexaAccount(pool, sharedEchoUser))?.workspace).toBe('ws-alex');

    // One-shot scoped query ("for priya ...") targets Priya without changing Alex's active profile
    const scopedDir = matchAlexaHouseholdDirective('for priya what pages did I read today', all);
    expect(scopedDir).toEqual({
      kind: 'scoped',
      account: expect.objectContaining({ workspace: 'ws-priya' }),
      rest: 'what pages did I read today'
    });
    expect(matchAlexaHouseholdDirective('who is active', all)).toEqual({ kind: 'whoami' });
  });

  it('requires both accounts connected before switching, binds Voice ID on confirmation, and confirms speaker name on first turn', async () => {
    const pool = createMockProfilePool();
    const echoUser = 'amzn1.ask.account.HOME_DUO_ECHO';

    const c1 = createAlexaPairCode('ws-one', 'alexk@example.com');
    await consumeAlexaPairCode(pool, c1.code, echoUser, Date.now());

    // Only 1 account connected -> switching to second account is gated until both pair
    const singleList = await findAllLinkedAlexaAccounts(pool, echoUser);
    expect(singleList).toHaveLength(1);
    expect(matchAlexaHouseholdDirective('switch to jordan', singleList)).toEqual({
      kind: 'single-account-only',
      active: { workspace: 'ws-one', username: 'alexk@example.com' },
      asked: 'jordan',
      matchesActive: false
    });
    expect(matchAlexaHouseholdDirective('this is alex', singleList)).toEqual({
      kind: 'single-account-only',
      active: { workspace: 'ws-one', username: 'alexk@example.com' },
      asked: 'alex',
      matchesActive: true
    });

    // Second household member pairs their 6-digit code (initially without Voice ID)
    const c2 = createAlexaPairCode('ws-two', 'jordan@example.com');
    await consumeAlexaPairCode(pool, c2.code, echoUser, Date.now() + 2000);

    const bothList = await findAllLinkedAlexaAccounts(pool, echoUser);
    expect(bothList).toHaveLength(2);

    // Now switching is allowed, and speaking with Voice ID binds their voice for future turns
    expect(matchAlexaHouseholdDirective('this is jordan', bothList)).toEqual({
      kind: 'switch',
      account: expect.objectContaining({ workspace: 'ws-two', username: 'jordan@example.com' })
    });
    await bindAlexaPersonVoiceId(pool, 'ws-two', echoUser, 'amzn1.ask.person.JORDAN_VOICE');
    await bindAlexaPersonVoiceId(pool, 'ws-one', echoUser, 'amzn1.ask.person.ALEX_VOICE');

    const alexResolved = await resolveLinkedAlexaAccount(pool, echoUser, 'amzn1.ask.person.ALEX_VOICE');
    expect(alexResolved).toEqual({
      account: { workspace: 'ws-one', username: 'alexk@example.com' },
      matchedBy: 'voice',
      householdCount: 2
    });

    const jordanResolved = await resolveLinkedAlexaAccount(pool, echoUser, 'amzn1.ask.person.JORDAN_VOICE');
    expect(jordanResolved).toEqual({
      account: { workspace: 'ws-two', username: 'jordan@example.com' },
      matchedBy: 'voice',
      householdCount: 2
    });

    // First message of a session confirms the recognized speaker's name; turn 2 of same speaker skips repetition; mid-session voice change re-confirms
    const t1 = trackAlexaSessionSpeaker('amzn1.echo-api.session.S1', 'ws-one', true, 10_000);
    expect(t1).toEqual({ shouldConfirmName: true, speakerChanged: false });
    expect(prefixAlexaSpeakerConfirmation('Logged 20 pages in Reading.', 'alexk@example.com')).toBe(
      'Hi alexk — Logged 20 pages in Reading.'
    );

    const t2 = trackAlexaSessionSpeaker('amzn1.echo-api.session.S1', 'ws-one', false, 12_000);
    expect(t2).toEqual({ shouldConfirmName: false, speakerChanged: false });

    const t3 = trackAlexaSessionSpeaker('amzn1.echo-api.session.S1', 'ws-two', false, 15_000);
    expect(t3).toEqual({ shouldConfirmName: true, speakerChanged: true });
    expect(prefixAlexaSpeakerConfirmation('Your Shelf A count is 8.', 'jordan@example.com')).toBe(
      'Hi jordan — Your Shelf A count is 8.'
    );
    expect(prefixAlexaSpeakerConfirmation('Logged 20 pages in Reading.', 'priya@example.com', 'for')).toBe(
      'For priya: Logged 20 pages in Reading.'
    );
  });

  it('routes natural compound switches, leading/prefix/suffix scoped commands, and phonetic ASR transcriptions generically', () => {
    const duo = [
      { workspace: 'ws-alex', username: 'alex@example.com' },
      { workspace: 'ws-priya', username: 'priya@example.com' }
    ];

    // Compound switch + command in one breath
    expect(matchAlexaHouseholdDirective('as alex log 20 pages', duo)).toEqual({
      kind: 'switch-and-run',
      account: { workspace: 'ws-alex', username: 'alex@example.com' },
      rest: 'log 20 pages'
    });
    expect(matchAlexaHouseholdDirective('this is alex log 20 pages', duo)).toEqual({
      kind: 'switch-and-run',
      account: { workspace: 'ws-alex', username: 'alex@example.com' },
      rest: 'log 20 pages'
    });
    expect(matchAlexaHouseholdDirective('this is alex here log 20 pages', duo)).toEqual({
      kind: 'switch-and-run',
      account: { workspace: 'ws-alex', username: 'alex@example.com' },
      rest: 'log 20 pages'
    });
    expect(matchAlexaHouseholdDirective('i am priya log 15 pages', duo)).toEqual({
      kind: 'switch-and-run',
      account: { workspace: 'ws-priya', username: 'priya@example.com' },
      rest: 'log 15 pages'
    });
    expect(matchAlexaHouseholdDirective('priya here log 15 pages', duo)).toEqual({
      kind: 'switch-and-run',
      account: { workspace: 'ws-priya', username: 'priya@example.com' },
      rest: 'log 15 pages'
    });
    expect(matchAlexaHouseholdDirective('switch to alex and log 20 pages', duo)).toEqual({
      kind: 'switch-and-run',
      account: { workspace: 'ws-alex', username: 'alex@example.com' },
      rest: 'log 20 pages'
    });

    // Standalone switches ("<Name> here", "<Name>'s profile", "<Name>'s account")
    expect(matchAlexaHouseholdDirective('alex here', duo)).toEqual({
      kind: 'switch',
      account: { workspace: 'ws-alex', username: 'alex@example.com' }
    });
    expect(matchAlexaHouseholdDirective("priya's profile", duo)).toEqual({
      kind: 'switch',
      account: { workspace: 'ws-priya', username: 'priya@example.com' }
    });
    expect(matchAlexaHouseholdDirective("alex's account", duo)).toEqual({
      kind: 'switch',
      account: { workspace: 'ws-alex', username: 'alex@example.com' }
    });

    // Leading name, possessive leading name, prefix, and trailing suffix scoped commands
    expect(matchAlexaHouseholdDirective('alex pages 20', duo)).toEqual({
      kind: 'scoped',
      account: { workspace: 'ws-alex', username: 'alex@example.com' },
      rest: 'pages 20'
    });
    expect(matchAlexaHouseholdDirective("priya's pages today", duo)).toEqual({
      kind: 'scoped',
      account: { workspace: 'ws-priya', username: 'priya@example.com' },
      rest: 'pages today'
    });
    expect(matchAlexaHouseholdDirective('log 20 pages for priya', duo)).toEqual({
      kind: 'scoped',
      account: { workspace: 'ws-priya', username: 'priya@example.com' },
      rest: 'log 20 pages'
    });
    // Carrier-word stripped by Alexa ("switch" stripped -> "to priya profile" or "profile to priya")
    expect(matchAlexaHouseholdDirective('to priya profile', duo)).toEqual({
      kind: 'switch',
      account: { workspace: 'ws-priya', username: 'priya@example.com' }
    });
    expect(matchAlexaHouseholdDirective('profile to priya', duo)).toEqual({
      kind: 'switch',
      account: { workspace: 'ws-priya', username: 'priya@example.com' }
    });
    expect(matchAlexaHouseholdDirective('log switch to priya profile', duo)).toEqual({
      kind: 'switch',
      account: { workspace: 'ws-priya', username: 'priya@example.com' }
    });
    expect(matchAlexaHouseholdDirective("on priya's profile log 20 pages", duo)).toEqual({
      kind: 'scoped',
      account: { workspace: 'ws-priya', username: 'priya@example.com' },
      rest: 'log 20 pages'
    });
    expect(matchAlexaHouseholdDirective("in alex's account show my reading", duo)).toEqual({
      kind: 'scoped',
      account: { workspace: 'ws-alex', username: 'alex@example.com' },
      rest: 'show my reading'
    });
    expect(matchAlexaHouseholdDirective("log 20 pages on priya's profile", duo)).toEqual({
      kind: 'scoped',
      account: { workspace: 'ws-priya', username: 'priya@example.com' },
      rest: 'log 20 pages'
    });
    expect(matchAlexaHouseholdDirective('what pages did I read for priya today', duo)).toEqual({
      kind: 'scoped',
      account: { workspace: 'ws-priya', username: 'priya@example.com' },
      rest: 'what pages did I read today'
    });

    // Normal un-scoped commands pass through untouched
    expect(matchAlexaHouseholdDirective('log 20 pages on shelf A', duo)).toBeNull();
    expect(matchAlexaHouseholdDirective('i am reading 20 pages today', duo)).toBeNull();

    // Phonetic + bounded edit-distance ASR variations ("priyaa", "kiran sri", "kiranshree", "sooresh")
    expect(normalizeSpokenPhonetics('Kiran Sri')).toBe('kiransri');
    expect(normalizeSpokenPhonetics('Kiranshree')).toBe('kiransri');
    expect(normalizeSpokenPhonetics('Aaroo')).toBe('aaru');

    expect(matchAlexaHouseholdDirective('log 20 pages for priyaa', duo)).toEqual({
      kind: 'scoped',
      account: { workspace: 'ws-priya', username: 'priya@example.com' },
      rest: 'log 20 pages'
    });

    const phoneticHousehold = [
      { workspace: 'ws-one', username: 'sureshk' },
      { workspace: 'ws-two', username: 'kiransree@example.com' }
    ];
    expect(matchAccountBySpokenName('kiran sri', phoneticHousehold)).toEqual({
      workspace: 'ws-two',
      username: 'kiransree@example.com'
    });
    expect(matchAccountBySpokenName('kiranshree', phoneticHousehold)).toEqual({
      workspace: 'ws-two',
      username: 'kiransree@example.com'
    });
    expect(matchAccountBySpokenName('kiransry', phoneticHousehold)).toEqual({
      workspace: 'ws-two',
      username: 'kiransree@example.com'
    });
    expect(matchAccountBySpokenName('sooresh', phoneticHousehold)).toEqual({
      workspace: 'ws-one',
      username: 'sureshk'
    });
    expect(matchAlexaHouseholdDirective('this is kiran sri log 20 pages', phoneticHousehold)).toEqual({
      kind: 'switch-and-run',
      account: { workspace: 'ws-two', username: 'kiransree@example.com' },
      rest: 'log 20 pages'
    });
    expect(matchAlexaHouseholdDirective('sooresh pages 25', phoneticHousehold)).toEqual({
      kind: 'scoped',
      account: { workspace: 'ws-one', username: 'sureshk' },
      rest: 'pages 25'
    });
    expect(matchAlexaHouseholdDirective('log 30 pages for kiran sri', phoneticHousehold)).toEqual({
      kind: 'scoped',
      account: { workspace: 'ws-two', username: 'kiransree@example.com' },
      rest: 'log 30 pages'
    });
    expect(matchAlexaHouseholdDirective('Kiraneshri', phoneticHousehold)).toEqual({
      kind: 'switch',
      account: { workspace: 'ws-two', username: 'kiransree@example.com' }
    });
    expect(matchAlexaHouseholdDirective("Kiranesree's profile", phoneticHousehold)).toEqual({
      kind: 'switch',
      account: { workspace: 'ws-two', username: 'kiransree@example.com' }
    });
  });

  it('holds mid-speech cutoffs, stitches next phrase, normalizes pause continuations, and adds 2.5s SSML reprompt breathing room', () => {
    const session = 'alexa-session-pause-test';
    clearAlexaSessionTurnBuffer(session);

    // Complete short commands ("log 2 chapters", "log 1 notebook", "log half chapter", "log 2 chapters and 1 notebook") must NEVER be held!
    expect(prepareAlexaConversationalTurn(session, 'log 2 chapters', 500)).toEqual({
      kind: 'ready',
      message: 'log 2 chapters',
      stitched: false
    });
    expect(prepareAlexaConversationalTurn(session, 'log half chapter', 600)).toEqual({
      kind: 'ready',
      message: 'log half chapter',
      stitched: false
    });
    expect(prepareAlexaConversationalTurn(session, 'log 2 chapters and 1 notebook', 700)).toEqual({
      kind: 'ready',
      message: 'log 2 chapters and 1 notebook',
      stitched: false
    });
    // Real unit without noun ("log 150 grams") IS held
    expect(prepareAlexaConversationalTurn(session, 'log 150 grams', 800).kind).toBe('hold');
    clearAlexaSessionTurnBuffer(session);

    // 1. User pauses mid-list ("log 2 chapters and" -> Echo cuts off -> Vantage holds & listens -> stitches!)
    const held1 = prepareAlexaConversationalTurn(session, 'log 2 chapters and', 1_000);
    expect(held1).toEqual({
      kind: 'hold',
      prompt: 'Go ahead, I am listening.',
      held: 'log 2 chapters and'
    });

    const stitched1 = prepareAlexaConversationalTurn(session, '15 pages on shelf A', 5_000);
    expect(stitched1).toEqual({
      kind: 'ready',
      message: 'log 2 chapters and 15 pages on shelf A',
      stitched: true
    });

    // 2. Follow-up continuation starting with "and ..." / "also ..." within 2 minutes normalizes to a log turn
    const cont = prepareAlexaConversationalTurn(session, 'and 10 pages on shelf B', 20_000);
    expect(cont).toEqual({
      kind: 'ready',
      message: 'log 10 pages on shelf B',
      stitched: true
    });

    // 3. Bare quantity + unit cut-off ("log 150 grams" with no noun yet) holds cleanly until item name arrives
    const heldQty = prepareAlexaConversationalTurn(session, 'log 150 grams', 30_000);
    expect(heldQty.kind).toBe('hold');
    const stitchedQty = prepareAlexaConversationalTurn(session, 'notebook paper', 33_000);
    expect(stitchedQty).toEqual({
      kind: 'ready',
      message: 'log 150 grams notebook paper',
      stitched: true
    });

    // 4. Reprompt includes 2500ms SSML pause buffer
    const resp = buildAlexaSpeechResponse('Saved.', false, 'Anything else?');
    expect(resp.response.reprompt?.outputSpeech).toEqual({
      type: 'SSML',
      ssml: '<speak><break time="2500ms"/>Anything else?</speak>'
    });
  });

  it('recognizes natural human sign-offs ("bye", "ok that\'s it", "that\'s all", "done") without breaking pending "no" rejections', () => {
    for (const phrase of [
      'bye',
      'goodbye',
      "ok that's it",
      'okay thats it',
      "that's all",
      'ok thats all, thanks',
      "i'm done",
      'all done',
      'nothing else',
      'no thanks',
      'thank you, bye',
      'all good'
    ]) {
      expect(isAlexaSignOffUtterance(phrase, false)).toBe(true);
      expect(isAlexaSignOffUtterance(phrase, true)).toBe(true);
    }

    // Bare "no" / "nope" ends conversation when nothing is pending, but rejects proposal when pending!
    expect(isAlexaSignOffUtterance('no', false)).toBe(true);
    expect(isAlexaSignOffUtterance('nope', false)).toBe(true);
    expect(isAlexaSignOffUtterance('no', true)).toBe(false);
    expect(isAlexaSignOffUtterance('nope', true)).toBe(false);
    expect(isAlexaSignOffUtterance('log 20 pages', false)).toBe(false);
  });

  it('emits an explicit workspace warning when online fill source cannot fetch figures while still preserving the entry', async () => {
    registerFillSource({
      name: 'test-catalog-lookup',
      outputs: ['pages_total', 'chapters'],
      usualKeys: ['title'],
      async lookup() {
        return { ask: 'No figure was found for this row.' };
      }
    });
    try {
      const outcome = await fillFromRules(
        [{ fields: ['pages_total', 'chapters'], source: 'test-catalog-lookup', keyField: 'title' }],
        { on_date: '2026-12-03', title: 'Unlisted Monograph', shelf: 'desk' },
        { pool: {} as Pool, workspace: 'ws', owner: 'reader' }
      );
      expect('values' in outcome).toBe(true);
      if ('values' in outcome) {
        expect(outcome.values.title).toBe('Unlisted Monograph');
        expect(outcome.unresolved).toEqual([
          { field: 'pages_total', source: 'test-catalog-lookup' },
          { field: 'chapters', source: 'test-catalog-lookup' }
        ]);
        const warning = unresolvedFillWarning(outcome.unresolved, [
          { name: 'pages_total', label: 'Total pages' },
          { name: 'chapters', label: 'Chapters' }
        ]);
        expect(warning).toContain('Entry added, but Total pages, Chapters could not be fetched from the online source');
        expect(warning).toContain('open your Vantage workspace to review and resolve them');
      }
    } finally {
      unregisterFillSource('test-catalog-lookup');
    }
  });
});
