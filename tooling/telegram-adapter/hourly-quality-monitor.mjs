#!/usr/bin/env node
/**
 * Vantage Hourly Telegram & Conversation Reply Quality Monitor.
 *
 * Audits recent `conversation_exchanges`, `conversation_signals`, `conversation_notes`,
 * and `vantage-telegram.service` health on a configured VM (`VANTAGE_VM`), scores reply quality & grounding,
 * and writes a structured digest to `logs/telegram-quality-monitor-latest.md`.
 *
 * Zero secrets are ever read or printed.
 */

import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..');
const LOGS_DIR = join(REPO_ROOT, 'logs');

const hoursArg = process.argv.find(a => a.startsWith('--hours='));
const HOURS = Math.max(1, Math.min(72, Number(hoursArg ? hoursArg.split('=')[1] : 2) || 2));

const REMOTE_AUDIT_PY = `
import json, subprocess

def psql_json(sql):
    out = subprocess.check_output(
        ['sudo', '-u', 'postgres', 'psql', '-d', 'postgres', '-t', '-A', '-c', f"SELECT coalesce(json_agg(t), '[]'::json) FROM ({sql}) t;"],
        text=True
    ).strip()
    return json.loads(out or '[]')

exchanges = psql_json("""
  SELECT
    id, workspace, owner, started_at, channel, outcome, model, elapsed_ms,
    question, reply, tools, coalesce(error, '') AS error
  FROM conversation_exchanges
  WHERE started_at >= now() - interval '${HOURS} hours'
  ORDER BY started_at DESC
  LIMIT 80
""")

signals = psql_json("""
  SELECT
    s.exchange_id, s.workspace, s.owner, s.kind, coalesce(s.note, '') AS note, s.created_at,
    e.question, e.reply
  FROM conversation_signals s
  LEFT JOIN conversation_exchanges e ON e.id = s.exchange_id
  WHERE s.created_at >= now() - interval '${HOURS} hours'
  ORDER BY s.created_at DESC
  LIMIT 40
""")

notes = psql_json("""
  SELECT id, workspace, owner, body, created_at
  FROM conversation_notes
  ORDER BY created_at DESC
  LIMIT 50
""")

svc_vantage = subprocess.run(['systemctl', 'is-active', 'vantage.service'], capture_output=True, text=True).stdout.strip()
svc_tg = subprocess.run(['systemctl', 'is-active', 'vantage-telegram.service'], capture_output=True, text=True).stdout.strip()
tg_logs = subprocess.run(
    ['sudo', 'journalctl', '-u', 'vantage-telegram.service', '--since', f'{${HOURS}} hours ago', '--no-pager'],
    capture_output=True, text=True
).stdout

poll_retries = tg_logs.count('poll retry:')
tg_errors = [ln for ln in tg_logs.splitlines() if ('error' in ln.lower() or 'exception' in ln.lower()) and 'poll retry' not in ln.lower()][-10:]

print(json.dumps({
    'windowHours': ${HOURS},
    'services': {'vantage': svc_vantage, 'telegram': svc_tg},
    'telegramPollRetries': poll_retries,
    'telegramErrors': tg_errors,
    'exchanges': exchanges,
    'signals': signals,
    'recentNotes': notes
}))
`;

function scoreExchange(ex) {
  const issues = [];
  const reply = String(ex.reply || '');
  const tools = Array.isArray(ex.tools) ? ex.tools : [];
  const numMatches = reply.match(/\b\d+(?:\.\d+)?\b/g) || [];

  if (ex.outcome === 'error' || ex.outcome === 'fallback' || ex.error) {
    issues.push({ code: 'error_or_fallback', detail: `outcome=${ex.outcome}${ex.error ? ' err=' + ex.error : ''}` });
  }
  if (ex.channel === 'voice') {
    issues.push({ code: 'legacy_voice_channel', detail: 'Turn used voice:true mode (2-sentence truncation & no table.query enforcement)' });
  }
  if (numMatches.length >= 2 && tools.length === 0 && ex.outcome === 'answered') {
    issues.push({ code: 'ungrounded_numbers', detail: `Quoted ${numMatches.length} numbers with 0 tool calls` });
  }
  if (/\|\s*Field\s*\|\s*Value\s*\|/i.test(reply)) {
    issues.push({ code: 'raw_pipe_table', detail: 'Core reply contained raw | Field | Value | markdown table (formatted at Telegram adapter layer)' });
  }
  if (Number(ex.elapsed_ms || 0) > 30_000) {
    issues.push({ code: 'high_latency', detail: `elapsed_ms=${ex.elapsed_ms}` });
  }
  return issues;
}

function detectConflictingNotes(notes) {
  const flags = [];
  for (const n of notes) {
    const body = String(n.body || '');
    const ownerBase = String(n.owner || '').toLowerCase().split('@')[0].replace(/[^a-z0-9]/g, '');
    if (ownerBase.length >= 3 && new RegExp(`\\bnot\\s+${ownerBase}\\b`, 'i').test(body)) {
      flags.push({ id: n.id, owner: n.owner, body, reason: 'Identity mismatch note on owner account' });
    }
    if (/very\s+terse\s+replies/i.test(body)) {
      flags.push({ id: n.id, owner: n.owner, body, reason: 'Forces overly terse replies lacking rich coaching context' });
    }
  }
  return flags;
}

function main() {
  const vmName = (process.env.VANTAGE_VM || '').trim();
  const gcpZone = (process.env.VANTAGE_GCP_ZONE || '').trim();
  const gcpProject = (process.env.VANTAGE_GCP_PROJECT || '').trim();
  if (!vmName || !gcpZone || !gcpProject) {
    throw new Error('Set VANTAGE_VM, VANTAGE_GCP_ZONE, and VANTAGE_GCP_PROJECT environment variables before running the monitor.');
  }
  const env = {
    ...process.env,
    PATH: `/opt/homebrew/share/google-cloud-sdk/bin:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`
  };
  const raw = execFileSync(
    'gcloud',
    [
      'compute',
      'ssh',
      vmName,
      `--zone=${gcpZone}`,
      `--project=${gcpProject}`,
      `--command=python3 - <<'PY'\n${REMOTE_AUDIT_PY}\nPY`
    ],
    { env, encoding: 'utf8', timeout: 45_000 }
  );

  const jsonStart = raw.indexOf('{');
  const payload = JSON.parse(jsonStart >= 0 ? raw.slice(jsonStart) : raw);

  const analyzed = (payload.exchanges || []).map(ex => ({
    id: ex.id,
    startedAt: ex.started_at,
    owner: ex.owner,
    channel: ex.channel,
    outcome: ex.outcome,
    model: ex.model,
    elapsedMs: ex.elapsed_ms,
    toolCount: Array.isArray(ex.tools) ? ex.tools.length : 0,
    questionPreview: String(ex.question || '').replace(/\s+/g, ' ').slice(0, 140),
    replyPreview: String(ex.reply || '').replace(/\s+/g, ' ').slice(0, 200),
    issues: scoreExchange(ex)
  }));

  const flaggedExchanges = analyzed.filter(x => x.issues.length > 0);
  const negativeSignals = (payload.signals || []).filter(s => ['thumb-down', 'retry'].includes(s.kind));
  const noteConflicts = detectConflictingNotes(payload.recentNotes || []);

  const summary = {
    checkedAt: new Date().toISOString(),
    windowHours: payload.windowHours,
    services: payload.services,
    telegramPollRetries: payload.telegramPollRetries,
    telegramErrorCount: (payload.telegramErrors || []).length,
    totalExchanges: analyzed.length,
    flaggedExchangeCount: flaggedExchanges.length,
    userFlaggedSignalCount: negativeSignals.length,
    noteConflictCount: noteConflicts.length,
    flaggedExchanges,
    negativeSignals,
    noteConflicts
  };

  mkdirSync(LOGS_DIR, { recursive: true });
  appendFileSync(join(LOGS_DIR, 'telegram-quality-monitor.jsonl'), JSON.stringify(summary) + '\n');

  const md = [
    `# Vantage Hourly Telegram & Reply Quality Report`,
    `- **Checked at:** ${summary.checkedAt} (Window: last ${summary.windowHours}h)`,
    `- **Services:** \`vantage.service=${summary.services.vantage}\` · \`vantage-telegram.service=${summary.services.telegram}\``,
    `- **Telegram Poll Retries (${summary.windowHours}h):** ${summary.telegramPollRetries} · **Errors:** ${summary.telegramErrorCount}`,
    `- **Exchanges Audited:** ${summary.totalExchanges} · **Flagged:** ${summary.flaggedExchangeCount} · **User 🛠 Flags:** ${summary.userFlaggedSignalCount}`,
    `- **Conflicting Stored Memory Notes:** ${summary.noteConflictCount}`,
    '',
    '## Flagged Exchanges',
    ...(flaggedExchanges.length
      ? flaggedExchanges.map(
          f =>
            `- **${f.startedAt}** (\`${f.owner}\`, \`${f.channel}\`, \`${f.elapsedMs}ms\`, tools=${f.toolCount})\n  - **Q:** ${f.questionPreview}\n  - **A:** ${f.replyPreview}\n  - **Issues:** ${f.issues.map(i => `\`${i.code}\` (${i.detail})`).join('; ')}`
        )
      : ['- None in this window — all exchanges clean!']),
    '',
    '## Conflicting Stored Notes Detected',
    ...(noteConflicts.length
      ? noteConflicts.map(n => `- \`${n.id}\` (\`${n.owner}\`): "${n.body}" — *${n.reason}*`)
      : ['- None'])
  ].join('\n');

  writeFileSync(join(LOGS_DIR, 'telegram-quality-monitor-latest.md'), md + '\n');
  console.log(JSON.stringify(summary, null, 2));
}

main();
