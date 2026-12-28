import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { getMicroSprintOverview } from './micro-sprint.js';
import { dispatchNotificationToChannels } from './reminder-notifications.js';
import { selectTrackerEntries } from './store-adapter.js';
import { evaluateGoal, listGoals, resolveEffectiveGoals, tableGoal, type TableGoal } from './table-goals.js';
import type { TableRow } from './table-query.js';
import { listTrackers, trackerContract } from './trackers.js';

/**
 * Generic Daily Behavioural Analysis, Self-Mastery & Wisdom Mentor Engine.
 * Observes real behavioural shapes across all stored tables — consistency anchors,
 * say-do alignment gaps on open projects, bounce-back speed after off-target days,
 * and recent qualitative reflections — to guide the person steadily toward practical wisdom.
 * Code knows shapes; data knows subjects.
 */

export type BehaviouralSignals = {
  anchorTables: Array<{ tableName: string; activeDays7: number }>;
  stalledCommitments: Array<{ title: string; parentGoal: string; daysStalled: number }>;
  goalsMetToday: number;
  goalsTotalToday: number;
  adherencePct7d: number;
  bounceBackEvents14d: number;
  completedSprints7d: number;
  completedSprintMinutes7d: number;
  recentQualitativeNotes: string[];
};

export type WisdomReflection = {
  id: string;
  localDate: string;
  theme: string;
  signals: BehaviouralSignals;
  observation: string;
  wisdomPrinciple: string;
  reflectionQuestion: string;
  microExperiment: string;
  feedback: string | null;
  userReflection: string | null;
  createdAt: string;
};

export type WisdomGeneratorFn = (
  prompt: string
) => Promise<string | { text: string }>;

const checkedPools = new WeakSet<Pool>();

function round1(n: number): number {
  return Math.round((n + Number.EPSILON) * 10) / 10;
}

export async function ensureWisdomTable(pool: Pool): Promise<void> {
  if (checkedPools.has(pool)) return;
  try {
    await pool.query('SELECT 1 FROM wisdom_reflections LIMIT 0');
    checkedPools.add(pool);
    return;
  } catch {
    // Fallback for local test pools
  }
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS wisdom_reflections (
        id uuid PRIMARY KEY,
        workspace text NOT NULL,
        owner text NOT NULL,
        local_date text NOT NULL,
        theme text NOT NULL,
        signals jsonb NOT NULL DEFAULT '{}'::jsonb,
        observation text NOT NULL,
        wisdom_principle text NOT NULL,
        reflection_question text NOT NULL,
        micro_experiment text NOT NULL,
        feedback text,
        user_reflection text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE (workspace, owner, local_date)
      );
    `);
    checkedPools.add(pool);
  } catch {
    // Relies on 044 migration
  }
}

function mapWisdomRow(row: Record<string, unknown>): WisdomReflection {
  const sig =
    row.signals && typeof row.signals === 'object' && !Array.isArray(row.signals)
      ? (row.signals as BehaviouralSignals)
      : {
          anchorTables: [],
          stalledCommitments: [],
          goalsMetToday: 0,
          goalsTotalToday: 0,
          adherencePct7d: 0,
          bounceBackEvents14d: 0,
          completedSprints7d: 0,
          completedSprintMinutes7d: 0,
          recentQualitativeNotes: []
        };
  return {
    id: String(row.id),
    localDate: String(row.local_date ?? ''),
    theme: String(row.theme ?? ''),
    signals: sig,
    observation: String(row.observation ?? ''),
    wisdomPrinciple: String(row.wisdom_principle ?? ''),
    reflectionQuestion: String(row.reflection_question ?? ''),
    microExperiment: String(row.micro_experiment ?? ''),
    feedback: typeof row.feedback === 'string' && row.feedback ? row.feedback : null,
    userReflection: typeof row.user_reflection === 'string' && row.user_reflection ? row.user_reflection : null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? '')
  };
}

function shiftIsoDay(isoDay: string, delta: number): string {
  const ms = Date.parse(`${isoDay.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(ms)) return isoDay.slice(0, 10);
  return new Date(ms + delta * 86_400_000).toISOString().slice(0, 10);
}

export async function extractBehaviouralSignals(
  pool: Pool,
  workspace: string,
  owner: string,
  localDate: string
): Promise<BehaviouralSignals> {
  const [trackers, sprints] = await Promise.all([
    listTrackers(pool, workspace, owner),
    getMicroSprintOverview(pool, workspace, owner, localDate).catch(() => null)
  ]);

  const last7Set = new Set(Array.from({ length: 7 }, (_, i) => shiftIsoDay(localDate, -i)));
  const last14Days = Array.from({ length: 14 }, (_, i) => shiftIsoDay(localDate, -(13 - i)));

  const anchorTables: Array<{ tableName: string; activeDays7: number }> = [];
  const recentQualitativeNotes: string[] = [];
  let goalsMetToday = 0;
  let goalsTotalToday = 0;
  let totalGoalDayChecks7 = 0;
  let metGoalDayChecks7 = 0;
  let bounceBackEvents14d = 0;

  for (const tr of trackers) {
    const contract = trackerContract.parse({ name: tr.name, timeField: tr.timeField, fields: tr.fields });
    const stored = await selectTrackerEntries(pool, workspace, owner, tr.name, '1970-01-01T00:00:00.000Z', 160).catch(
      () => []
    );
    if (!stored.length) continue;

    const daysPresent7 = new Set<string>();
    for (const r of stored) {
      const d = String(r.values?.[contract.timeField] ?? '').slice(0, 10);
      if (last7Set.has(d)) daysPresent7.add(d);
    }
    if (daysPresent7.size >= 4) {
      anchorTables.push({ tableName: tr.name, activeDays7: daysPresent7.size });
    }

    // Qualitative reflection/note shape: tables with >=2 text fields and <=1 numeric rating/intensity field
    const textCols = contract.fields.filter(f => f.type === 'text' && f.name !== contract.timeField);
    const numCols = contract.fields.filter(
      f => ['number', 'count', 'money', 'percent'].includes(f.type) && f.name !== contract.timeField
    );
    if (textCols.length >= 2 && numCols.length <= 1) {
      for (const r of stored.slice(0, 3)) {
        const d = String(r.values?.[contract.timeField] ?? '').slice(0, 10);
        if (d >= shiftIsoDay(localDate, -14)) {
          const snippet = textCols
            .map(tc => String(r.values?.[tc.name] ?? '').trim())
            .filter(Boolean)
            .join(' — ');
          if (snippet && recentQualitativeNotes.length < 4) {
            recentQualitativeNotes.push(`${tr.name} (${d}): ${snippet.slice(0, 140)}`);
          }
        }
      }
    }

    const storedGoals = await listGoals(pool, workspace, owner, tr.id).catch(() => [] as TableGoal[]);
    const dayGoals = resolveEffectiveGoals(storedGoals, contract).filter(g => Boolean(g.field) && g.period === 'day');
    if (!dayGoals.length) continue;

    const tableRows: TableRow[] = stored.map(e => ({
      id: e.id,
      at: e.occurredAt instanceof Date ? e.occurredAt.toISOString() : String(e.occurredAt),
      values: e.values
    }));

    for (const g of dayGoals.slice(0, 5)) {
      const parsed = tableGoal.safeParse({
        ...g,
        id: (g as { id?: string }).id ?? '00000000-0000-4000-8000-000000000001',
        workspace,
        owner,
        table: tr.id,
        createdAt: `${localDate}T00:00:00.000Z`
      });
      if (!parsed.success) continue;

      const todayEv = evaluateGoal(contract, tableRows, parsed.data, localDate);
      if (todayEv.actual !== null) {
        goalsTotalToday += 1;
        if (todayEv.relation === 'met' || todayEv.relation === 'inside') goalsMetToday += 1;
      }

      let prevMissed = false;
      for (const day of last14Days) {
        const ev = evaluateGoal(contract, tableRows, parsed.data, day);
        if (ev.actual === null) continue;
        const ok = ev.relation === 'met' || ev.relation === 'inside';
        if (last7Set.has(day)) {
          totalGoalDayChecks7 += 1;
          if (ok) metGoalDayChecks7 += 1;
        }
        if (prevMissed && ok) {
          bounceBackEvents14d += 1;
        }
        prevMissed = !ok;
      }
    }
  }

  anchorTables.sort((a, b) => b.activeDays7 - a.activeDays7);
  const adherencePct7d =
    totalGoalDayChecks7 > 0 ? round1((metGoalDayChecks7 / totalGoalDayChecks7) * 100) : 0;

  return {
    anchorTables: anchorTables.slice(0, 5),
    stalledCommitments: (sprints?.candidates ?? [])
      .filter(c => c.daysStalled >= 5)
      .slice(0, 4)
      .map(c => ({ title: c.title, parentGoal: c.parentGoal || c.tableName, daysStalled: c.daysStalled })),
    goalsMetToday,
    goalsTotalToday,
    adherencePct7d,
    bounceBackEvents14d,
    completedSprints7d: sprints?.weeklyCompletedSprints ?? 0,
    completedSprintMinutes7d: sprints?.weeklyCompletedMinutes ?? 0,
    recentQualitativeNotes
  };
}

const DETERMINISTIC_WISDOM_ARCHETYPES: ReadonlyArray<{
  id: string;
  theme: string;
  selectWhen: (s: BehaviouralSignals) => number;
  build: (s: BehaviouralSignals) => {
    observation: string;
    wisdomPrinciple: string;
    reflectionQuestion: string;
    microExperiment: string;
  };
}> = [
  {
    id: 'bridge_anchor_discipline',
    theme: 'Transferring Your Anchor Discipline',
    selectWhen: s => (s.anchorTables.length > 0 && s.stalledCommitments.length > 0 && s.completedSprints7d === 0 ? 100 : 30),
    build: s => {
      const topAnchor = s.anchorTables[0]?.tableName ?? 'your daily tracking';
      const topStall = s.stalledCommitments[0];
      return {
        observation: `You showed up ${s.anchorTables[0]?.activeDays7 ?? 6}/7 days on ${topAnchor}, proving you already possess strong daily discipline — while "${topStall?.title ?? 'your open project step'}" (${topStall?.parentGoal ?? 'open goal'}) has waited ${topStall?.daysStalled ?? 7} days for a small starting window.`,
        wisdomPrinciple: 'Discipline is not a personality trait you lack in one area; it is an environment loop. Whatever has a tiny, non-negotiable daily trigger moves; whatever waits for "free hours" stalls.',
        reflectionQuestion: 'What mental story makes that stalled first step feel heavier than it really is if you only had to touch it for 15 minutes?',
        microExperiment: `Attach one 15-minute sprint on "${topStall?.title ?? 'your top open action'}" immediately after an existing daily anchor tomorrow — stop at 15 minutes even if unfinished.`
      };
    }
  },
  {
    id: 'calm_bounce_back',
    theme: 'Equanimity & The Next-Choice Bounce-Back',
    selectWhen: s => (s.bounceBackEvents14d >= 2 ? 90 : 40),
    build: s => ({
      observation: `Over the last two weeks, you had ${s.bounceBackEvents14d} clean next-day recoveries right after off-target days, holding ${s.adherencePct7d}% 7-day goal alignment.`,
      wisdomPrinciple: 'Mastery is never an unbroken line; it is shrinking the latency between a deviation and a calm return to baseline — without self-judgment or over-correction.',
      reflectionQuestion: 'Notice the difference in your mind when you treat an off-plan moment as data versus as a personal failure — where can you drop unnecessary inner friction today?',
      microExperiment: 'The next time any plan slips slightly today or tomorrow, pause for one slow breath and execute the very next scheduled habit at normal size — zero punishment, zero delay.'
    })
  },
  {
    id: 'quiet_compounding',
    theme: 'Loving the Plateau Where Compounding Happens',
    selectWhen: s => (s.adherencePct7d >= 70 ? 85 : 50),
    build: s => ({
      observation: `Your 7-day consistency across tracked targets sits at ${s.adherencePct7d}% (${s.goalsMetToday}/${s.goalsTotalToday} on target today${s.completedSprints7d > 0 ? `, plus ${s.completedSprintMinutes7d} focused sprint minutes` : ''}).`,
      wisdomPrinciple: 'The mind craves dramatic daily proof, while real transformation works like subterranean roots — invisible for days, then unmistakable across quarters.',
      reflectionQuestion: 'If your current daily rhythm were repeated calmly for 300 days, which part of your life would thank you most — and which single habit feels slightly unsustainable?',
      microExperiment: 'Before sleep tonight, write one sentence acknowledging one quiet promise you kept to yourself today before looking at any gap.'
    })
  },
  {
    id: 'emotional_observer',
    theme: 'Standing One Step Behind Reactive Impulse',
    selectWhen: s => (s.recentQualitativeNotes.length > 0 ? 88 : 45),
    build: s => ({
      observation: `You paused to observe your internal context recently (${s.recentQualitativeNotes[0] ?? 'capturing honest reflection alongside numbers'}) while maintaining ${s.anchorTables.length} active daily routines.`,
      wisdomPrinciple: 'Between fatigue or delay and your reaction sits a quiet space: when you name a state plainly without dramatizing it, it loses its power to derail your day.',
      reflectionQuestion: 'What recurring external delay or minor frustration tends to drain your mental energy fastest, and how would a wiser version of you respond to it in 5 seconds?',
      microExperiment: 'Catch one moment of irritation or fatigue tomorrow, label it silently in three neutral words ("body feels tired" or "schedule shifted slightly"), and choose one calm next action.'
    })
  }
];

export async function generateOrReadDailyWisdom(
  pool: Pool,
  workspace: string,
  owner: string,
  localDate: string,
  options?: {
    forceRefresh?: boolean | undefined;
    generateFn?: WisdomGeneratorFn | undefined;
  }
): Promise<WisdomReflection> {
  await ensureWisdomTable(pool);

  if (!options?.forceRefresh) {
    const existing = await pool.query<Record<string, unknown>>(
      `SELECT * FROM wisdom_reflections
        WHERE workspace = $1 AND lower(owner) = lower($2) AND local_date = $3
        LIMIT 1`,
      [workspace, owner, localDate]
    );
    if (existing.rows[0]) {
      return mapWisdomRow(existing.rows[0]);
    }
  }

  const [signals, recentRows] = await Promise.all([
    extractBehaviouralSignals(pool, workspace, owner, localDate),
    pool.query<Record<string, unknown>>(
      `SELECT theme, feedback, user_reflection, local_date
         FROM wisdom_reflections
        WHERE workspace = $1 AND lower(owner) = lower($2)
        ORDER BY local_date DESC
        LIMIT 6`,
      [workspace, owner]
    )
  ]);

  const recentThemes = new Set(recentRows.rows.map(r => String(r.theme ?? '').trim()));

  // Pick best deterministic archetype not repeated in the last 3 days as baseline / fallback
  const ranked = [...DETERMINISTIC_WISDOM_ARCHETYPES].sort((a, b) => {
    const penA = recentThemes.has(a.theme) ? -45 : 0;
    const penB = recentThemes.has(b.theme) ? -45 : 0;
    return b.selectWhen(signals) + penB - (a.selectWhen(signals) + penA);
  });
  const chosenArch = ranked[0] ?? DETERMINISTIC_WISDOM_ARCHETYPES[0]!;
  let built = {
    theme: chosenArch.theme,
    ...chosenArch.build(signals)
  };

  // Optional LLM enrichment when generator is passed (builds a progressive personal wisdom arc)
  if (options?.generateFn) {
    try {
      const priorContext = recentRows.rows
        .map(
          r =>
            `- ${String(r.local_date)}: Theme="${String(r.theme)}"${r.feedback ? ` [feedback: ${String(r.feedback)}]` : ''}${
              r.user_reflection ? ` [person reflected: "${String(r.user_reflection).slice(0, 120)}"]` : ''
            }`
        )
        .join('\n');
      const prompt = [
        'You are a calm, perceptive personal wisdom mentor and behavioural analyst.',
        'Analyze the person’s objective 14-day behavioural signals below and return strict JSON:',
        '{"theme": string, "observation": string, "wisdomPrinciple": string, "reflectionQuestion": string, "microExperiment": string}',
        'Rules:',
        '- Ground "observation" in their actual signals (anchor consistency, say-do gaps on stalled actions, bounce-back resilience, qualitative notes) in 1–2 warm, honest sentences.',
        '- "wisdomPrinciple": 1–2 sentences of deep, practical life wisdom (Stoic clarity + behavioural mastery, zero clichés or preachiness).',
        '- "reflectionQuestion": 1 concise self-inquiry question that builds self-awareness.',
        '- "microExperiment": 1 tiny, concrete 5–20 minute behavioural experiment for the next 24 hours.',
        '- Do not repeat recent themes listed below.',
        `Signals JSON: ${JSON.stringify(signals)}`,
        priorContext ? `Recent reflections:\n${priorContext}` : ''
      ]
        .filter(Boolean)
        .join('\n\n');

      const rawOut = await options.generateFn(prompt);
      const txt = (typeof rawOut === 'string' ? rawOut : rawOut.text)
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '');
      const parsed = JSON.parse(txt) as Record<string, unknown>;
      if (
        typeof parsed.theme === 'string' &&
        typeof parsed.observation === 'string' &&
        typeof parsed.wisdomPrinciple === 'string' &&
        typeof parsed.reflectionQuestion === 'string' &&
        typeof parsed.microExperiment === 'string'
      ) {
        built = {
          theme: parsed.theme.trim().slice(0, 100),
          observation: parsed.observation.trim().slice(0, 420),
          wisdomPrinciple: parsed.wisdomPrinciple.trim().slice(0, 360),
          reflectionQuestion: parsed.reflectionQuestion.trim().slice(0, 280),
          microExperiment: parsed.microExperiment.trim().slice(0, 280)
        };
      }
    } catch {
      // Deterministic wisdom mentor fallback already prepared
    }
  }

  const id = randomUUID();
  const { rows } = await pool.query<Record<string, unknown>>(
    `INSERT INTO wisdom_reflections
       (id, workspace, owner, local_date, theme, signals, observation, wisdom_principle, reflection_question, micro_experiment, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, now())
     ON CONFLICT (workspace, owner, local_date) DO UPDATE SET
       theme = EXCLUDED.theme,
       signals = EXCLUDED.signals,
       observation = EXCLUDED.observation,
       wisdom_principle = EXCLUDED.wisdom_principle,
       reflection_question = EXCLUDED.reflection_question,
       micro_experiment = EXCLUDED.micro_experiment,
       updated_at = now()
     RETURNING *`,
    [
      id,
      workspace,
      owner,
      localDate,
      built.theme,
      JSON.stringify(signals),
      built.observation,
      built.wisdomPrinciple,
      built.reflectionQuestion,
      built.microExperiment
    ]
  );

  return mapWisdomRow(rows[0]!);
}

export async function recordWisdomFeedback(
  pool: Pool,
  workspace: string,
  owner: string,
  input: {
    id: string;
    feedback?: string | undefined;
    userReflection?: string | undefined;
  }
): Promise<WisdomReflection | null> {
  await ensureWisdomTable(pool);
  const { rows } = await pool.query<Record<string, unknown>>(
    `UPDATE wisdom_reflections
        SET feedback = COALESCE($4, feedback),
            user_reflection = COALESCE($5, user_reflection),
            updated_at = now()
      WHERE id = $1 AND workspace = $2 AND lower(owner) = lower($3)
      RETURNING *`,
    [
      input.id,
      workspace,
      owner,
      input.feedback ? input.feedback.trim().slice(0, 40) : null,
      input.userReflection ? input.userReflection.trim().slice(0, 1000) : null
    ]
  );
  return rows[0] ? mapWisdomRow(rows[0]) : null;
}

export async function listRecentWisdomReflections(
  pool: Pool,
  workspace: string,
  owner: string,
  limit = 10
): Promise<WisdomReflection[]> {
  await ensureWisdomTable(pool);
  const { rows } = await pool.query<Record<string, unknown>>(
    `SELECT * FROM wisdom_reflections
      WHERE workspace = $1 AND lower(owner) = lower($2)
      ORDER BY local_date DESC
      LIMIT $3`,
    [workspace, owner, Math.max(1, Math.min(30, limit))]
  );
  return rows.map(mapWisdomRow);
}

export async function sendDailyWisdomNotification(
  pool: Pool,
  workspace: string,
  owner: string,
  localDate: string,
  options?: { generateFn?: WisdomGeneratorFn | undefined; fetchImpl?: typeof fetch | undefined }
): Promise<WisdomReflection> {
  const reflection = await generateOrReadDailyWisdom(pool, workspace, owner, localDate, {
    generateFn: options?.generateFn
  });
  const body = [
    `🪞 ${reflection.observation}`,
    `🧭 Principle: ${reflection.wisdomPrinciple}`,
    `❓ Reflect: ${reflection.reflectionQuestion}`,
    `🌱 Tomorrow's 15m Experiment: ${reflection.microExperiment}`
  ].join('\n\n');

  await dispatchNotificationToChannels(
    pool,
    workspace,
    owner,
    {
      kind: 'wisdom_reflection',
      title: `Daily Wisdom · ${reflection.theme}`,
      body,
      visualPayload: {
        wisdomId: reflection.id,
        localDate: reflection.localDate,
        theme: reflection.theme,
        observation: reflection.observation,
        wisdomPrinciple: reflection.wisdomPrinciple,
        reflectionQuestion: reflection.reflectionQuestion,
        microExperiment: reflection.microExperiment
      }
    },
    null,
    options?.fetchImpl ?? fetch
  );
  return reflection;
}
