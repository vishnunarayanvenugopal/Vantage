import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { parseExpression } from './calculation-run.js';
import type { AdaptiveComposer } from './composer-agent.js';
import { trackerPageType } from './page-from-fields.js';
import { validatePageSpec, needsRegisteredCatalog, type PageSpec } from './page-spec.js';
import { proposeTableSettings, readTableSettings, saveTableSettings } from './table-settings.js';
import { listTrackers } from './trackers.js';

/** Check a saved page against the field types stored on its tables. */
async function validateSaved(pool: Pool, workspace: string, username: string, spec: unknown) {
  const trackers = await listTrackers(pool, workspace, username);
  const trackerFields = Object.fromEntries(trackers.map(tracker => [
    tracker.name.toLowerCase(),
    Object.fromEntries(tracker.fields.map(field => [field.name, trackerPageType(field.type)]))
  ]));
  return validatePageSpec(spec, { registered: needsRegisteredCatalog(spec), trackerFields });
}

/**
 * Personal-mode adaptive chat.
 *
 * The personal dashboard is release-pinned, so a composed page is saved as a
 * draft revision in `personal_layouts`, never as the active view. The server
 * holds the approved PageSpec and the browser only references a one-use plan
 * token, so a browser-supplied PageSpec can never be saved directly.
 */

export type PersonalChat = (request: string) => Promise<{ reply: string; model: string | null }>;

export type PendingPlan = { sessionKey: string; pageSpec: PageSpec; expiresAt: number };

const pendingPlans = new Map<string, PendingPlan>();
const planLifetimeMs = 120_000;

export function rememberPersonalPlan(sessionKey: string, pageSpec: PageSpec): string {
  for (const [token, plan] of pendingPlans) {
    if (plan.sessionKey === sessionKey || plan.expiresAt <= Date.now()) pendingPlans.delete(token);
  }
  const token = randomBytes(24).toString('hex');
  pendingPlans.set(token, { sessionKey, pageSpec, expiresAt: Date.now() + planLifetimeMs });
  return token;
}

export function takePersonalPlan(sessionKey: string, token: string): PageSpec | null {
  const plan = pendingPlans.get(token);
  if (!plan || plan.sessionKey !== sessionKey || plan.expiresAt <= Date.now()) return null;
  pendingPlans.delete(token);
  return plan.pageSpec;
}

export function personalChat(chat: PersonalChat | undefined, request: string) {
  if (chat) return chat(request);
  return Promise.resolve({
    reply: 'The conversational model is not configured. I can still compose a private dashboard from your own data when you ask for a chart, table, summary or logging form.',
    model: null
  });
}

export async function personalPlan(composer: AdaptiveComposer, request: unknown, registered = false) {
  return composer(request, { registered });
}

export type PersonalViewMeta = {
  name: string;
  revision: number;
  status: string;
};

export type PersonalView = PersonalViewMeta & { pageSpec: PageSpec };

export async function personalLatest(pool: Pool, workspace: string, username: string, name: string): Promise<PersonalView | null> {
  const { rows } = await pool.query(
    "SELECT revision, layout_name AS name, description AS page_spec, status FROM personal_layouts WHERE workspace=$1 AND username=$2 AND layout_name=$3 AND status IN ('draft','preview','active') ORDER BY revision DESC LIMIT 1",
    [workspace, username, name]
  );
  if (!rows[0]) return null;
  return {
    name: String(rows[0].name),
    revision: Number(rows[0].revision),
    status: String(rows[0].status),
    pageSpec: await validateSaved(pool, workspace, username, rows[0].page_spec)
  };
}

export async function personalList(
  pool: Pool, workspace: string, username: string,
  options: { includePageSpec?: boolean } = {}
): Promise<Array<PersonalViewMeta & { pageSpec?: PageSpec }>> {
  const { rows } = await pool.query(
    "SELECT DISTINCT ON (layout_name) revision, layout_name AS name, description AS page_spec, status FROM personal_layouts WHERE workspace=$1 AND username=$2 AND status IN ('draft','preview','active') ORDER BY layout_name, revision DESC",
    [workspace, username]
  );
  return Promise.all(rows.map(async row => {
    const meta: PersonalViewMeta = {
      name: String(row.name),
      revision: Number(row.revision),
      status: String(row.status)
    };
    if (!options.includePageSpec) return meta;
    return { ...meta, pageSpec: await validateSaved(pool, workspace, username, row.page_spec) };
  }));
}

export async function personalActive(pool: Pool, workspace: string, username: string): Promise<PersonalView | null> {
  const { rows } = await pool.query(
    `SELECT l.revision, l.layout_name AS name, l.description AS page_spec, l.status
       FROM personal_release r JOIN personal_layouts l ON l.revision = r.default_layout_revision
      WHERE r.workspace=$1 AND r.status='active' AND l.workspace=$1 AND l.username=$2
        AND l.status IN ('draft','preview','active') LIMIT 1`,
    [workspace, username]
  );
  if (!rows[0]) return null;
  return {
    name: String(rows[0].name), revision: Number(rows[0].revision),
    status: String(rows[0].status), pageSpec: await validateSaved(pool, workspace, username, rows[0].page_spec)
  };
}

/** Select a saved owner view, or revision zero for the standard dashboard. */
export async function personalActivate(pool: Pool, workspace: string, username: string, revision: number) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const release = await client.query(
      "SELECT id, default_layout_revision FROM personal_release WHERE workspace=$1 AND status='active' FOR UPDATE",
      [workspace]
    );
    if (release.rowCount !== 1) throw new Error('The active personal release is unavailable.');
    if (revision !== 0) {
      const saved = await client.query(
        "SELECT description FROM personal_layouts WHERE revision=$1 AND workspace=$2 AND username=$3 AND status IN ('draft','preview','active')",
        [revision, workspace, username]
      );
      if (saved.rowCount !== 1) throw new Error('This saved view is unavailable for your account.');
      await validateSaved(pool, workspace, username, saved.rows[0]!.description);
    }
    const previousRevision = Number(release.rows[0]!.default_layout_revision);
    await client.query('UPDATE personal_release SET default_layout_revision=$1 WHERE id=$2 AND workspace=$3',
      [revision, release.rows[0]!.id, workspace]);
    await client.query('COMMIT');
    return { revision, previousRevision };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally { client.release(); }
}

export type SaveResult =
  | { ok: true; revision: number; pageSpec: PageSpec }
  | { ok: false; conflict: true; revision: number };

export async function personalSave(
  pool: Pool,
  input: { workspace: string; username: string; name: string; pageSpec: PageSpec; expectedRevision: number }
): Promise<SaveResult> {
  const pageSpec = await validateSaved(pool, input.workspace, input.username, input.pageSpec);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const latest = await client.query(
      "SELECT COALESCE(MAX(revision),0)::int AS revision FROM personal_layouts WHERE workspace=$1 AND username=$2 AND layout_name=$3 AND status IN ('draft','preview','active')",
      [input.workspace, input.username, input.name]
    );
    const current = Number(latest.rows[0]?.revision ?? 0);
    if (current !== input.expectedRevision) {
      await client.query('ROLLBACK');
      return { ok: false, conflict: true, revision: current };
    }
    const release = await client.query(
      "SELECT id FROM personal_release WHERE workspace=$1 AND status='active' LIMIT 1",
      [input.workspace]
    );
    const inserted = await client.query(
      "INSERT INTO personal_layouts (workspace,username,description,layout_name,status,release_id) VALUES ($1,$2,$3,$4,'draft',$5) RETURNING revision",
      [input.workspace, input.username, JSON.stringify(pageSpec), input.name, release.rows[0]?.id ?? null]
    );
    await client.query('COMMIT');
    return { ok: true, revision: Number(inserted.rows[0]!.revision), pageSpec };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function personalDeleteView(
  pool: Pool,
  input: { workspace: string; username: string; name: string }
): Promise<{ ok: true; activeRevision: number }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const removed = await client.query(
      "UPDATE personal_layouts SET status='superseded' WHERE workspace=$1 AND username=$2 AND layout_name=$3 AND status IN ('draft','preview','active') RETURNING revision",
      [input.workspace, input.username, input.name]
    );
    const removedRevs = new Set(removed.rows.map(row => Number(row.revision)));
    const rel = await client.query(
      "SELECT id, default_layout_revision FROM personal_release WHERE workspace=$1 AND status='active' FOR UPDATE",
      [input.workspace]
    );
    let activeRevision = Number(rel.rows[0]?.default_layout_revision ?? 0);
    if (rel.rows[0] && removedRevs.has(activeRevision)) {
      const next = await client.query(
        "SELECT revision FROM personal_layouts WHERE workspace=$1 AND username=$2 AND status IN ('draft','preview','active') ORDER BY revision DESC LIMIT 1",
        [input.workspace, input.username]
      );
      activeRevision = Number(next.rows[0]?.revision ?? 0);
      await client.query(
        'UPDATE personal_release SET default_layout_revision=$1 WHERE id=$2 AND workspace=$3',
        [activeRevision, rel.rows[0].id, input.workspace]
      );
    }
    await client.query('COMMIT');
    return { ok: true, activeRevision };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export type UndoResult =
  | { ok: true; revision: number; pageSpec: PageSpec; status: string }
  | { ok: false; reason: string };

export async function personalUndo(
  pool: Pool,
  input: { workspace: string; username: string; name: string }
): Promise<UndoResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      "SELECT revision, description, status FROM personal_layouts WHERE workspace=$1 AND username=$2 AND layout_name=$3 AND status IN ('draft','preview','active') ORDER BY revision DESC LIMIT 2",
      [input.workspace, input.username, input.name]
    );
    if (rows.length < 2) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'There is no earlier revision to restore.' };
    }
    const [latest, previous] = rows as [{ revision: string; status: string }, { revision: string; description: unknown; status: string }];
    if (latest.status !== 'draft') {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'The latest revision is not a draft.' };
    }
    await client.query("UPDATE personal_layouts SET status='superseded' WHERE revision=$1", [latest.revision]);
    await client.query(
      "UPDATE personal_release SET default_layout_revision=$1 WHERE workspace=$2 AND status='active' AND default_layout_revision=$3",
      [previous.revision, input.workspace, latest.revision]
    );
    await client.query('COMMIT');
    return {
      ok: true,
      revision: Number(previous.revision),
      pageSpec: await validateSaved(pool, input.workspace, input.username, previous.description),
      status: previous.status
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export type LayoutEdit = { id: string; title?: string; text?: string; row?: number; x?: number; y?: number; w?: number };
export type LayoutAdd = { lego: string; title: string; table: string; line: string };
const addableLegos = new Set(['ui.line-chart@1', 'ui.bar-chart@1', 'ui.area@1', 'ui.kpi@1']);

/** Update titles, text, and row order on one saved revision. Cards are not added or removed. */
export async function personalReviseLayout(
  pool: Pool,
  input: { workspace: string; username: string; revision: number; components: LayoutEdit[]; add?: LayoutAdd[]; remove?: string[] }
): Promise<{ revision: number; pageSpec: PageSpec }> {
  const { rows } = await pool.query(
    "SELECT description FROM personal_layouts WHERE revision=$1 AND workspace=$2 AND username=$3 AND status IN ('draft','preview','active')",
    [input.revision, input.workspace, input.username]
  );
  if (rows.length !== 1) throw new Error('This saved view is unavailable for your account.');
  const pageSpec = await validateSaved(pool, input.workspace, input.username, rows[0]!.description);
  for (const edit of input.components) {
    const component = pageSpec.components.find(item => item.id === edit.id);
    if (!component) continue;
    if (typeof edit.title === 'string') {
      const title = edit.title.trim();
      if (edit.title.length > 80) throw new Error('A card title can be at most 80 characters.');
      if (title.length > 0) component.title = title;
    }
    if (typeof edit.text === 'string') {
      if (edit.text.length > 200) throw new Error('Card text can be at most 200 characters.');
      component.text = edit.text;
    }
    if (typeof edit.row === 'number' && Number.isInteger(edit.row)) {
      component.placement = { ...component.placement, row: edit.row };
    }
    if (typeof edit.x === 'number' && typeof edit.y === 'number') {
      component.placement = {
        ...component.placement,
        x: Math.max(0, Math.min(100, Math.round(edit.x))),
        y: Math.max(0, Math.min(400, Math.round(edit.y))),
        ...(typeof edit.w === 'number' ? { w: Math.max(20, Math.min(100, Math.round(edit.w))) } : {})
      };
    }
  }
  if (input.remove?.length) {
    const gone = new Set(input.remove);
    pageSpec.components = pageSpec.components.filter(item => !gone.has(item.id));
  }
  for (const add of input.add ?? []) {
    if (!addableLegos.has(add.lego)) throw new Error('That drawing is not available.');
    const title = add.title.trim();
    const table = add.table.trim();
    const line = add.line.trim();
    if (!title || !table || !line) throw new Error('A new card needs a title, a table, and a line.');
    if (pageSpec.components.length >= 24 || pageSpec.queries.length >= 24) throw new Error('This page is full.');
    const id = `s${pageSpec.queries.length}`;
    pageSpec.queries.push({
      id, source: 'tables.series@1',
      params: { name: table, days: 90, request: JSON.stringify({ name: line }) }
    });
    const row = pageSpec.components.reduce((max, item) => Math.max(max, Number(item.placement?.row) || 0), 0) + 1;
    const number = add.lego === 'ui.kpi@1';
    pageSpec.components.push({
      id: `line-${id}`, lego: add.lego, title, query: id, unit: '',
      ...(number
        ? { valueField: 'value', aggregation: 'latest' }
        : { xField: 'localDate', yField: 'value' }),
      placement: { row, column: 1, span: number ? 4 : 6, mobileSpan: 12 }
    });
  }
  if (!pageSpec.components.length) throw new Error('A page needs at least one card.');
  const checked = await validateSaved(pool, input.workspace, input.username, pageSpec);
  const updated = await pool.query(
    "UPDATE personal_layouts SET description=$1::jsonb WHERE revision=$2 AND workspace=$3 AND username=$4 AND status IN ('draft','preview','active')",
    [JSON.stringify(checked), input.revision, input.workspace, input.username]
  );
  if (updated.rowCount !== 1) throw new Error('This saved view is unavailable for your account.');
  return { revision: input.revision, pageSpec: checked };
}

/** Replace one calculation expression. Its name, unit, and inputs stay as stored. */
export async function personalReviseFormula(
  pool: Pool,
  input: { workspace: string; username: string; table: string; name: string; expression: string }
): Promise<{ name: string }> {
  const trackers = await listTrackers(pool, input.workspace, input.username);
  const tracker = trackers.find(item => item.name === input.table);
  if (!tracker) throw new Error('That table is not here.');
  const settings = await readTableSettings(pool, input.workspace, input.username, tracker.id);
  const calculation = settings.calculations.find(item => item.name === input.name);
  if (!calculation) throw new Error('That calculation is not on this table.');
  const parsed = parseExpression(input.expression, Object.keys(calculation.inputs));
  if (!parsed.ok) throw new Error(parsed.error);
  const proposed = {
    ...settings,
    calculations: settings.calculations.map(item => {
      if (item.name !== calculation.name) return item;
      return { ...item, expression: input.expression };
    })
  };
  const proposal = await proposeTableSettings(pool, input.workspace, input.username, tracker.id, proposed);
  if (!proposal.ok) throw new Error(proposal.problems.join(' '));
  await saveTableSettings(pool, input.workspace, input.username, tracker.id, proposal.record);
  return { name: calculation.name };
}

/** Read one stored calculation so the dashboard can show its expression and input names. */
export async function personalReadCalculation(
  pool: Pool,
  input: { workspace: string; username: string; table: string; name: string }
): Promise<{ name: string; expression: string; unit: string; inputNames: string[] }> {
  const trackers = await listTrackers(pool, input.workspace, input.username);
  const tracker = trackers.find(item => item.name === input.table);
  if (!tracker) throw new Error('That table is not here.');
  const settings = await readTableSettings(pool, input.workspace, input.username, tracker.id);
  const calculation = settings.calculations.find(item => item.name === input.name);
  if (!calculation) throw new Error('That calculation is not on this table.');
  return {
    name: calculation.name,
    expression: calculation.expression,
    unit: calculation.unit,
    inputNames: Object.keys(calculation.inputs)
  };
}
