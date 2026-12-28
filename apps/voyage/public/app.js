/* Voyage screen. Vanilla JavaScript, no build step. Data from the server is only ever written with textContent. */
(() => {
  'use strict';

  const SECRET_MASK = '••••';
  const POLL_MS = 4000;
  const THEME_KEY = 'voyage-theme';
  const SCOPE_KEY = 'voyage-scope';

  const KIND_ORDER = ['builtin_tool', 'mcp_server', 'mcp_tool', 'command', 'local_daemon'];
  const KIND_LABELS = {
    builtin_tool: 'Built-in tools',
    mcp_server: 'MCP servers',
    mcp_tool: 'MCP tools',
    command: 'Commands',
    local_daemon: 'Local daemons'
  };
  const RISK_LABELS = { read: 'Read', write: 'Write', external: 'External', destructive: 'Destructive' };
  const STATUS_LABELS = { online: 'Online', offline: 'Offline', degraded: 'Degraded' };
  const STATE_LABELS = {
    QUEUED: 'Queued',
    RUNNING: 'Running',
    VERIFYING: 'Verifying',
    REVIEWING: 'Reviewing',
    NEEDS_ESCALATION: 'Needs a decision',
    KICKED_BACK: 'Kicked back',
    ACHIEVED: 'Achieved',
    HALTED: 'Halted'
  };
  const DECISIONS = [
    { decision: 'approve_once', label: 'Approve 1-Use', kind: 'primary' },
    { decision: 'spawn_specialist', label: 'Spawn Specialist', kind: 'ghost' },
    { decision: 'deny', label: 'Deny', kind: 'ghost danger' }
  ];

  const state = {
    data: null,
    clockOffset: 0,
    scope: loadScope(),
    capCards: new Map(),
    groups: new Map(),
    openDrawers: new Set(),
    busy: new Set(),
    signatures: {}
  };

  const $ = id => document.getElementById(id);

  /* ---------- small helpers ---------- */

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = String(value);
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return node;
  }

  function loadScope() {
    try {
      const saved = JSON.parse(localStorage.getItem(SCOPE_KEY) || 'null');
      return saved && typeof saved === 'object' ? saved : {};
    } catch {
      return {};
    }
  }

  function saveScope() {
    try {
      localStorage.setItem(SCOPE_KEY, JSON.stringify(state.scope));
    } catch {
      /* storage may be blocked; the scope still works for this visit */
    }
  }

  function serverNow() {
    return Date.now() + state.clockOffset;
  }

  function ago(iso) {
    if (!iso) return 'never';
    const seconds = Math.max(0, Math.round((serverNow() - Date.parse(iso)) / 1000));
    if (seconds < 60) return `${seconds} s ago`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
    return `${Math.floor(seconds / 3600)} h ago`;
  }

  function clock(iso) {
    return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function summarize(payload) {
    const text = Object.entries(payload || {})
      .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : String(value)}`)
      .join(' · ');
    return text.length > 180 ? `${text.slice(0, 177)}…` : text;
  }

  function showToast(message, kind) {
    const toast = $('toast');
    toast.textContent = message;
    toast.className = `toast ${kind || ''}`.trim();
    toast.hidden = false;
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => {
      toast.hidden = true;
    }, 4200);
  }

  function errorText(error) {
    return error instanceof Error ? error.message : 'Something went wrong. Try again.';
  }

  /** Only changed option lists are rebuilt, so a focused select keeps its place. */
  function setOptions(select, options, keepValue) {
    const signature = options.map(option => `${option.value}\u0001${option.label}`).join('\u0002');
    if (select.dataset.signature !== signature) {
      const previous = select.value;
      select.replaceChildren(...options.map(option => el('option', { value: option.value, text: option.label })));
      select.dataset.signature = signature;
      if (options.some(option => option.value === previous)) select.value = previous;
    }
    if (keepValue && options.some(option => option.value === keepValue)) select.value = keepValue;
  }

  async function call(method, path, body) {
    const init = { method, headers: {} };
    if (method === 'POST') {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body ?? {});
    }
    const response = await fetch(path, init);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const first = Array.isArray(data.issues) && data.issues[0] ? `${data.issues[0].path}: ${data.issues[0].message}` : '';
      throw new Error(first || data.error || `Request failed (${response.status})`);
    }
    return data;
  }

  /* ---------- lookups over the last state ---------- */

  function capabilityById(id) {
    return state.data.capabilities.find(cap => cap.id === id);
  }

  function agentById(id) {
    return state.data.agents.find(agent => agent.id === id);
  }

  function workById(id) {
    return state.data.works.find(work => work.id === id);
  }

  function scopedProjectId() {
    return state.scope.projectId;
  }

  function scopedAgents() {
    return state.data.agents.filter(agent => agent.projectId === scopedProjectId());
  }

  function scopedWorks() {
    return state.data.works.filter(work => work.projectId === scopedProjectId());
  }

  /* ---------- scope ---------- */

  function ensureScope() {
    const teams = state.data.teams;
    if (!teams.some(team => team.id === state.scope.teamId)) state.scope.teamId = teams[0] ? teams[0].id : undefined;
    const projects = state.data.projects.filter(project => project.teamId === state.scope.teamId);
    if (!projects.some(project => project.id === state.scope.projectId)) state.scope.projectId = projects[0] ? projects[0].id : undefined;
    saveScope();
  }

  function renderScope() {
    const teamSelect = $('scope-team');
    const projectSelect = $('scope-project');
    setOptions(teamSelect, state.data.teams.map(team => ({ value: team.id, label: team.name })), state.scope.teamId);
    const projects = state.data.projects.filter(project => project.teamId === state.scope.teamId);
    setOptions(projectSelect, projects.map(project => ({ value: project.id, label: project.name })), state.scope.projectId);
  }

  /* ---------- view 1: tools, MCP and daemons ---------- */

  function renderTools() {
    const root = $('tools-groups');
    const caps = state.data.capabilities;
    const ids = new Set(caps.map(cap => cap.id));

    for (const [id, card] of state.capCards) {
      if (!ids.has(id)) {
        card.root.remove();
        state.capCards.delete(id);
      }
    }

    for (const kind of KIND_ORDER) {
      const inKind = caps.filter(cap => cap.kind === kind);
      let group = state.groups.get(kind);
      if (inKind.length === 0) {
        if (group) group.remove();
        state.groups.delete(kind);
        continue;
      }
      if (!group) {
        const body = el('div', { class: 'cards' });
        group = el('section', { class: 'group', dataset: { kind } }, el('h2', {}, KIND_LABELS[kind], el('span', { text: `${inKind.length}` })), body);
        group.body = body;
        state.groups.set(kind, group);
        root.append(group);
      }
      group.querySelector('h2 span').textContent = `${inKind.length}`;
      for (const cap of inKind) {
        let card = state.capCards.get(cap.id);
        if (!card) {
          card = buildCapCard(cap);
          state.capCards.set(cap.id, card);
          group.body.append(card.root);
        }
        updateCapCard(card, cap);
      }
    }
  }

  function buildCapCard(cap) {
    const dot = el('span', { class: 'dot', 'aria-hidden': 'true' });
    const statusText = el('span', {});
    const status = el('span', { class: 'status' }, dot, statusText);
    const lastSeen = el('div', { class: 'meta' });
    const toggleInput = el('input', { type: 'checkbox', 'aria-label': `Turn ${cap.name} on or off` });
    const toggleText = el('span', {});
    const toggle = el('label', { class: 'switch' }, toggleInput, el('span', { class: 'track', 'aria-hidden': 'true' }), toggleText);
    const configure = el('button', { type: 'button', class: 'ghost small' }, 'Configure');
    const drawer = buildDrawer(cap);
    const endpoint = cap.endpoint ? el('div', { class: 'meta', text: cap.endpoint }) : null;
    const root = el(
      'article',
      { class: 'card', dataset: { capability: cap.id } },
      el('div', { class: 'card-head' },
        el('div', {}, el('div', { class: 'card-title', text: cap.name })),
        el('span', { class: `badge badge-${cap.risk}`, text: RISK_LABELS[cap.risk] || cap.risk })),
      el('p', { text: cap.description }),
      endpoint,
      el('div', { class: 'meta', text: `Version ${cap.version}` }),
      lastSeen,
      el('div', { class: 'card-foot' }, status, toggle),
      el('div', { class: 'card-foot' }, configure),
      drawer.root
    );
    const card = { root, dot, statusText, lastSeen, toggleInput, toggleText, configure, drawer, cap };

    toggleInput.addEventListener('change', async () => {
      await withBusy(`cap:${cap.id}`, toggleInput, async () => {
        try {
          const result = await call('POST', `/api/voyage/capabilities/${encodeURIComponent(cap.id)}/toggle`, {});
          Object.assign(card.cap, { enabled: result.capability.enabled });
          await refresh();
        } catch (error) {
          toggleInput.checked = !toggleInput.checked;
          showToast(errorText(error), 'bad');
        }
      });
    });

    configure.addEventListener('click', () => {
      if (state.openDrawers.has(cap.id)) state.openDrawers.delete(cap.id);
      else state.openDrawers.add(cap.id);
      updateDrawerVisibility(card);
    });

    return card;
  }

  function updateCapCard(card, cap) {
    card.cap = cap;
    const effective = cap.effectiveStatus || cap.status;
    card.dot.className = `dot dot-${effective}`;
    card.statusText.textContent = STATUS_LABELS[effective] || effective;
    card.toggleInput.checked = cap.enabled;
    card.toggleText.textContent = cap.enabled ? 'On' : 'Off';
    card.configure.textContent = state.openDrawers.has(cap.id) ? 'Close' : 'Configure';
    if (cap.kind === 'local_daemon') {
      const ttl = cap.heartbeatTtlSec === undefined ? 'no time limit set' : `needs a heartbeat every ${cap.heartbeatTtlSec} s`;
      card.lastSeen.textContent = `Last seen ${ago(cap.lastHeartbeatAt)} · ${ttl}`;
      card.lastSeen.hidden = false;
    } else {
      card.lastSeen.textContent = '';
      card.lastSeen.hidden = true;
    }
    card.drawer.refresh(cap);
    updateDrawerVisibility(card);
  }

  function updateDrawerVisibility(card) {
    const open = state.openDrawers.has(card.cap.id);
    card.drawer.root.hidden = !open;
    card.configure.textContent = open ? 'Close' : 'Configure';
  }

  /** The inline Configure drawer. Secrets show the mask and never the stored value. */
  function buildDrawer(cap) {
    const fields = new Map();
    const form = el('form', { class: 'drawer', hidden: true });
    const message = el('p', { class: 'error', role: 'alert', hidden: true });
    const body = el('div', { class: 'stack' });
    const save = el('button', { type: 'submit', class: 'primary small' }, 'Save');
    const cancel = el('button', { type: 'button', class: 'ghost small' }, 'Cancel');
    form.append(body, message, el('div', { class: 'drawer-actions' }, cancel, save));

    const root = form;
    const built = new Set();

    function build(current) {
      const keys = [...new Set([...Object.keys(current.config), ...current.secretKeys])];
      body.replaceChildren();
      fields.clear();
      if (keys.length === 0) body.append(el('p', { class: 'muted small', text: 'Nothing to configure for this capability.' }));
      for (const key of keys) {
        const secret = current.secretKeys.includes(key);
        const input = el('input', { type: secret ? 'password' : 'text', autocomplete: 'off', spellcheck: 'false', 'aria-label': key });
        input.value = secret ? SECRET_MASK : current.config[key] ?? '';
        const note = secret ? el('span', { class: 'secret-note', text: current.secretsSet && current.secretsSet[key] ? 'A value is stored. Leave the mask to keep it.' : 'No value stored yet.' }) : null;
        fields.set(key, { input, secret, note });
        body.append(el('label', {}, key, input, note));
      }
      built.add(current.id);
    }

    root.refresh = current => {
      if (!built.has(current.id)) build(current);
      for (const [key, field] of fields) {
        if (!field.secret) continue;
        if (field.note) field.note.textContent = current.secretsSet && current.secretsSet[key] ? 'A value is stored. Leave the mask to keep it.' : 'No value stored yet.';
      }
    };

    form.addEventListener('submit', async event => {
      event.preventDefault();
      const config = {};
      for (const [key, field] of fields) config[key] = field.input.value;
      message.hidden = true;
      await withBusy(`save:${cap.id}`, save, async () => {
        try {
          const result = await call('POST', `/api/voyage/capabilities/${encodeURIComponent(cap.id)}/config`, { config });
          const saved = result.capability;
          for (const [key, field] of fields) field.input.value = field.secret ? SECRET_MASK : saved.config[key] ?? '';
          state.openDrawers.delete(cap.id);
          showToast('Saved. Secrets stay hidden.', 'ok');
          await refresh();
        } catch (error) {
          message.textContent = errorText(error);
          message.hidden = false;
        }
      });
    });

    cancel.addEventListener('click', () => {
      state.openDrawers.delete(cap.id);
      const card = state.capCards.get(cap.id);
      const current = card ? card.cap : cap;
      for (const [key, field] of fields) field.input.value = field.secret ? SECRET_MASK : current.config[key] ?? '';
      message.hidden = true;
      if (card) updateDrawerVisibility(card);
    });

    return { root, refresh: root.refresh };
  }

  /* ---------- view 2: agents ---------- */

  function renderAgents() {
    const list = $('agent-list');
    const agents = scopedAgents();
    if (agents.length === 0) {
      list.replaceChildren(el('p', { class: 'empty', text: 'No agents in this project yet.' }));
      return;
    }
    list.replaceChildren(...agents.map(agentCard));
  }

  function agentCard(agent) {
    const held = agent.capabilityIds.map(capabilityById).filter(Boolean);
    const toggleInput = el('input', { type: 'checkbox', 'aria-label': `Switch ${agent.name} on or off` });
    toggleInput.checked = agent.enabled;
    toggleInput.addEventListener('change', async () => {
      await withBusy(`agent:${agent.id}`, toggleInput, async () => {
        try {
          await call('POST', `/api/voyage/agents/${encodeURIComponent(agent.id)}/toggle`, {});
          await refresh();
        } catch (error) {
          toggleInput.checked = !toggleInput.checked;
          showToast(errorText(error), 'bad');
        }
      });
    });
    const rules = [];
    rules.push(agent.sandboxMode === 'read_only' ? 'Read-only sandbox: every write is refused.' : 'Read and write sandbox: a write needs a one-time yes from a person.');
    if (held.some(cap => cap.risk === 'write' || cap.risk === 'destructive')) rules.push('A write uses a grant that is counted, and it stops at its use limit.');
    if (held.some(cap => cap.kind === 'local_daemon')) rules.push('A daemon counts only while its heartbeat is fresh.');
    if (held.some(cap => cap.risk === 'read')) rules.push('A read with no grant is allowed only inside the team and project limits.');
    rules.push('Every decision is written to the audit chain.');

    return el(
      'article',
      { class: `agent ${agent.enabled ? '' : 'is-off'}`.trim(), dataset: { agent: agent.id } },
      el('div', { class: 'agent-head' },
        el('div', {}, el('div', { class: 'agent-name', text: agent.name }), el('div', { class: 'meta', text: `${agent.actor} · ${agent.sandboxMode === 'read_only' ? 'read-only sandbox' : 'read and write sandbox'}` })),
        el('label', { class: 'switch' }, toggleInput, el('span', { class: 'track', 'aria-hidden': 'true' }), el('span', { text: agent.enabled ? 'On' : 'Off' }))),
      el('div', { class: 'meta', text: `Allowed capabilities: ${held.length} of ${agent.capabilityIds.length}` }),
      el('div', { class: 'chips' }, held.map(cap => el('span', { class: 'chip', text: cap.name }))),
      el('ul', { class: 'rules' }, rules.map(rule => el('li', { text: rule })))
    );
  }

  function renderQueue() {
    const root = $('queue');
    const pending = state.data.escalations.filter(item => {
      if (item.status !== 'open') return false;
      const work = workById(item.workId);
      return work && work.projectId === scopedProjectId();
    });
    if (pending.length === 0) {
      root.replaceChildren(el('p', { class: 'empty', text: 'Nothing is waiting for you.' }));
      return;
    }
    root.replaceChildren(...pending.map(queueItem));
  }

  function queueItem(item) {
    const work = workById(item.workId);
    const agent = agentById(item.agentId);
    const cap = capabilityById(item.capabilityId);
    const buttons = DECISIONS.map(option => {
      const button = el('button', { type: 'button', class: `${option.kind.includes('primary') ? 'primary' : 'ghost'} small ${option.kind.includes('danger') ? 'danger' : ''}`.trim() }, option.label);
      button.disabled = state.busy.has(item.id);
      button.addEventListener('click', () => resolveEscalation(item.id, option.decision));
      return button;
    });
    return el(
      'article',
      { class: 'item', dataset: { escalation: item.id } },
      el('div', { class: 'item-head' },
        el('strong', { text: work ? work.title : 'Work' }),
        el('span', { class: 'meta', text: ago(item.raisedAt) })),
      el('p', { text: `${agent ? agent.name : 'An agent'} asks for ${cap ? cap.name : 'a capability'} (${cap ? RISK_LABELS[cap.risk] || cap.risk : 'unknown'}).` }),
      el('p', { text: item.reason }),
      el('div', { class: 'item-actions' }, buttons)
    );
  }

  async function resolveEscalation(id, decision) {
    if (state.busy.has(id)) return;
    state.busy.add(id);
    renderQueue();
    try {
      const result = await call('POST', `/api/voyage/escalations/${encodeURIComponent(id)}/resolve`, { decision });
      const message = {
        approve_once: 'Approved for one use. The work is running again.',
        spawn_specialist: 'A specialist was created with one use. The work is running again.',
        deny: 'Denied. The work is halted.'
      }[decision];
      showToast(message || `Done: ${result.work.state}`, decision === 'deny' ? 'bad' : 'ok');
    } catch (error) {
      showToast(errorText(error), 'bad');
    } finally {
      state.busy.delete(id);
      await refresh();
    }
  }

  function renderWorks() {
    const root = $('works');
    const works = scopedWorks();
    if (works.length === 0) {
      root.replaceChildren(el('p', { class: 'empty', text: 'No works in this project yet.' }));
      return;
    }
    root.replaceChildren(...works.map(work =>
      el('article', { class: 'item', dataset: { work: work.id } },
        el('div', { class: 'item-head' },
          el('strong', { text: work.title }),
          el('span', { class: 'badge badge-state', text: STATE_LABELS[work.state] || work.state })),
        el('p', { text: `Loop ${work.loopCount} of ${work.loopPolicy.maxLoops} · ${work.criteria.length} done criteria` }))));
  }

  function renderAccessForm() {
    const agents = scopedAgents();
    setOptions($('access-agent'), agents.map(agent => ({ value: agent.id, label: agent.name })), $('access-agent').value);
    setOptions($('access-capability'), state.data.capabilities.map(cap => ({ value: cap.id, label: `${cap.name} (${KIND_LABELS[cap.kind] || cap.kind})` })), $('access-capability').value);
  }

  async function submitAccess(event) {
    event.preventDefault();
    const result = $('access-result');
    const body = {
      agentId: $('access-agent').value,
      capabilityId: $('access-capability').value,
      access: $('access-mode').value,
      simulate: true
    };
    const path = $('access-path').value.trim();
    const table = $('access-table').value.trim();
    if (path) body.path = path;
    if (table) body.table = table;
    try {
      const data = await call('POST', '/api/voyage/access/check', body);
      const allowed = data.allowed === true;
      result.replaceChildren(
        el('p', { class: `verdict ${allowed ? 'result-allow' : 'result-refuse'}`, text: allowed ? 'Allowed' : 'Refused' }),
        el('p', { class: 'muted small', text: data.reason }),
        data.needsGrant ? el('p', { class: 'muted small', text: 'A one-time yes from a person would allow this.' }) : null,
        el('p', { class: 'muted small', text: 'Simulated: nothing was recorded and no use was counted.' })
      );
    } catch (error) {
      result.replaceChildren(el('p', { class: 'error', text: errorText(error) }));
    }
  }

  async function runSimulation() {
    const button = $('run-sim');
    const status = $('sim-status');
    button.disabled = true;
    status.textContent = 'Running…';
    try {
      const data = await call('POST', '/api/voyage/sim/run', {});
      renderTrace(data);
      status.textContent = `Finished: ${STATE_LABELS[data.finalState] || data.finalState}`;
      showToast(data.auditValid ? 'Simulated loop finished. The audit chain verifies.' : 'Simulated loop finished, but the audit chain does not verify.', data.auditValid ? 'ok' : 'bad');
    } catch (error) {
      status.textContent = '';
      showToast(errorText(error), 'bad');
    } finally {
      button.disabled = false;
      await refresh();
    }
  }

  function renderTrace(run) {
    const root = $('sim-trace');
    if (!run.trace || run.trace.length === 0) {
      root.replaceChildren(el('li', { class: 'muted', text: 'The run left no steps.' }));
      return;
    }
    root.replaceChildren(...run.trace.map(step =>
      el('li', {},
        el('span', { class: 'state', text: STATE_LABELS[step.state] || step.state }),
        el('span', {}, el('strong', { text: `${step.step}. ${step.action}` }), ` · ${step.actor} · ${step.detail}`))));
  }

  /* ---------- audit and chain ---------- */

  function renderChain() {
    const badge = $('chain-badge');
    if (state.data.auditValid) {
      badge.className = 'badge badge-ok';
      badge.textContent = '✓ Chain Verified';
    } else {
      badge.className = 'badge badge-bad';
      badge.textContent = '✕ Chain broken';
    }
  }

  function renderAudit() {
    const root = $('audit');
    const entries = state.data.audit.slice().reverse();
    if (entries.length === 0) {
      root.replaceChildren(el('li', { class: 'muted', text: 'The audit chain is empty.' }));
      return;
    }
    root.replaceChildren(...entries.map(entry =>
      el('li', {},
        el('div', {},
          el('div', { class: 'when', text: `#${entry.index} · ${clock(entry.at)}` }),
          el('div', { class: 'actor', text: entry.actor })),
        el('div', {},
          el('div', { text: entry.action }),
          el('div', { class: 'detail', text: summarize(entry.payload) }))
      )));
  }

  /* ---------- agent creation dialog ---------- */

  function openNewAgent() {
    const dialog = $('new-agent-dialog');
    const form = $('new-agent-form');
    form.reset();
    $('new-agent-error').hidden = true;
    const grid = $('new-agent-caps');
    grid.replaceChildren(...state.data.capabilities.map(cap => {
      const input = el('input', { type: 'checkbox', value: cap.id });
      return el('label', {}, input, `${cap.name} · ${RISK_LABELS[cap.risk] || cap.risk}`);
    }));
    dialog.showModal();
    $('new-agent-name').focus();
  }

  async function submitNewAgent(event) {
    event.preventDefault();
    const error = $('new-agent-error');
    const capabilityIds = [...$('new-agent-caps').querySelectorAll('input:checked')].map(input => input.value);
    const body = {
      projectId: scopedProjectId(),
      name: $('new-agent-name').value.trim(),
      actor: $('new-agent-actor').value,
      sandboxMode: $('new-agent-sandbox').value,
      capabilityIds
    };
    if (capabilityIds.length === 0) {
      error.textContent = 'Pick at least one capability for this agent.';
      error.hidden = false;
      return;
    }
    try {
      await call('POST', '/api/voyage/agents', body);
      $('new-agent-dialog').close();
      showToast(`Created ${body.name}.`, 'ok');
      await refresh();
    } catch (failure) {
      error.textContent = errorText(failure);
      error.hidden = false;
    }
  }

  /* ---------- busy handling, theme, views ---------- */

  async function withBusy(key, control, work) {
    if (state.busy.has(key)) return;
    state.busy.add(key);
    if (control) control.disabled = true;
    try {
      await work();
    } finally {
      state.busy.delete(key);
      if (control) control.disabled = false;
    }
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    $('theme-toggle').textContent = theme === 'dark' ? 'Light' : 'Dark';
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      /* storage may be blocked; the theme still applies */
    }
  }

  function initTheme() {
    let theme;
    try {
      theme = localStorage.getItem(THEME_KEY);
    } catch {
      theme = null;
    }
    if (theme !== 'light' && theme !== 'dark') {
      theme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
    applyTheme(theme);
  }

  function showView(name) {
    const tools = name !== 'agents';
    $('view-tools').hidden = !tools;
    $('view-agents').hidden = tools;
    for (const tab of document.querySelectorAll('[role="tab"]')) {
      tab.setAttribute('aria-selected', String((tab.dataset.view === 'agents') === !tools));
    }
    if (location.hash !== (tools ? '#tools' : '#agents')) history.replaceState(null, '', tools ? '#tools' : '#agents');
  }

  /* ---------- refresh loop ---------- */

  function render() {
    ensureScope();
    renderChain();
    renderTools();
    renderScope();
    renderAgents();
    renderAccessForm();
    renderQueue();
    renderWorks();
    renderAudit();
  }

  async function refresh() {
    try {
      const data = await call('GET', '/api/voyage/state');
      state.data = data;
      state.clockOffset = Date.parse(data.serverTime) - Date.now();
      render();
    } catch (error) {
      if (!state.data) showToast(`Cannot reach the Voyage server: ${errorText(error)}`, 'bad');
    }
  }

  function wire() {
    $('theme-toggle').addEventListener('click', () => {
      applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    });
    for (const tab of document.querySelectorAll('[role="tab"]')) {
      tab.addEventListener('click', () => showView(tab.dataset.view));
    }
    $('scope-team').addEventListener('change', event => {
      state.scope.teamId = event.target.value;
      state.scope.projectId = undefined;
      ensureScope();
      render();
    });
    $('scope-project').addEventListener('change', event => {
      state.scope.projectId = event.target.value;
      saveScope();
      render();
    });
    $('run-sim').addEventListener('click', runSimulation);
    $('access-form').addEventListener('submit', submitAccess);
    $('new-agent').addEventListener('click', openNewAgent);
    $('new-agent-form').addEventListener('submit', submitNewAgent);
    $('new-agent-cancel').addEventListener('click', () => $('new-agent-dialog').close());
  }

  function start() {
    initTheme();
    wire();
    showView(location.hash === '#agents' ? 'agents' : 'tools');
    window.addEventListener('hashchange', () => showView(location.hash === '#agents' ? 'agents' : 'tools'));
    refresh();
    setInterval(() => {
      if (!document.hidden) refresh();
    }, POLL_MS);
  }

  start();
})();
