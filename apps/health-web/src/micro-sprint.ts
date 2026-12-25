import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { selectTrackerEntries } from './store-adapter.js';
import { readTableSettings } from './table-settings.js';
import {
  correctEntry,
  listTrackers,
  saveEntry,
  trackerContract,
  type TrackerContract
} from './trackers.js';

/**
 * Generic Anti-Stall "25-Minute Micro-Sprint" Runner for Life Goals, Projects & Action Tables.
 * Detects open/stalled items across any table with a status/state column (and optional priority,
 * duration, due-date, or parent link), recommends the single highest-leverage 25-minute micro-sprint,
 * runs an active timer session, and supports 1-tap Split-into-10m-Step or Complete.
 * Code knows shapes; data knows subjects.
 */

export type StalledActionCandidate = {
  entryId: string;
  tableName: string;
  trackerId: string;
  title: string;
  parentGoal: string;
  statusText: string;
  priorityScore: number;
  daysStalled: number;
  suggestedMinutes: number;
  targetDate: string | null;
};

export type ActiveMicroSprint = {
  id: string;
  sourceTable: string;
  sourceEntryId: string | null;
  goalTitle: string;
  sprintTitle: string;
  plannedMinutes: number;
  completedMinutes: number;
  status: 'active' | 'completed' | 'deferred' | 'cancelled';
  startedAt: string;
  completedAt: string | null;
};

export type MicroSprintOverview = {
  activeSession: ActiveMicroSprint | null;
  recommendedNext: StalledActionCandidate | null;
  candidates: StalledActionCandidate[];
  weeklyCompletedSprints: number;
  weeklyCompletedMinutes: number;
  streakDays: number;
};

const CLOSED_STATUS_WORDS = new Set([
  'done',
  'completed',
  'complete',
  'closed',
  'archived',
  'cancelled',
  'canceled',
  'not started',
  'paused',
  'lapsed',
  'void',
  'posted'
]);

const ACTIVE_STATUS_WORDS = new Set(['open', 'active', 'in progress', 'planned', 'todo', 'to do', 'next', 'started']);

const checkedPools = new WeakSet<Pool>();

export async function ensureMicroSprintTables(pool: Pool): Promise<void> {
  if (checkedPools.has(pool)) return;
  try {
    await pool.query('SELECT 1 FROM micro_sprint_sessions LIMIT 0');
    checkedPools.add(pool);
    return;
  } catch {
    // Fallback for local test pools
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS micro_sprint_sessions (
        id uuid PRIMARY KEY,
        workspace text NOT NULL,
        owner text NOT NULL,
        source_table text NOT NULL DEFAULT '',
        source_entry_id text,
        goal_title text NOT NULL DEFAULT '',
        sprint_title text NOT NULL,
        planned_minutes integer NOT NULL DEFAULT 25,
        completed_minutes integer NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'deferred', 'cancelled')),
        notes text NOT NULL DEFAULT '',
        started_at timestamptz NOT NULL DEFAULT now(),
        completed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `);
    checkedPools.add(pool);
  } catch {
    // Relies on 044 migration
  }
}

function mapSprintRow(row: Record<string, unknown>): ActiveMicroSprint {
  const st =
    row.status === 'completed' || row.status === 'deferred' || row.status === 'cancelled' ? row.status : 'active';
  return {
    id: String(row.id),
    sourceTable: String(row.source_table ?? ''),
    sourceEntryId: typeof row.source_entry_id === 'string' && row.source_entry_id ? row.source_entry_id : null,
    goalTitle: String(row.goal_title ?? ''),
    sprintTitle: String(row.sprint_title ?? ''),
    plannedMinutes: Number(row.planned_minutes ?? 25) || 25,
    completedMinutes: Number(row.completed_minutes ?? 0) || 0,
    status: st,
    startedAt: row.started_at instanceof Date ? row.started_at.toISOString() : String(row.started_at ?? ''),
    completedAt:
      row.completed_at instanceof Date
        ? row.completed_at.toISOString()
        : typeof row.completed_at === 'string'
          ? row.completed_at
          : null
  };
}

function daysBetween(earlierIso: string, laterIso: string): number {
  const a = Date.parse(`${earlierIso.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${laterIso.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.max(0, Math.round((b - a) / 86_400_000));
}

function detectStatusField(contract: TrackerContract, rows: ReadonlyArray<{ values: Record<string, unknown> }>): string | null {
  for (const f of contract.fields) {
    if (f.name === contract.timeField) continue;
    if (f.type === 'choice' && Array.isArray(f.choices)) {
      const lower = f.choices.map(c => c.toLowerCase());
      if (lower.some(c => ACTIVE_STATUS_WORDS.has(c)) || lower.some(c => c === 'done' || c === 'completed')) {
        return f.name;
      }
    }
    if (f.type === 'text') {
      const observed = rows
        .slice(0, 30)
        .map(r => String(r.values?.[f.name] ?? '').trim().toLowerCase())
        .filter(Boolean);
      if (observed.length > 0 && observed.every(v => ACTIVE_STATUS_WORDS.has(v) || CLOSED_STATUS_WORDS.has(v))) {
        return f.name;
      }
    }
  }
  return null;
}

export async function getMicroSprintOverview(
  pool: Pool,
  workspace: string,
  owner: string,
  localDateInput?: string
): Promise<MicroSprintOverview> {
  await ensureMicroSprintTables(pool);
  const localDate =
    localDateInput && /^\d{4}-\d{2}-\d{2}$/.test(localDateInput)
      ? localDateInput
      : new Date().toISOString().slice(0, 10);

  const [trackers, activeRes, historyRes] = await Promise.all([
    listTrackers(pool, workspace, owner),
    pool.query<Record<string, unknown>>(
      `SELECT * FROM micro_sprint_sessions
        WHERE workspace = $1 AND lower(owner) = lower($2) AND status = 'active'
        ORDER BY started_at DESC LIMIT 1`,
      [workspace, owner]
    ),
    pool.query<Record<string, unknown>>(
      `SELECT * FROM micro_sprint_sessions
        WHERE workspace = $1 AND lower(owner) = lower($2) AND status = 'completed'
          AND completed_at >= now() - interval '30 days'
        ORDER BY completed_at DESC LIMIT 120`,
      [workspace, owner]
    )
  ]);

  const activeSession = activeRes.rows[0] ? mapSprintRow(activeRes.rows[0]) : null;
  const completedRows = historyRes.rows.map(mapSprintRow);
  const sevenDaysAgoMs = Date.now() - 7 * 86_400_000;
  const weeklyCompleted = completedRows.filter(s => s.completedAt && Date.parse(s.completedAt) >= sevenDaysAgoMs);
  const weeklyCompletedSprints = weeklyCompleted.length;
  const weeklyCompletedMinutes = weeklyCompleted.reduce((acc, s) => acc + (s.completedMinutes || s.plannedMinutes), 0);

  const completedDays = new Set(
    completedRows
      .map(s => (s.completedAt ? s.completedAt.slice(0, 10) : ''))
      .filter(Boolean)
  );
  let streakDays = 0;
  let cursor = completedDays.has(localDate)
    ? localDate
    : new Date(Date.parse(`${localDate}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  while (completedDays.has(cursor) && streakDays < 365) {
    streakDays += 1;
    cursor = new Date(Date.parse(`${cursor}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  }

  // Scan all status-bearing project/action tables for open & stalled items
  const candidates: StalledActionCandidate[] = [];
  for (const tr of trackers) {
    const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
    const rows = await selectTrackerEntries(pool, workspace, owner, tr.name, '1970-01-01T00:00:00.000Z', 80).catch(
      () => []
    );
    if (!rows.length) continue;

    const statusField = detectStatusField(contract, rows);
    if (!statusField) continue;

    const settings = await readTableSettings(pool, workspace, owner, tr.id).catch(() => undefined);
    const textFields = contract.fields.filter(
      f => f.type === 'text' && f.name !== contract.timeField && f.name !== statusField
    );
    const titleField = settings?.labelField ?? textFields[0]?.name ?? null;
    if (!titleField) continue;
    const secondaryTextField = textFields.find(f => f.name !== titleField)?.name ?? null;
    const durationField =
      contract.fields.find(f => f.type === 'duration' || (f.type === 'number' && /^(min|mins|minutes|h|hr)$/i.test(f.unit ?? '')))?.name ??
      contract.fields.find(f => f.type === 'number' && f.name !== contract.timeField)?.name ??
      null;
    const secondaryDateField = contract.fields.find(f => f.type === 'date' && f.name !== contract.timeField)?.name ?? null;

    for (const r of rows) {
      const stRaw = String(r.values?.[statusField] ?? '').trim();
      const stLower = stRaw.toLowerCase();
      if (!stLower || CLOSED_STATUS_WORDS.has(stLower)) continue;
      if (!ACTIVE_STATUS_WORDS.has(stLower)) continue;

      const title = String(r.values?.[titleField] ?? '').trim();
      if (!title) continue;

      const parentGoal = secondaryTextField ? String(r.values?.[secondaryTextField] ?? '').trim() : '';
      const rawMinutes = durationField ? Number(r.values?.[durationField]) : NaN;
      const suggestedMinutes =
        Number.isFinite(rawMinutes) && rawMinutes >= 5 && rawMinutes <= 90 ? Math.round(rawMinutes) : 25;

      const createdDay =
        String(r.values?.[contract.timeField] ?? '').slice(0, 10) ||
        (r.occurredAt instanceof Date ? r.occurredAt.toISOString().slice(0, 10) : localDate);
      const daysStalled = daysBetween(createdDay, localDate);
      const targetDate =
        secondaryDateField && /^\d{4}-\d{2}-\d{2}$/.test(String(r.values?.[secondaryDateField] ?? '').trim())
          ? String(r.values[secondaryDateField]).trim()
          : null;

      // Priority heuristic from choice values ('High' > 'Medium' > 'Low') + concrete short action bonus
      const hasHighTag = Object.values(r.values).some(v => typeof v === 'string' && /^high$/i.test(v.trim()));
      const isActionableDuration = durationField !== null && Number.isFinite(rawMinutes);
      const urgencyBonus =
        targetDate && targetDate <= localDate
          ? 25
          : targetDate && daysBetween(localDate, targetDate) <= 14
            ? 15
            : 0;
      const priorityScore =
        (hasHighTag ? 30 : 10) +
        (isActionableDuration ? 25 : 0) +
        Math.min(25, daysStalled * 1.5) +
        urgencyBonus;

      candidates.push({
        entryId: r.id,
        tableName: tr.name,
        trackerId: tr.id,
        title,
        parentGoal,
        statusText: stRaw,
        priorityScore,
        daysStalled,
        suggestedMinutes,
        targetDate
      });
    }
  }

  candidates.sort((a, b) => b.priorityScore - a.priorityScore || b.daysStalled - a.daysStalled);

  return {
    activeSession,
    recommendedNext: candidates[0] ?? null,
    candidates: candidates.slice(0, 10),
    weeklyCompletedSprints,
    weeklyCompletedMinutes,
    streakDays
  };
}

export async function startMicroSprint(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    sprintTitle: string;
    goalTitle?: string | undefined;
    sourceTable?: string | undefined;
    sourceEntryId?: string | null | undefined;
    plannedMinutes?: number | undefined;
  }
): Promise<ActiveMicroSprint> {
  await ensureMicroSprintTables(pool);
  // Close any stale active sprint first
  await pool
    .query(
      `UPDATE micro_sprint_sessions
          SET status = 'cancelled'
        WHERE workspace = $1 AND lower(owner) = lower($2) AND status = 'active'`,
      [workspace, owner]
    )
    .catch(() => null);

  const id = randomUUID();
  const mins = Math.max(5, Math.min(120, Math.round(input.plannedMinutes ?? 25)));
  const { rows } = await pool.query<Record<string, unknown>>(
    `INSERT INTO micro_sprint_sessions
       (id, workspace, owner, source_table, source_entry_id, goal_title, sprint_title, planned_minutes, status, started_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', now())
     RETURNING *`,
    [
      id,
      workspace,
      owner,
      (input.sourceTable ?? '').trim().slice(0, 80),
      input.sourceEntryId ?? null,
      (input.goalTitle ?? '').trim().slice(0, 120),
      input.sprintTitle.trim().slice(0, 200),
      mins
    ]
  );
  return mapSprintRow(rows[0]!);
}

/** Complete an active sprint (or 1-tap complete a candidate item) and optionally mark the source row Done! */
export async function completeMicroSprint(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    sprintId?: string | undefined;
    sourceEntryId?: string | undefined;
    sourceTable?: string | undefined;
    sprintTitle?: string | undefined;
    completedMinutes?: number | undefined;
    markSourceDone?: boolean | undefined;
  }
): Promise<{ session: ActiveMicroSprint; updatedSourceRow: boolean }> {
  await ensureMicroSprintTables(pool);
  let session: ActiveMicroSprint | null = null;

  if (input.sprintId) {
    const { rows } = await pool.query<Record<string, unknown>>(
      `UPDATE micro_sprint_sessions
          SET status = 'completed',
              completed_minutes = COALESCE($4, planned_minutes),
              completed_at = now()
        WHERE id = $1 AND workspace = $2 AND lower(owner) = lower($3)
        RETURNING *`,
      [input.sprintId, workspace, owner, input.completedMinutes ?? null]
    );
    if (rows[0]) session = mapSprintRow(rows[0]);
  }

  if (!session) {
    const id = randomUUID();
    const mins = Math.max(5, Math.min(180, Math.round(input.completedMinutes ?? 25)));
    const { rows } = await pool.query<Record<string, unknown>>(
      `INSERT INTO micro_sprint_sessions
         (id, workspace, owner, source_table, source_entry_id, goal_title, sprint_title, planned_minutes, completed_minutes, status, started_at, completed_at)
       VALUES ($1, $2, $3, $4, $5, '', $6, $7, $7, 'completed', now(), now())
       RETURNING *`,
      [
        id,
        workspace,
        owner,
        (input.sourceTable ?? '').trim(),
        input.sourceEntryId ?? null,
        (input.sprintTitle ?? 'Focused 25m Sprint').trim().slice(0, 200),
        mins
      ]
    );
    session = mapSprintRow(rows[0]!);
  }

  let updatedSourceRow = false;
  const targetEntryId = input.sourceEntryId ?? session.sourceEntryId;
  const targetTable = input.sourceTable || session.sourceTable;

  if (input.markSourceDone !== false && targetEntryId && targetTable) {
    const trackers = await listTrackers(pool, workspace, owner).catch(() => []);
    const tr = trackers.find(t => t.name.toLowerCase() === targetTable.toLowerCase());
    if (tr) {
      const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
      const rows = await selectTrackerEntries(pool, workspace, owner, tr.name, '1970-01-01T00:00:00.000Z', 80).catch(
        () => []
      );
      const stField = detectStatusField(contract, rows);
      if (stField) {
        const fDef = contract.fields.find(f => f.name === stField);
        const doneChoice =
          fDef?.choices?.find(c => /^(done|completed|complete|closed)$/i.test(c)) ?? 'Done';
        await correctEntry(pool, workspace, owner, targetEntryId, { [stField]: doneChoice }).catch(() => null);
        updatedSourceRow = true;
      }
    }
  }

  return { session, updatedSourceRow };
}

/** Break an intimidating open task into a tiny 10-minute starter micro-step on the same table and start it immediately! */
export async function splitIntoStarterSprint(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    tableName: string;
    originalTitle: string;
    parentGoal?: string | undefined;
    timeZone?: string | undefined;
  }
): Promise<ActiveMicroSprint> {
  const starterTitle = `10m Starter: First small step on "${input.originalTitle.slice(0, 90)}"`;
  const tz = input.timeZone || 'Asia/Kolkata';
  const localDate = new Date().toISOString().slice(0, 10);

  let createdEntryId: string | null = null;
  const trackers = await listTrackers(pool, workspace, owner).catch(() => []);
  const tr = trackers.find(t => t.name.toLowerCase() === input.tableName.trim().toLowerCase());
  if (tr) {
    const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
    const rows = await selectTrackerEntries(pool, workspace, owner, tr.name, '1970-01-01T00:00:00.000Z', 40).catch(
      () => []
    );
    const stField = detectStatusField(contract, rows);
    const textFields = contract.fields.filter(
      f => f.type === 'text' && f.name !== contract.timeField && f.name !== stField
    );
    const titleF = textFields[0]?.name;
    const parentF = textFields[1]?.name;
    const durF = contract.fields.find(f => f.type === 'duration' || f.type === 'number')?.name;

    if (titleF) {
      const vals: Record<string, unknown> = {
        [contract.timeField]: localDate,
        [titleF]: starterTitle,
        ...(parentF && input.parentGoal ? { [parentF]: input.parentGoal } : {}),
        ...(durF ? { [durF]: 10 } : {}),
        ...(stField ? { [stField]: 'Open' } : {})
      };
      const saved = await saveEntry(
        pool,
        workspace,
        owner,
        owner,
        tr.id,
        vals,
        new Date().toISOString(),
        tz,
        `sprint-split-${randomUUID()}`
      ).catch(() => null);
      if (saved) createdEntryId = saved.id;
    }
  }

  return startMicroSprint(pool, workspace, owner, {
    sprintTitle: starterTitle,
    goalTitle: input.parentGoal,
    sourceTable: input.tableName,
    sourceEntryId: createdEntryId,
    plannedMinutes: 10
  });
}
