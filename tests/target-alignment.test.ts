import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { saveProfile } from '../apps/health-web/src/profile-read.js';
import { saveGoal } from '../apps/health-web/src/table-goals.js';
import {
  applyTargetAlignmentProposal,
  collectWorkspaceTargetStatus,
  evaluateWorkspaceTargets
} from '../apps/health-web/src/target-alignment.js';
import { saveEntry, saveTracker, type TrackerField } from '../apps/health-web/src/trackers.js';

function createAlignmentMemoryPool() {
  const contracts: Array<{
    id: string;
    workspace: string;
    owner: string;
    name: string;
    version: number;
    timeField: string;
    fields: TrackerField[];
  }> = [];
  const entries: Array<{
    id: string;
    workspace: string;
    owner: string;
    writer: string;
    trackerId: string;
    version: number;
    occurredAt: Date;
    timeZone: string;
    values: Record<string, unknown>;
    retryKey: string;
  }> = [];
  const goals: Array<Record<string, unknown>> = [];
  const profiles = new Map<string, Record<string, unknown>>();

  const latestContractsFor = (ws: string, owner: string) => {
    const byName = new Map<string, (typeof contracts)[number]>();
    for (const row of contracts) {
      if (row.workspace !== ws || row.owner !== owner) continue;
      const key = row.name.toLowerCase();
      const prev = byName.get(key);
      if (!prev || row.version > prev.version) byName.set(key, row);
    }
    return [...byName.values()];
  };

  const pool = {
    entries,
    goals,
    profiles,
    async query(rawSql: string, params: unknown[] = []) {
      const sql = rawSql.replace(/\s+/g, ' ').trim();

      if (sql.includes('FROM personal_profile WHERE workspace')) {
        const val = profiles.get(String(params[0] ?? ''));
        return { rows: val ? [{ value: structuredClone(val) }] : [], rowCount: val ? 1 : 0 };
      }
      if (sql.includes('INSERT INTO personal_profile')) {
        const ws = String(params[0] ?? '');
        const val = typeof params[1] === 'string' ? JSON.parse(params[1]) : params[1];
        profiles.set(ws, structuredClone(val as Record<string, unknown>));
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM conversation_notes')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('INSERT INTO tracker_contracts')) {
        const [id, ws, owner, name, version, timeField, fieldsJson] = params;
        contracts.push({
          id: String(id),
          workspace: String(ws),
          owner: String(owner),
          name: String(name),
          version: Number(version),
          timeField: String(timeField),
          fields: JSON.parse(String(fieldsJson)) as TrackerField[]
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('SELECT DISTINCT ON (') && sql.includes('FROM tracker_contracts')) {
        const rows = latestContractsFor(String(params[0] ?? ''), String(params[1] ?? ''));
        return { rows: structuredClone(rows), rowCount: rows.length };
      }
      if (sql.startsWith('SELECT id, name, version FROM tracker_contracts')) {
        const rows = contracts.filter(c => c.workspace === params[0] && c.owner === params[1]);
        return { rows: structuredClone(rows), rowCount: rows.length };
      }
      if (sql.includes('FROM tracker_contracts WHERE id=$1')) {
        const found = contracts.find(c => c.id === params[0] && c.workspace === params[1] && c.owner === params[2]);
        return { rows: found ? [structuredClone(found)] : [], rowCount: found ? 1 : 0 };
      }
      if (sql.includes('FROM tracker_entries') && sql.includes('retry_key')) {
        const found = entries.find(e => e.workspace === params[0] && e.owner === params[1] && e.retryKey === params[2]);
        return { rows: found ? [{ id: found.id, values: structuredClone(found.values) }] : [], rowCount: found ? 1 : 0 };
      }
      if (sql.includes('INSERT INTO tracker_entries')) {
        const [id, ws, owner, writer, trackerId, version, occurredAt, timeZone, valuesJson, retryKey] = params;
        entries.push({
          id: String(id),
          workspace: String(ws),
          owner: String(owner),
          writer: String(writer),
          trackerId: String(trackerId),
          version: Number(version),
          occurredAt: new Date(String(occurredAt)),
          timeZone: String(timeZone),
          values: JSON.parse(String(valuesJson)) as Record<string, unknown>,
          retryKey: String(retryKey)
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM tracker_entries e JOIN tracker_contracts c')) {
        const [ws, owner, tableName, sinceIso, limitNum] = params;
        const sinceMs = Date.parse(String(sinceIso));
        const matchingIds = new Set(
          contracts
            .filter(c => c.workspace === ws && c.owner === owner && c.name.toLowerCase() === String(tableName).toLowerCase())
            .map(c => c.id)
        );
        const rows = entries
          .filter(e => e.workspace === ws && e.owner === owner && matchingIds.has(e.trackerId) && e.occurredAt.getTime() >= sinceMs)
          .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime())
          .slice(0, Number(limitNum || 350))
          .map(e => ({
            id: e.id,
            occurred_at: e.occurredAt,
            time_zone: e.timeZone,
            values: structuredClone(e.values),
            version: e.version
          }));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('FROM table_settings')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('INSERT INTO table_goals')) {
        const [
          id, ws, owner, tracker_id, field, formula, filter, group_by,
          comparator, value, value_high, period, window_days, end_date, measure, note, created_at
        ] = params;
        goals.push({
          id, workspace: ws, owner, tracker_id, field, formula,
          filter: filter ? JSON.parse(String(filter)) : null,
          group_by, comparator, value, value_high, period, window_days, end_date, measure, note, created_at
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('SELECT * FROM table_goals')) {
        const [ws, owner, familyIds] = params;
        const idSet = Array.isArray(familyIds) ? new Set(familyIds.map(String)) : null;
        const rows = goals.filter(g => g.workspace === ws && g.owner === owner && (!idSet || idSet.has(String(g.tracker_id))));
        return { rows: structuredClone(rows), rowCount: rows.length };
      }
      if (sql.startsWith('DELETE FROM table_goals')) {
        const [ws, owner, id] = params;
        const idx = goals.findIndex(g => g.workspace === ws && g.owner === owner && g.id === id);
        if (idx >= 0) {
          goals.splice(idx, 1);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    }
  };

  return pool as unknown as Pool & {
    entries: typeof entries;
    goals: typeof goals;
    profiles: typeof profiles;
  };
}

describe('generic target evaluation and objective-based alignment engine', () => {
  it('detects baseline drift on any numeric series, gates mutations behind explicit approval, and records an audit row in a decision table', async () => {
    const pool = createAlignmentMemoryPool();
    const ws = 'personal-reader';
    const owner = 'reader1';

    await saveProfile(pool, ws, {
      heightCm: null,
      age: 31,
      gender: null,
      goal: 'Aggressive daily study sprint',
      activity: 1.5,
      values: [{ name: 'dailyFocusBlocks', value: 6, unit: 'blocks' }]
    });

    const metricTracker = await saveTracker(pool, ws, owner, {
      name: 'Focus Score',
      timeField: 'on_date',
      fields: [
        { name: 'on_date', label: 'Date', type: 'date', required: true },
        { name: 'score', label: 'Focus index', type: 'number', unit: 'pts', required: true }
      ]
    });

    const decisionTracker = await saveTracker(pool, ws, owner, {
      name: 'Decision log',
      timeField: 'decided_on',
      fields: [
        { name: 'decided_on', label: 'Decided on', type: 'date', required: true },
        { name: 'decision', label: 'Decision', type: 'text', required: true },
        { name: 'before_state', label: 'Before', type: 'text', required: false },
        { name: 'after_state', label: 'After', type: 'text', required: false },
        { name: 'review_on', label: 'Review on', type: 'date', required: false },
        { name: 'status', label: 'Status', type: 'text', required: false },
        { name: 'evaluation_notes', label: 'Notes', type: 'text', required: false }
      ]
    });
    expect(decisionTracker.id).toBeTruthy();

    // Seed 6 days showing significant drift (100 pts -> 72 pts)
    const samples: Array<[string, number]> = [
      ['2026-12-01', 100],
      ['2026-12-05', 95],
      ['2026-12-14', 74],
      ['2026-12-16', 72],
      ['2026-12-18', 71],
      ['2026-12-19', 72]
    ];
    for (const [d, pts] of samples) {
      await saveEntry(pool, ws, owner, owner, metricTracker.id, { on_date: d, score: pts }, `${d}T09:00:00Z`, 'UTC', `seed-${d}`);
    }

    const initialGoal = await saveGoal(pool, {
      workspace: ws,
      owner,
      table: metricTracker.id,
      field: 'score',
      comparator: 'at-least',
      value: 95,
      period: 'day'
    });

    const status = await collectWorkspaceTargetStatus(pool, ws, owner, '2026-12-19');
    expect(status.activeGoalCount).toBe(1);
    expect(status.driftSignals.length).toBeGreaterThanOrEqual(1);
    expect(status.driftSignals[0]).toContain('Focus Score');

    let capturedSystemPrompt = '';
    const proposal = await evaluateWorkspaceTargets({
      pool,
      workspace: ws,
      owner,
      localDate: '2026-12-19',
      objective: 'Shift from sprint mode to sustainable maintenance',
      generate: async (messages) => {
        capturedSystemPrompt = messages[0]?.content ?? '';
        return {
          model: 'gemini-3.1-pro-preview',
          text: JSON.stringify({
            headline: 'Sustainable Maintenance Alignment',
            diagnosis: 'Observed 7-day focus index averaged 72.25 pts vs 95 pts sprint floor, causing persistent shortfall.',
            proposedGoalText: 'Sustainable daily focus maintenance (75-85 pts)',
            proposedActivity: null,
            changes: [
              {
                kind: 'update_goal',
                goalId: initialGoal.id,
                tableName: 'Focus Score',
                field: 'score',
                label: 'Focus index',
                unit: 'pts',
                period: 'day',
                comparator: 'between',
                value: 75,
                valueHigh: 85,
                reason: 'Set a realistic sustainable band with both floor and ceiling.'
              },
              {
                kind: 'update_profile_value',
                tableName: 'Profile',
                label: 'Daily Focus Blocks',
                profileValueName: 'dailyFocusBlocks',
                unit: 'blocks',
                value: 4,
                reason: 'Reduce daily focus blocks from 6 to 4 for maintenance.'
              }
            ],
            keptCount: 0,
            keptSummary: 'All active targets updated for maintenance.'
          })
        };
      }
    });

    // Prompt carries [HIGH_REASONING_TASK] marker for Pro routing
    expect(capturedSystemPrompt).toContain('[HIGH_REASONING_TASK]');
    expect(proposal.changes).toHaveLength(2);
    // Nothing mutated before explicit user approval!
    expect(pool.goals[0]?.value).toBe(95);
    expect(pool.entries.filter(e => e.trackerId === decisionTracker.id)).toHaveLength(0);

    // User approves
    const applied = await applyTargetAlignmentProposal({
      pool,
      workspace: ws,
      owner,
      proposalId: proposal.proposalId
    });

    expect(applied.appliedCount).toBe(2);
    expect(applied.profileUpdated).toBe(true);
    expect(applied.loggedDecisionRow).toBe(true);
    expect(pool.goals).toHaveLength(1);
    expect(pool.goals[0]?.comparator).toBe('between');
    expect(pool.goals[0]?.value).toBe(75);
    expect(pool.goals[0]?.value_high).toBe(85);

    const decisionRows = pool.entries.filter(e => e.trackerId === decisionTracker.id);
    expect(decisionRows).toHaveLength(1);
    expect(decisionRows[0]?.values.decision).toContain('Shift from sprint mode');
    expect(decisionRows[0]?.values.review_on).toBe('2027-01-09');
  });
});
