import type { Pool } from 'pg';
import { discoverWorkspaceCorrelations } from './cross-correlations.js';
import { readDailyRhythmState } from './daily-rhythm.js';
import { addCalendarDays, computeWorkspaceGoalForecasts, dayToEpochDays } from './goal-forecast.js';
import { dispatchNotificationToChannels, readNotificationPreferences } from './reminder-notifications.js';
import { selectTrackerEntries } from './store-adapter.js';
import { readTableSettings } from './table-settings.js';
import { detectUnitField, listTrackers, trackerContract } from './trackers.js';

/**
 * Generic Automatic Date-Column Watchdog + Daily End-of-Day Forecast Summary + Sunday Executive Visual Digest.
 * - Scans every table's secondary `type === 'date'` columns (or explicit `dateAlerts` rules) and dispatches
 *   deduplicated countdown reminders (`30d`, `7d`, `1d`, `0d` before the target date).
 * - Builds & dispatches the End-of-Day Goal Progress + Exact ETA Forecast card (`eod_summary`).
 * - Builds & dispatches the Sunday Executive Weekly Scorecard card (`weekly_digest`).
 * Code knows shapes; data knows subjects. Zero AI token cost.
 */

export type UpcomingDateWatchItem = {
  entryId: string;
  tableName: string;
  fieldName: string;
  fieldLabel: string;
  title: string;
  details: string;
  targetDate: string;
  daysAway: number;
  daysAwayLabel: string;
  matchedLeadDay: number | null;
};

const checkedPools = new WeakSet<Pool>();

export async function ensureDigestLedgerTable(pool: Pool): Promise<void> {
  if (checkedPools.has(pool)) return;
  try {
    await pool.query('SELECT 1 FROM scheduled_digest_ledger LIMIT 0');
    checkedPools.add(pool);
    return;
  } catch {
    // Unmigrated test pool fallback
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS scheduled_digest_ledger (
        workspace text NOT NULL,
        owner text NOT NULL,
        dedup_key text NOT NULL,
        kind text NOT NULL,
        dispatched_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (workspace, owner, dedup_key)
      );
    `);
    checkedPools.add(pool);
  } catch {
    // Relies on 042 migration
  }
}

async function claimDigestDispatch(
  pool: Pool,
  workspace: string,
  owner: string,
  dedupKey: string,
  kind: string
): Promise<boolean> {
  await ensureDigestLedgerTable(pool);
  try {
    const res = await pool.query(
      `INSERT INTO scheduled_digest_ledger (workspace, owner, dedup_key, kind, dispatched_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (workspace, owner, dedup_key) DO NOTHING
       RETURNING dedup_key`,
      [workspace, owner, dedupKey, kind]
    );
    return (res.rowCount ?? 0) > 0;
  } catch {
    return false;
  }
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function fmtNum(v: number, unit: string): string {
  const s = Math.abs(v - Math.round(v)) < 0.01 ? String(Math.round(v)) : String(round2(v));
  return unit ? `${s} ${unit}` : s;
}

function shortDate(iso: string): string {
  const ms = Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

/** Scan all tables for upcoming secondary date columns within horizonDays (default 35 days). */
export async function scanUpcomingDateColumns(
  pool: Pool,
  workspace: string,
  owner: string,
  anchorDate: string,
  horizonDays = 35
): Promise<UpcomingDateWatchItem[]> {
  const trackers = await listTrackers(pool, workspace, owner);
  const anchorEpoch = dayToEpochDays(anchorDate);
  const items: UpcomingDateWatchItem[] = [];

  for (const tr of trackers) {
    const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
    const settings = await readTableSettings(pool, workspace, owner, tr.id).catch(() => undefined);

    // Secondary date fields (any date field other than the primary row recording timeField)
    const secondaryDateFields = contract.fields.filter(f => f.type === 'date' && f.name !== contract.timeField);
    const explicitRules = new Map((settings?.dateAlerts ?? []).map(r => [r.field, r]));

    const activeDateFields = secondaryDateFields.filter(df => {
      const rule = explicitRules.get(df.name);
      return rule ? rule.enabled !== false : true;
    });
    if (!activeDateFields.length) continue;

    const unitF = detectUnitField(contract.fields, contract.timeField, settings?.labelField)?.name ?? null;
    const keyF =
      settings?.labelField ??
      contract.fields.find(f => f.type === 'text' && f.name !== contract.timeField && f.name !== unitF)?.name ??
      null;

    const stored = await selectTrackerEntries(pool, workspace, owner, tr.name, '1970-01-01T00:00:00.000Z', 200).catch(
      () => []
    );

    // Deduplicate by keyField so updated versions of the same named item only alert on the latest row
    const seenByKeyAndField = new Set<string>();

    for (const entry of stored) {
      const rawTitle = keyF && entry.values?.[keyF] != null ? String(entry.values[keyF]).trim() : '';
      for (const df of activeDateFields) {
        const rawDate = String(entry.values?.[df.name] ?? '').trim().slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) continue;

        const dedupItemKey = `${(rawTitle || entry.id).toLowerCase()}|${df.name}`;
        if (seenByKeyAndField.has(dedupItemKey)) continue;
        seenByKeyAndField.add(dedupItemKey);

        const daysAway = dayToEpochDays(rawDate) - anchorEpoch;
        if (daysAway < 0 || daysAway > horizonDays) continue;

        const rule = explicitRules.get(df.name);
        const leadDays = rule?.leadDays ?? [30, 7, 1, 0];
        const matchedLeadDay = leadDays.includes(daysAway) ? daysAway : null;

        // Collect up to 2 extra descriptive fields (e.g., numeric amount or status)
        const extras: string[] = [];
        for (const f of contract.fields) {
          if (f.name === contract.timeField || f.name === keyF || f.name === df.name || f.type === 'time') continue;
          const val = entry.values?.[f.name];
          if (val === undefined || val === null || val === '') continue;
          if (typeof val === 'number') {
            extras.push(`${f.label}: ${fmtNum(val, f.unit ?? '')}`);
          } else if (typeof val === 'string' && val.trim().length <= 28) {
            extras.push(`${f.label}: ${val.trim()}`);
          }
          if (extras.length >= 2) break;
        }

        const daysAwayLabel =
          daysAway === 0 ? 'Today' : daysAway === 1 ? 'Tomorrow' : `In ${daysAway}d`;

        items.push({
          entryId: entry.id,
          tableName: tr.name,
          fieldName: df.name,
          fieldLabel: df.label || df.name,
          title: rawTitle || `${tr.name} (${df.label || df.name})`,
          details: extras.join(' · '),
          targetDate: rawDate,
          daysAway,
          daysAwayLabel,
          matchedLeadDay
        });
      }
    }
  }

  items.sort((a, b) => a.daysAway - b.daysAway || a.tableName.localeCompare(b.tableName));
  return items;
}

/** Dispatch any due [30d, 7d, 1d, 0d] Date-Column Watchdog alerts (strictly once per lead threshold). */
export async function runDateWatchdogAlerts(
  pool: Pool,
  workspace: string,
  owner: string,
  anchorDate: string,
  fetchImpl: typeof fetch = fetch
): Promise<number> {
  const upcoming = await scanUpcomingDateColumns(pool, workspace, owner, anchorDate, 35);
  let sent = 0;

  for (const item of upcoming) {
    if (item.matchedLeadDay === null) continue;
    const dedupKey = `date_alert|${item.tableName}|${item.title.toLowerCase()}|${item.fieldName}|${item.targetDate}|L${item.matchedLeadDay}`;
    const claimed = await claimDigestDispatch(pool, workspace, owner, dedupKey, 'date_alert');
    if (!claimed) continue;

    const headline = `${item.tableName} · ${item.fieldLabel} (${item.daysAwayLabel})`;
    const body = `${item.title} — ${item.fieldLabel}: ${shortDate(item.targetDate)} (${item.daysAwayLabel})${
      item.details ? ` · ${item.details}` : ''
    }.`;

    await dispatchNotificationToChannels(
      pool,
      workspace,
      owner,
      {
        kind: 'notice',
        title: headline,
        body,
        scheduledFor: anchorDate
      },
      null,
      fetchImpl
    );
    sent += 1;
  }

  return sent;
}

/** Build and optionally dispatch the Daily End-of-Day Goal Progress & Exact ETA Forecast Visual Card. */
export async function buildAndSendEodSummary(
  pool: Pool,
  workspace: string,
  owner: string,
  anchorDate: string,
  options?: { force?: boolean | undefined; fetchImpl?: typeof fetch | undefined }
): Promise<{ sent: boolean; payload: Record<string, unknown> }> {
  if (!options?.force) {
    const claimed = await claimDigestDispatch(pool, workspace, owner, `eod_summary|${anchorDate}`, 'eod_summary');
    if (!claimed) return { sent: false, payload: {} };
  }

  const [forecastData, upcoming] = await Promise.all([
    computeWorkspaceGoalForecasts(pool, workspace, owner, anchorDate),
    scanUpcomingDateColumns(pool, workspace, owner, anchorDate, 14)
  ]);

  const metCount = forecastData.dailyGoals.filter(g => g.met).length;
  const totalDaily = forecastData.dailyGoals.length;
  const activeCount = forecastData.activeTablesToday.reduce((acc, t) => acc + t.todayCount, 0);

  if (!options?.force && activeCount === 0 && !forecastData.forecasts.length) {
    return { sent: false, payload: {} };
  }

  const formattedForecasts = forecastData.forecasts.slice(0, 6).map(fc => {
    const targetDisplay =
      fc.comparator === 'between' && fc.targetHigh !== null
        ? `${fmtNum(fc.targetValue, '')}–${fmtNum(fc.targetHigh, fc.unit)}`
        : `${fc.comparator === 'at-most' ? '≤' : '≥'} ${fmtNum(fc.targetValue, fc.unit)}`;
    const etaDisplay =
      fc.status === 'achieved'
        ? 'Achieved ✓'
        : fc.etaDate
          ? `ETA ${shortDate(fc.etaDate)} (${fc.daysRemaining}d)`
          : fc.plateau
            ? 'Progress has stalled'
            : fc.status === 'steady'
              ? 'Holding steady'
              : 'Adjust pace';
    const sign = fc.velocityPerWeek > 0 ? '+' : '';
    return {
      label: fc.label,
      status: fc.status,
      currentDisplay: fmtNum(fc.currentValue, fc.unit),
      targetDisplay,
      etaDisplay,
      paceDisplay: `${sign}${fmtNum(fc.velocityPerWeek, fc.unit)}/wk`,
      progressRatio: fc.progressRatio,
      sparkline: fc.points.slice(-12).map(p => p.value)
    };
  });

  const subtitle =
    totalDaily > 0
      ? `${metCount}/${totalDaily} daily targets in green zone  •  ${activeCount} entries across ${forecastData.activeTablesToday.length} tables today`
      : `${activeCount} entries recorded today  •  ${formattedForecasts.length} active goal trajectories tracked`;

  const visualPayload: Record<string, unknown> = {
    mode: 'eod_summary',
    anchorDate,
    dateLabel: shortDate(anchorDate),
    title: 'End-of-Day Progress & Forecast',
    subtitle,
    dailyGoals: forecastData.dailyGoals.slice(0, 6),
    forecasts: formattedForecasts,
    upcomingDates: upcoming.slice(0, 3)
  };

  const etaHighlights = formattedForecasts
    .filter(f => f.etaDisplay.startsWith('ETA') || f.etaDisplay === 'Achieved ✓')
    .slice(0, 3)
    .map(f => `${f.label}: ${f.currentDisplay} → ${f.targetDisplay} (${f.etaDisplay})`)
    .join(' · ');

  const body = `End-of-Day Summary (${anchorDate}): ${subtitle}.${etaHighlights ? ' ' + etaHighlights : ''}`;

  await dispatchNotificationToChannels(
    pool,
    workspace,
    owner,
    {
      kind: 'eod_summary',
      title: 'End-of-Day Progress & Forecast',
      body,
      scheduledFor: anchorDate,
      visualPayload
    },
    null,
    options?.fetchImpl ?? fetch
  );

  return { sent: true, payload: visualPayload };
}

/** Build and optionally dispatch the Sunday Executive Weekly Scorecard Visual Card. */
export async function buildAndSendWeeklyDigest(
  pool: Pool,
  workspace: string,
  owner: string,
  anchorDate: string,
  options?: { force?: boolean | undefined; fetchImpl?: typeof fetch | undefined }
): Promise<{ sent: boolean; payload: Record<string, unknown> }> {
  if (!options?.force) {
    const claimed = await claimDigestDispatch(pool, workspace, owner, `weekly_digest|${anchorDate}`, 'weekly_digest');
    if (!claimed) return { sent: false, payload: {} };
  }

  const [trackers, forecastData, correlations, upcoming] = await Promise.all([
    listTrackers(pool, workspace, owner),
    computeWorkspaceGoalForecasts(pool, workspace, owner, anchorDate),
    discoverWorkspaceCorrelations(pool, workspace, owner, 3),
    scanUpcomingDateColumns(pool, workspace, owner, anchorDate, 30)
  ]);

  const thisWeekStart = addCalendarDays(anchorDate, -6);
  const prevWeekStart = addCalendarDays(anchorDate, -13);
  const prevWeekEnd = addCalendarDays(anchorDate, -7);

  const weeklyComparisons: Array<{
    tableName: string;
    label: string;
    thisWeekDisplay: string;
    deltaDisplay: string;
    tone: 'good' | 'warn' | 'neutral';
  }> = [];

  for (const tr of trackers) {
    if (weeklyComparisons.length >= 6) break;
    const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
    const firstNum = contract.fields.find(
      f =>
        f.name !== contract.timeField &&
        ['number', 'count', 'money', 'percent', 'duration'].includes(f.type)
    );
    if (!firstNum) continue;

    const stored = await selectTrackerEntries(pool, workspace, owner, tr.name, '1970-01-01T00:00:00.000Z', 220).catch(
      () => []
    );
    const thisDays = new Map<string, number[]>();
    const prevDays = new Map<string, number[]>();

    for (const r of stored) {
      const d = String(r.values?.[contract.timeField] ?? '').slice(0, 10);
      const v = Number(r.values?.[firstNum.name]);
      if (!d || !Number.isFinite(v)) continue;
      if (d >= thisWeekStart && d <= anchorDate) {
        const arr = thisDays.get(d);
        if (arr) arr.push(v);
        else thisDays.set(d, [v]);
      } else if (d >= prevWeekStart && d <= prevWeekEnd) {
        const arr = prevDays.get(d);
        if (arr) arr.push(v);
        else prevDays.set(d, [v]);
      }
    }
    if (thisDays.size < 2) continue;

    const isAdditive = [...thisDays.values()].filter(a => a.length >= 2).length >= 2;
    const dayMeansThis = [...thisDays.values()].map(a =>
      isAdditive ? a.reduce((x, y) => x + y, 0) : a[0]!
    );
    const meanThis = round2(dayMeansThis.reduce((a, b) => a + b, 0) / dayMeansThis.length);

    let deltaDisplay = `${thisDays.size}d active`;
    const tone: 'good' | 'warn' | 'neutral' = 'neutral';
    if (prevDays.size >= 2) {
      const dayMeansPrev = [...prevDays.values()].map(a =>
        isAdditive ? a.reduce((x, y) => x + y, 0) : a[0]!
      );
      const meanPrev = round2(dayMeansPrev.reduce((a, b) => a + b, 0) / dayMeansPrev.length);
      const diff = round2(meanThis - meanPrev);
      if (Math.abs(diff) < 0.01) deltaDisplay = '→ 0 vs last wk';
      else deltaDisplay = `${diff > 0 ? '↑ +' : '↓ '}${fmtNum(diff, firstNum.unit ?? '')} vs last wk`;
    }

    weeklyComparisons.push({
      tableName: tr.name,
      label: `${firstNum.label} (7d avg)`,
      thisWeekDisplay: fmtNum(meanThis, firstNum.unit ?? ''),
      deltaDisplay,
      tone
    });
  }

  const formattedForecasts = forecastData.forecasts.slice(0, 4).map(fc => {
    const targetDisplay =
      fc.comparator === 'between' && fc.targetHigh !== null
        ? `${fmtNum(fc.targetValue, '')}–${fmtNum(fc.targetHigh, fc.unit)}`
        : `${fc.comparator === 'at-most' ? '≤' : '≥'} ${fmtNum(fc.targetValue, fc.unit)}`;
    const etaDisplay =
      fc.status === 'achieved'
        ? 'Achieved ✓'
        : fc.etaDate
          ? `ETA ${shortDate(fc.etaDate)} (${fc.daysRemaining}d)`
          : 'Tracking';
    const sign = fc.velocityPerWeek > 0 ? '+' : '';
    return {
      label: fc.label,
      status: fc.status,
      currentDisplay: fmtNum(fc.currentValue, fc.unit),
      targetDisplay,
      etaDisplay,
      paceDisplay: `${sign}${fmtNum(fc.velocityPerWeek, fc.unit)}/wk`,
      progressRatio: fc.progressRatio,
      sparkline: fc.points.slice(-14).map(p => p.value)
    };
  });

  const visualPayload: Record<string, unknown> = {
    mode: 'weekly_digest',
    anchorDate,
    dateLabel: `${shortDate(thisWeekStart)} – ${shortDate(anchorDate)}`,
    title: 'Executive Weekly Scorecard',
    subtitle: `${weeklyComparisons.length} active trackers compared  •  ${formattedForecasts.length} goal forecasts  •  ${upcoming.length} upcoming dates`,
    weeklyComparisons,
    forecasts: formattedForecasts,
    correlations: correlations.slice(0, 3),
    upcomingDates: upcoming.slice(0, 4)
  };

  const body = `Executive Weekly Scorecard (${thisWeekStart} to ${anchorDate}): ${weeklyComparisons
    .slice(0, 4)
    .map(w => `${w.tableName}: ${w.thisWeekDisplay} (${w.deltaDisplay})`)
    .join(' · ')}.`;

  await dispatchNotificationToChannels(
    pool,
    workspace,
    owner,
    {
      kind: 'weekly_digest',
      title: 'Executive Weekly Scorecard',
      body,
      scheduledFor: anchorDate,
      visualPayload
    },
    null,
    options?.fetchImpl ?? fetch
  );

  return { sent: true, payload: visualPayload };
}

/**
 * Pure. True when the automatic end-of-day card must NOT be sent on its own. All five must hold: the daily rhythm is on,
 * the person saved it explicitly (not the default), a messaging channel is linked (so the Evening wrap reaches them),
 * the goals section is not muted in the wrap, and the wrap is not skipped today. Otherwise the card is sent.
 * A missing config sends the card.
 */
export function automaticEodCardSuppressed(
  r: { enabled: boolean; explicit: boolean; linkedMessaging: boolean; goalsMuted: boolean; skippedToday: boolean } | null | undefined,
): boolean {
  return Boolean(r && r.enabled && r.explicit && r.linkedMessaging && !r.goalsMuted && !r.skippedToday);
}

/**
 * Background tick called alongside scheduled reminders:
 * checks active workspace owners once per minute for morning Date Watchdog, Sunday Weekly Digest, and Evening EOD Summary.
 */
export async function runScheduledDigestsAndWatchdog(
  pool: Pool,
  now = new Date(),
  fetchImpl: typeof fetch = fetch
): Promise<number> {
  let actions = 0;
  const ownersRes = await pool
    .query<{ workspace: string; owner: string }>(
      `SELECT DISTINCT workspace, owner FROM tracker_contracts LIMIT 50`
    )
    .catch(() => ({ rows: [] as Array<{ workspace: string; owner: string }> }));

  for (const { workspace, owner } of ownersRes.rows) {
    if (!workspace || !owner) continue;
    const prefs = await readNotificationPreferences(pool, workspace, owner).catch(() => null);
    const tz = prefs?.timeZone || 'Asia/Kolkata';

    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(now);
    const part = (t: string) => parts.find(p => p.type === t)?.value ?? '';
    const localDate = `${part('year')}-${part('month')}-${part('day')}`;
    const h = part('hour') === '24' ? 0 : Number(part('hour'));
    const m = Number(part('minute'));
    const nowMinutes = h * 60 + m;
    const isSunday = part('weekday').toLowerCase().startsWith('sun');

    const parseHHMM = (s: string) => {
      const [hh, mm] = s.split(':').map(Number);
      return (Number.isFinite(hh) ? hh! : 8) * 60 + (Number.isFinite(mm) ? mm! : 30);
    };
    const morningMins = parseHHMM(prefs?.morningTime ?? '08:30');
    const eveningMins = parseHHMM(prefs?.eveningTime ?? '21:00');

    // 1. Morning window (within 60 min after morningTime): run Date-Column Watchdog + Sunday Executive Weekly Digest
    if (nowMinutes >= morningMins && nowMinutes <= morningMins + 60) {
      actions += await runDateWatchdogAlerts(pool, workspace, owner, localDate, fetchImpl).catch(() => 0);
      if (isSunday && prefs?.notifyEvents.weeklyDigest !== false) {
        const res = await buildAndSendWeeklyDigest(pool, workspace, owner, localDate, { fetchImpl }).catch(() => ({
          sent: false
        }));
        if (res.sent) actions += 1;
      }
    }

    // 2. Evening window (within 60 min after eveningTime): run Daily End-of-Day Goal Progress & Forecast Summary.
    // When the Evening wrap reaches the person (see automaticEodCardSuppressed), its goal summary replaces this automatic card.
    const eodDue = nowMinutes >= eveningMins && nowMinutes <= eveningMins + 60 && prefs?.notifyEvents.eodSummary !== false;
    if (eodDue) {
      const rhythm = await readDailyRhythmState(pool, workspace, owner).catch(() => null);
      const suppressed = automaticEodCardSuppressed(
        rhythm && {
          enabled: rhythm.config.enabled,
          explicit: rhythm.explicit,
          linkedMessaging: (prefs?.preferredChannels ?? []).includes('messaging'),
          goalsMuted: (rhythm.config.mutedSections ?? []).includes('goals'),
          skippedToday: rhythm.config.skipDate === localDate
        }
      );
      if (!suppressed) {
        const res = await buildAndSendEodSummary(pool, workspace, owner, localDate, { fetchImpl }).catch(() => ({
          sent: false
        }));
        if (res.sent) actions += 1;
      }
    }
  }

  return actions;
}
