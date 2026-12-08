#!/usr/bin/env node
/**
 * Daily AI Audit Backtest & Live Execution CLI for Vantage.
 *
 * Usage:
 *   npx tsx tooling/run-daily-audit-backtest.mjs --through=YYYY-MM-DD [--user=<username>] [--out=/tmp/daily-audit-backtest.md]
 *   npx tsx tooling/run-daily-audit-backtest.mjs --live-date=YYYY-MM-DD --user=<username> [--out=/tmp/daily-audit-live.md]
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function parseArgs(argv) {
  const opts = {
    through: null,
    liveDate: null,
    user: null,
    workspace: null,
    out: null,
    noAi: false,
    help: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--no-ai') {
      opts.noAi = true;
    } else if (arg === '--through' || arg.startsWith('--through=')) {
      opts.through = (arg === '--through' ? argv[++i] : arg.slice('--through='.length))?.trim() ?? null;
    } else if (arg === '--live-date' || arg.startsWith('--live-date=')) {
      opts.liveDate = (arg === '--live-date' ? argv[++i] : arg.slice('--live-date='.length))?.trim() ?? null;
    } else if (arg === '--user' || arg.startsWith('--user=')) {
      opts.user = (arg === '--user' ? argv[++i] : arg.slice('--user='.length))?.trim() ?? null;
    } else if (arg === '--workspace' || arg.startsWith('--workspace=')) {
      opts.workspace = (arg === '--workspace' ? argv[++i] : arg.slice('--workspace='.length))?.trim() ?? null;
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      const val = arg === '--out' ? argv[++i] : arg.slice('--out='.length);
      if (!val) throw new Error('Missing value for --out');
      opts.out = resolve(val);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!opts.help) {
    if (!opts.through && !opts.liveDate) {
      throw new Error('Specify either --through=YYYY-MM-DD (dryRun backtest) or --live-date=YYYY-MM-DD --user=<username>');
    }
    if (opts.through && !/^\d{4}-\d{2}-\d{2}$/.test(opts.through)) {
      throw new Error(`Invalid --through date "${opts.through}". Expected YYYY-MM-DD`);
    }
    if (opts.liveDate) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.liveDate)) {
        throw new Error(`Invalid --live-date "${opts.liveDate}". Expected YYYY-MM-DD`);
      }
      if (!opts.user) {
        throw new Error('--live-date requires --user=<username>');
      }
    }
  }

  return opts;
}

function resolveDatabaseConnection() {
  const directUrl =
    process.env.LIFE_OS_PERSONAL_DATABASE?.trim() ||
    process.env.DATABASE_URL?.trim() ||
    process.env.LIFE_OS_WEB_DATABASE?.trim();
  if (directUrl) return { connectionString: directUrl };

  const configPath = resolve(
    process.env.LIFE_OS_PERSONAL_CONFIG ?? join(homedir(), '.life-os', 'personal-runtime.json')
  );
  if (existsSync(configPath)) {
    try {
      const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
      const container = cfg.container || process.env.LIFE_OS_PERSONAL_CONTAINER || 'life-os-personal-db';
      const portOut = execFileSync('docker', ['port', container, '5432/tcp'], {
        encoding: 'utf8',
        timeout: 8_000,
        stdio: ['ignore', 'pipe', 'pipe']
      }).trim();
      const port = Number(portOut.split(':').at(-1));
      if (Number.isFinite(port) && cfg.dbOwner) {
        return {
          connectionString: `postgres://postgres:${encodeURIComponent(cfg.dbOwner)}@127.0.0.1:${port}/postgres`,
          defaultWorkspace: cfg.workspace,
          defaultUser: cfg.username
        };
      }
    } catch {
      // Fall through to env fallback
    }
  }

  const pw = process.env.PERSONAL_DB_PASSWORD ?? '';
  const port = process.env.PERSONAL_DB_PORT ?? '32768';
  if (pw) {
    return {
      connectionString: `postgresql://postgres:${encodeURIComponent(pw)}@127.0.0.1:${port}/postgres`
    };
  }

  throw new Error(
    'Could not locate personal database connection. Set LIFE_OS_PERSONAL_DATABASE, DATABASE_URL, or LIFE_OS_PERSONAL_CONFIG.'
  );
}

function escapeMd(val) {
  return String(val ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function formatDiffSummary(diffs) {
  if (!Array.isArray(diffs) || diffs.length === 0) return 'none';
  return diffs
    .map(d => `${d.field}: ${JSON.stringify(d.before)} -> ${JSON.stringify(d.after)}`)
    .join('; ');
}

function buildBacktestMarkdown(mode, runs, opts) {
  const totalDays = runs.length;
  const silentDays = runs.filter(r => r.items.length === 0).length;
  const flaggedDays = totalDays - silentDays;
  const totalFindings = runs.reduce((sum, r) => sum + r.items.length, 0);
  const totalStageA = runs.reduce((sum, r) => sum + r.stageACount, 0);
  const totalStageB = runs.reduce((sum, r) => sum + r.stageBCount, 0);
  const totalTokens = runs.reduce((sum, r) => sum + r.tokenEstimate, 0);
  const modelsUsed = [...new Set(runs.map(r => r.model).filter(Boolean))];

  const lines = [];
  lines.push(`# Vantage Daily AI Audit — ${mode === 'live' ? 'Live Run' : 'Backtest Effectiveness'} Report`);
  lines.push('');
  lines.push(`- **Generated At**: ${new Date().toISOString()}`);
  lines.push(`- **Mode**: \`${mode === 'live' ? 'live (dryRun: false)' : 'backtest (dryRun: true)'}\``);
  if (opts.through) lines.push(`- **Through Date**: \`${opts.through}\``);
  if (opts.liveDate) lines.push(`- **Live Target Date**: \`${opts.liveDate}\``);
  if (opts.user) lines.push(`- **User Filter**: \`${opts.user}\``);
  lines.push(`- **Dates Scanned**: ${totalDays} (${silentDays} silent, ${flaggedDays} flagged)`);
  lines.push(`- **Total Inaccuracies Caught**: ${totalFindings} (Stage A rules: ${totalStageA}, Stage B AI: ${totalStageB})`);
  lines.push(`- **Models Used**: ${modelsUsed.length ? modelsUsed.map(m => `\`${m}\``).join(', ') : '`rules-only (0 LLM calls)`'}`);
  lines.push(`- **Estimated Input Tokens**: ${totalTokens} total (${totalDays ? Math.round(totalTokens / totalDays) : 0} avg/day)`);
  lines.push('');

  lines.push('## Per-Day Summary');
  lines.push('');
  lines.push('| User | Workspace | Date | Status | Findings | Stage A | Stage B | Model | Est. Tokens |');
  lines.push('|---|---|---|---|---:|---:|---:|---|---:|');
  for (const r of runs) {
    lines.push(
      `| \`${escapeMd(r.username)}\` | \`${escapeMd(r.workspace)}\` | ${r.localDate} | ` +
      `${r.items.length === 0 ? 'SILENT' : 'FLAGGED'} | ${r.items.length} | ${r.stageACount} | ` +
      `${r.stageBCount} | ${escapeMd(r.model ?? 'none')} | ${r.tokenEstimate} |`
    );
  }
  lines.push('');

  lines.push('## Detailed Inaccuracies Caught');
  lines.push('');
  const allFlagged = runs.flatMap(r => r.items.map(item => ({ ...item, username: r.username, workspace: r.workspace })));
  if (allFlagged.length === 0) {
    lines.push('_No inaccuracies detected across the scanned dates._');
  } else {
    lines.push('| Date | User | Table | Kind | Source | Confidence | Entry ID | Reason | Prepared Diffs |');
    lines.push('|---|---|---|---|---|---|---|---|---|');
    for (const f of allFlagged) {
      lines.push(
        `| ${f.localDate} | \`${escapeMd(f.username)}\` | ${escapeMd(f.tableName)} | \`${f.kind}\` | ` +
        `\`${f.source}\` | \`${f.confidence}\` | \`${escapeMd(f.entryId ?? 'new')}\` | ` +
        `${escapeMd(f.reason)} | ${escapeMd(formatDiffSummary(f.diffs))} |`
      );
    }
  }
  lines.push('');

  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      'Usage:\n' +
      '  npx tsx tooling/run-daily-audit-backtest.mjs --through=YYYY-MM-DD [--user=<username>] [--out=<path>]\n' +
      '  npx tsx tooling/run-daily-audit-backtest.mjs --live-date=YYYY-MM-DD --user=<username> [--out=<path>]\n'
    );
    return;
  }

  if (!process.execArgv.some(arg => arg.includes('tsx'))) {
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', __filename, ...process.argv.slice(2)],
      { stdio: 'inherit', env: process.env }
    );
    process.exit(child.status ?? 1);
  }

  const [{ Pool }, { CommandBuilder }, { runDailyAuditForUser }] = await Promise.all([
    import('pg'),
    import('../apps/builder/src/command-provider.ts'),
    import('../apps/health-web/src/daily-audit.ts'),
    import('../apps/health-web/src/food-resolve.ts')
  ]);

  const dbInfo = resolveDatabaseConnection();
  const pool = new Pool({ connectionString: dbInfo.connectionString, max: 3 });

  let auditAdapter = null;
  let fallbackAdapter = null;
  if (!opts.noAi) {
    if (!process.env.LIFE_OS_COMPOSER_COMMAND_JSON && existsSync(join(__dirname, 'vertex-zero-training-adapter.mjs'))) {
      process.env.LIFE_OS_COMPOSER_COMMAND_JSON = JSON.stringify([
        'node',
        join(__dirname, 'vertex-zero-training-adapter.mjs')
      ]);
    }
    auditAdapter = CommandBuilder.fromEnvironmentAudit();
    fallbackAdapter = CommandBuilder.fromEnvironment();
  }

  const primaryGen = auditAdapter ? (msgs, seed) => auditAdapter.generate(msgs, seed) : undefined;
  const fallbackGen = fallbackAdapter ? (msgs, seed) => fallbackAdapter.generate(msgs, seed) : undefined;

  try {
    const runs = [];

    if (opts.liveDate) {
      let workspace = opts.workspace;
      if (!workspace) {
        const { rows: foundWs } = await pool.query(
          `SELECT workspace FROM tracker_contracts WHERE owner = $1
           UNION
           SELECT workspace FROM conversation_exchanges WHERE owner = $1
           UNION
           SELECT workspace FROM device_logins WHERE username = $1
           LIMIT 1`,
          [opts.user]
        );
        workspace = foundWs[0]?.workspace ?? dbInfo.defaultWorkspace;
      }
      if (!workspace) {
        throw new Error(`Could not find workspace for user "${opts.user}". Pass --workspace=<ws> explicitly.`);
      }

      const res = await runDailyAuditForUser(pool, workspace, opts.user, {
        localDate: opts.liveDate,
        dryRun: false,
        ...(primaryGen ? { generate: primaryGen } : {}),
        ...(fallbackGen ? { fallbackGenerate: fallbackGen } : {})
      });
      runs.push({ workspace, username: opts.user, ...res });
      process.stdout.write(
        `[LIVE] ${opts.user}@${workspace} ${opts.liveDate}: newFindings=${res.newFindings} pendingCount=${res.audit.pendingCount} model=${res.model ?? 'none'} tokens=${res.tokenEstimate}\n`
      );

      const report = buildBacktestMarkdown('live', runs, opts);
      if (opts.out) {
        mkdirSync(dirname(opts.out), { recursive: true });
        writeFileSync(opts.out, report, 'utf8');
        process.stdout.write(`Report written to ${opts.out}\n`);
      } else {
        process.stdout.write('\n' + report);
      }
      return;
    }

    // Backtest mode (--through=YYYY-MM-DD, dryRun: true)
    const params = [opts.through];
    let userFilterEx = '';
    let userFilterTurns = '';
    let userFilterEntries = '';
    if (opts.user) {
      params.push(opts.user);
      userFilterEx = ` AND owner = $${params.length}`;
      userFilterTurns = ` AND owner = $${params.length}`;
      userFilterEntries = ` AND e.owner = $${params.length}`;
    }
    if (opts.workspace) {
      params.push(opts.workspace);
      userFilterEx += ` AND workspace = $${params.length}`;
      userFilterTurns += ` AND workspace = $${params.length}`;
      userFilterEntries += ` AND e.workspace = $${params.length}`;
    }

    const { rows: activityDates } = await pool.query(
      `SELECT DISTINCT workspace, owner AS username, day::text AS local_date
       FROM (
         SELECT workspace, owner, to_char(local_date, 'YYYY-MM-DD') AS day
         FROM conversation_exchanges
         WHERE to_char(local_date, 'YYYY-MM-DD') <= $1::text ${userFilterEx}
         UNION
         SELECT workspace, owner, to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS day
         FROM conversation_turns
         WHERE to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') <= $1::text ${userFilterTurns}
         UNION
         SELECT e.workspace, e.owner,
                coalesce(
                  nullif(left(e.values->>c.time_field, 10), ''),
                  to_char(e.occurred_at AT TIME ZONE coalesce(nullif(e.time_zone, ''), 'Asia/Kolkata'), 'YYYY-MM-DD')
                ) AS day
         FROM tracker_entries e
         JOIN tracker_contracts c ON c.id = e.tracker_id
         WHERE coalesce(
                 nullif(left(e.values->>c.time_field, 10), ''),
                 to_char(e.occurred_at AT TIME ZONE coalesce(nullif(e.time_zone, ''), 'Asia/Kolkata'), 'YYYY-MM-DD')
               ) <= $1::text ${userFilterEntries}
       ) combined
       WHERE day ~ '^\\d{4}-\\d{2}-\\d{2}$' AND day <= $1::text
       ORDER BY workspace, username, local_date ASC`,
      params
    );

    for (const row of activityDates) {
      const res = await runDailyAuditForUser(pool, row.workspace, row.username, {
        localDate: row.local_date,
        dryRun: true,
        ...(primaryGen ? { generate: primaryGen } : {}),
        ...(fallbackGen ? { fallbackGenerate: fallbackGen } : {})
      });
      runs.push({ workspace: row.workspace, username: row.username, ...res });
      process.stdout.write(
        `[DRY] ${row.username}@${row.workspace} ${row.local_date}: findings=${res.items.length} (A=${res.stageACount}, B=${res.stageBCount}) model=${res.model ?? 'none'} tokens=${res.tokenEstimate}\n`
      );
    }

    const report = buildBacktestMarkdown('backtest', runs, opts);
    if (opts.out) {
      mkdirSync(dirname(opts.out), { recursive: true });
      writeFileSync(opts.out, report, 'utf8');
      process.stdout.write(`Backtest report written to ${opts.out}\n`);
    } else {
      process.stdout.write('\n' + report);
    }
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
