/**
 * A2UI v1.0 surface renderer for Vantage (catalog: vantage.a2ui@1).
 *
 * The server sends a flat adjacency list of catalog components plus a data model.
 * This renderer draws only catalog components (never HTML from the agent), keeps a
 * local reactive data model bound by RFC 6901 JSON pointers, and turns button taps
 * into structured `userAction` calls. It names no subject, table, or field.
 */

const MASS_OR_VOLUME = {
  g: ['mass', 1], gm: ['mass', 1], gram: ['mass', 1], grams: ['mass', 1],
  kg: ['mass', 1000], mg: ['mass', 0.001], oz: ['mass', 28.3495], lb: ['mass', 453.592],
  ml: ['vol', 1], l: ['vol', 1000], liter: ['vol', 1000], litre: ['vol', 1000],
  tsp: ['vol', 5], tbsp: ['vol', 15], cup: ['vol', 240]
};

export function readPointer(model, pointer) {
  if (!pointer || pointer === '/') return model;
  let cursor = model;
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (cursor == null || typeof cursor !== 'object') return undefined;
    cursor = cursor[key];
  }
  return cursor;
}

export function writePointer(model, pointer, value) {
  const segments = pointer.slice(1).split('/').map(raw => raw.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cursor = model;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const key = segments[index];
    if (cursor[key] == null || typeof cursor[key] !== 'object') cursor[key] = {};
    cursor = cursor[key];
  }
  cursor[segments.at(-1)] = value;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function show(value) {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'number') return String(Math.round(value * 100) / 100);
  return String(value);
}

/**
 * Scale every derived number of a row when its quantity or its unit changes inside one measure family.
 * Returns the factor, or undefined when the unit change cannot be converted.
 */
export function scaleFactor(model, nextQty, nextUnit) {
  const baseQty = Number(model.baseQty);
  if (!Number.isFinite(baseQty) || baseQty <= 0 || !Number.isFinite(nextQty) || nextQty < 0) return undefined;
  const from = String(model.baseUnit ?? '').trim().toLowerCase();
  const to = String(nextUnit ?? from).trim().toLowerCase();
  let ratio = 1;
  if (from && to && from !== to) {
    const a = MASS_OR_VOLUME[from];
    const b = MASS_OR_VOLUME[to];
    if (!a || !b || a[0] !== b[0]) return undefined;
    ratio = b[1] / a[1];
  }
  return (nextQty / baseQty) * ratio;
}

/**
 * Draw one surface. `options.post(path, body)` calls the server, `options.sendChat(text)` sends a chat line.
 * Returns the root element. The surface redraws itself in place after a server-confirmed action.
 */
export function mountA2uiSurface(surface, options = {}) {
  const host = el('section', 'a2ui-surface');
  host.dataset.surfaceId = surface.surfaceId;
  host.dataset.kind = surface.kind;
  let model = structuredClone(surface.dataModel ?? {});
  const byId = new Map(surface.components.map(component => [component.id, component]));
  let updaters = [];

  const resolve = value => (value && typeof value === 'object' && '@path' in value ? readPointer(model, value['@path']) : value);
  const isDirty = () => JSON.stringify(model.values ?? {}) !== JSON.stringify(model.baseValues ?? {});
  const refresh = () => { for (const update of updaters) update(); };

  const rescale = () => {
    if (!model.qtyField || !model.baseValues) return;
    const values = model.values ?? {};
    const factor = scaleFactor(model, Number(values[model.qtyField]), model.unitField ? values[model.unitField] : model.baseUnit);
    if (factor === undefined) return;
    for (const name of model.derivedFields ?? []) {
      const base = Number(model.baseValues[name]);
      if (Number.isFinite(base)) values[name] = Math.round(base * factor * 100) / 100;
    }
  };

  const perform = async (button, action) => {
    if (button.disabled) return;
    if (action.name === 'pending.confirm' || action.name === 'pending.cancel') {
      options.sendChat?.(action.name === 'pending.confirm' ? 'yes' : 'no');
      return;
    }
    const label = button.textContent;
    button.disabled = true;
    button.textContent = '…';
    try {
      const result = await options.post('/api/v1/a2ui/action', {
        surfaceId: surface.surfaceId,
        action,
        ...(action.name === 'entry.update' ? { dataModel: { values: model.values } } : {})
      });
      if (result?.removed) {
        host.replaceChildren(el('p', 'a2ui-done', 'Removed.'));
        options.onChange?.();
        return;
      }
      if (result?.surface) {
        const next = mountA2uiSurface(result.surface, options);
        host.replaceWith(next);
        options.onChange?.();
        return;
      }
      button.textContent = label;
      button.disabled = false;
    } catch (error) {
      button.textContent = error?.message || 'Try again';
      globalThis.setTimeout(() => { button.textContent = label; button.disabled = false; }, 2200);
    }
  };

  const draw = id => {
    const component = byId.get(id);
    if (!component) return el('span');
    const kids = () => (component.children ?? []).map(draw);
    switch (component.component) {
      case 'Card': {
        const node = el('div', `a2ui-card a2ui-tone-${component.tone ?? 'default'}`);
        node.append(...kids());
        return node;
      }
      case 'Column':
      case 'Row': {
        const node = el('div', `a2ui-${component.component.toLowerCase()} a2ui-gap-${component.gap ?? 'sm'}`);
        if (component.wrap) node.classList.add('is-wrap');
        if (component.align) node.dataset.align = component.align;
        node.append(...kids());
        return node;
      }
      case 'Text': {
        const node = el('span', `a2ui-text a2ui-text-${component.variant ?? 'body'}`);
        updaters.push(() => { node.textContent = show(resolve(component.text)); });
        return node;
      }
      case 'Badge': {
        const node = el('span', `a2ui-badge a2ui-badge-${component.tone ?? 'neutral'}`);
        updaters.push(() => { node.textContent = show(resolve(component.text)); });
        return node;
      }
      case 'Divider':
        return el('hr', 'a2ui-divider');
      case 'MetricPill': {
        const node = el('span', 'a2ui-pill');
        const label = el('span', 'a2ui-pill-label', component.label);
        const value = el('strong', 'a2ui-pill-value');
        node.append(label, value);
        updaters.push(() => { value.textContent = show(resolve(component.value)); });
        return node;
      }
      case 'KpiTile': {
        const node = el('div', 'a2ui-kpi');
        const value = el('strong', 'a2ui-kpi-value');
        node.append(el('span', 'a2ui-kpi-title', component.title), value);
        if (component.note) node.append(el('span', 'a2ui-kpi-note', component.note));
        updaters.push(() => { value.textContent = `${show(resolve(component.value))}${component.unit ? ` ${component.unit}` : ''}`; });
        return node;
      }
      case 'ProgressBar': {
        const node = el('div', 'a2ui-progress');
        const bar = el('div', 'a2ui-progress-bar');
        const fill = el('div', 'a2ui-progress-fill');
        const caption = el('span', 'a2ui-progress-caption');
        bar.append(fill);
        node.append(el('span', 'a2ui-kpi-title', component.title), bar, caption);
        updaters.push(() => {
          const value = Number(resolve(component.value)) || 0;
          const pct = component.target > 0 ? Math.min(100, Math.max(0, (value / component.target) * 100)) : 0;
          fill.style.width = `${pct}%`;
          caption.textContent = `${show(value)} of ${show(component.target)}${component.unit ? ` ${component.unit}` : ''}`;
        });
        return node;
      }
      case 'DataTable': {
        const wrap = el('div', 'a2ui-table-wrap');
        const table = el('table', 'a2ui-table');
        wrap.append(el('span', 'a2ui-kpi-title', component.title), table);
        updaters.push(() => {
          table.replaceChildren();
          const head = el('tr');
          for (const column of component.columns) head.append(el('th', '', column.label));
          table.append(head);
          const rows = resolve(component.rowsPath);
          for (const row of Array.isArray(rows) ? rows.slice(0, 50) : []) {
            const line = el('tr');
            for (const column of component.columns) line.append(el('td', '', show(row?.[column.field])));
            table.append(line);
          }
        });
        return wrap;
      }
      case 'ChartSurface':
        return el('div', 'a2ui-chart-note', component.title);
      case 'NumberField':
      case 'TextField':
      case 'SelectField': {
        const label = el('label', 'a2ui-field');
        label.append(el('span', 'a2ui-field-label', component.label));
        let input;
        if (component.component === 'SelectField') {
          input = el('select');
          for (const option of component.options) {
            const choice = el('option', '', option);
            choice.value = option;
            input.append(choice);
          }
        } else {
          input = el('input');
          input.type = component.component === 'NumberField' ? 'number' : 'text';
          if (component.component === 'NumberField') {
            input.inputMode = 'decimal';
            input.min = String(component.min ?? 0);
            input.step = String(component.step ?? 'any');
          }
        }
        input.className = 'a2ui-input';
        const path = component.bind['@path'];
        input.value = String(readPointer(model, path) ?? '');
        input.addEventListener('input', () => {
          const raw = input.value;
          writePointer(model, path, component.component === 'NumberField' && raw !== '' ? Number(raw) : raw);
          if (component.role === 'quantity' || component.role === 'unit') rescale();
          refresh();
        });
        label.append(input);
        updaters.push(() => {
          if (globalThis.document.activeElement === input) return;
          input.value = String(readPointer(model, path) ?? '');
        });
        return label;
      }
      case 'Button': {
        const button = el('button', `a2ui-btn a2ui-btn-${component.variant ?? 'secondary'}`, component.label);
        button.type = 'button';
        button.addEventListener('click', () => { void perform(button, component.action); });
        if (component.showWhenDirty) {
          button.hidden = true;
          updaters.push(() => { button.hidden = !isDirty(); });
        }
        return button;
      }
      default:
        return el('span');
    }
  };

  updaters = [];
  host.append(draw(surface.rootId));
  refresh();
  return host;
}
