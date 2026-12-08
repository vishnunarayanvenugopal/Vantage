/**
 * Non-blocking quick-start chips and optional workspace overview for Vantage.
 * Renders 1-tap subject-neutral or workspace-derived starter chips inside
 * .conversation-dock whenever the active thread has no user messages.
 */
(function () {
  const WALKTHROUGH_KEY = 'vantage_walkthrough_completed_v1';
  const DISMISS_KEY = 'vantage_quick_starters_dismissed_v1';

  const EMPTY_WORKSPACE_STARTERS = [
    {
      id: 'create-tracker',
      label: 'Create a tracker',
      prompt: 'Create a tracker with custom fields and a goal'
    },
    {
      id: 'build-dashboard',
      label: 'Build a dashboard',
      prompt: 'Build a dashboard with key metrics and trend charts'
    },
    {
      id: 'link-tables',
      label: 'Link two tables',
      prompt: 'Create two linked tables and track progress toward a target'
    }
  ];

  let currentStarters = EMPTY_WORKSPACE_STARTERS.slice();
  let currentTemplates = [];
  let hasWorkspaceTables = false;
  let templatesExpanded = false;
  let sessionDismissed = false;
  try {
    sessionDismissed = sessionStorage.getItem(DISMISS_KEY) === '1';
  } catch {
    sessionDismissed = false;
  }

  let historyObserver = null;
  let formObserver = null;

  function setSessionDismissed(value) {
    sessionDismissed = Boolean(value);
    try {
      if (sessionDismissed) sessionStorage.setItem(DISMISS_KEY, '1');
      else sessionStorage.removeItem(DISMISS_KEY);
    } catch {
      // Storage unavailable
    }
  }

  async function postTelemetry(eventType, payload) {
    try {
      await fetch('/api/v1/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventType, payload })
      });
    } catch {
      // Non-blocking
    }
  }

  async function fetchWorkspaceSummary() {
    try {
      const setupRes = await fetch('/api/setup/export');
      if (!setupRes.ok) return { dashboards: [], tables: [], tableNames: [] };
      const setup = await setupRes.json();
      const dashboards = Array.isArray(setup?.layouts)
        ? setup.layouts.map((l) => l?.name).filter((name) => typeof name === 'string' && name.trim() !== '')
        : [];
      const rawTables = Array.isArray(setup?.trackers)
        ? setup.trackers
        : Array.isArray(setup?.tables)
          ? setup.tables
          : [];
      const tables = rawTables
        .map((t) => (typeof t === 'string' ? t : t?.name))
        .filter((name) => typeof name === 'string' && name.trim() !== '');
      return { dashboards, tables, tableNames: tables };
    } catch {
      return { dashboards: [], tables: [], tableNames: [] };
    }
  }

  function buildStartersFromSummary(summary) {
    const names = Array.isArray(summary?.tableNames) && summary.tableNames.length
      ? summary.tableNames
      : Array.isArray(summary?.tables)
        ? summary.tables
        : [];
    if (!names.length) return EMPTY_WORKSPACE_STARTERS.slice();
    const chips = names.slice(0, 3).map((name, index) => ({
      id: `table-${index}`,
      label: `Log ${name}`,
      prompt: `Add an entry to ${name}`
    }));
    chips.push({
      id: 'trends',
      label: 'Explore trends',
      prompt: 'Show trends & correlations across my tables'
    });
    return chips;
  }

  function submitStarterPrompt(promptText, starterId) {
    const input = document.getElementById('compose-request');
    const form = document.getElementById('compose-form');
    const bar = document.getElementById('vantage-quick-starters');
    if (bar) bar.hidden = true;

    void postTelemetry('quick_starter_clicked', { starterId });

    if (!input) return;
    input.value = promptText;
    input.dispatchEvent(new Event('input', { bubbles: true }));

    if (form && !form.hidden && typeof form.requestSubmit === 'function') {
      try {
        form.requestSubmit();
        return;
      } catch {
        // Fall through to focus
      }
    }
    input.focus();
  }

  function renderChipsInto(chipsContainer, starters) {
    chipsContainer.replaceChildren();
    for (const starter of starters) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'qs-chip';
      chip.dataset.starterId = starter.id;

      const labelSpan = document.createElement('span');
      labelSpan.className = 'qs-chip-label';
      labelSpan.textContent = starter.label;

      const sepSpan = document.createElement('span');
      sepSpan.className = 'qs-chip-sep';
      sepSpan.setAttribute('aria-hidden', 'true');
      sepSpan.textContent = ' · ';

      const promptSpan = document.createElement('span');
      promptSpan.className = 'qs-chip-prompt';
      promptSpan.textContent = `"${starter.prompt}"`;

      chip.append(labelSpan, sepSpan, promptSpan);
      chip.addEventListener('click', () => {
        submitStarterPrompt(starter.prompt, starter.id);
      });
      chipsContainer.append(chip);
    }
  }

  async function fetchStarterTemplates() {
    try {
      const res = await fetch('/api/v1/starters', { credentials: 'same-origin' });
      if (!res.ok) return [];
      const data = await res.json().catch(() => null);
      const list = Array.isArray(data)
        ? data
        : Array.isArray(data?.starters)
          ? data.starters
          : Array.isArray(data?.tables)
            ? data.tables
            : [];
      return list
        .filter((item) => item && typeof item.name === 'string' && item.name.trim() !== '')
        .map((item) => ({
          id: typeof item.id === 'string' && item.id.trim()
            ? item.id.trim()
            : item.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-'),
          name: item.name.trim(),
          description: typeof item.description === 'string' ? item.description.trim() : ''
        }));
    } catch {
      return [];
    }
  }

  function renderTemplatesInto(container, templates) {
    container.replaceChildren();
    for (const starter of templates.slice(0, 4)) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'qs-template-card';
      card.dataset.templateId = starter.id;

      const nameEl = document.createElement('span');
      nameEl.className = 'qs-template-name';
      nameEl.textContent = starter.name;
      card.append(nameEl);

      if (starter.description) {
        const descEl = document.createElement('span');
        descEl.className = 'qs-template-desc';
        descEl.textContent = starter.description;
        card.append(descEl);
      }

      card.addEventListener('click', () => {
        submitStarterPrompt(
          `Set up ${starter.name} with its goals and dashboard`,
          `template-${starter.id}`
        );
      });
      container.append(card);
    }
  }

  function syncTemplatesSection(bar) {
    if (!bar) return;
    const toggle = bar.querySelector('.qs-templates-toggle');
    const grid = bar.querySelector('.qs-templates');
    if (!toggle || !grid) return;

    const visibleTemplates = currentTemplates.slice(0, 4);
    if (!visibleTemplates.length) {
      toggle.hidden = true;
      grid.hidden = true;
      grid.replaceChildren();
      return;
    }

    renderTemplatesInto(grid, visibleTemplates);
    if (!hasWorkspaceTables) {
      toggle.hidden = true;
      grid.hidden = false;
    } else {
      toggle.hidden = false;
      toggle.setAttribute('aria-expanded', templatesExpanded ? 'true' : 'false');
      grid.hidden = !templatesExpanded;
    }
  }

  function buildStarterBar() {
    const bar = document.createElement('section');
    bar.id = 'vantage-quick-starters';
    bar.className = 'qs-bar';
    bar.setAttribute('aria-label', 'Quick-start prompts');

    const head = document.createElement('div');
    head.className = 'qs-head';

    const title = document.createElement('p');
    title.className = 'qs-title';
    title.textContent = 'Quick start · 1-tap action';

    const headActions = document.createElement('div');
    headActions.className = 'qs-head-actions';

    const templatesToggle = document.createElement('button');
    templatesToggle.type = 'button';
    templatesToggle.className = 'qs-templates-toggle';
    templatesToggle.setAttribute('aria-expanded', 'false');
    templatesToggle.textContent = '+ Add a template';
    templatesToggle.hidden = true;
    templatesToggle.addEventListener('click', () => {
      templatesExpanded = !templatesExpanded;
      syncTemplatesSection(bar);
    });

    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'qs-dismiss';
    dismiss.setAttribute('aria-label', 'Dismiss quick-start prompts');
    dismiss.title = 'Dismiss';
    dismiss.textContent = '×';
    dismiss.addEventListener('click', () => {
      setSessionDismissed(true);
      bar.hidden = true;
      void postTelemetry('quick_starter_dismissed', {});
    });

    headActions.append(templatesToggle, dismiss);
    head.append(title, headActions);

    const templates = document.createElement('div');
    templates.className = 'qs-templates';
    templates.setAttribute('role', 'group');
    templates.setAttribute('aria-label', 'Starter templates');
    templates.hidden = true;

    const chips = document.createElement('div');
    chips.className = 'qs-chips';
    chips.setAttribute('role', 'group');
    chips.setAttribute('aria-label', 'Starter prompts');
    renderChipsInto(chips, currentStarters);

    bar.append(head, templates, chips);
    syncTemplatesSection(bar);
    return bar;
  }

  async function refreshStarterPrompts() {
    const [summary, fetchedTemplates] = await Promise.all([
      fetchWorkspaceSummary(),
      fetchStarterTemplates()
    ]);
    const existingNames = new Set(
      (Array.isArray(summary?.tables) ? summary.tables : []).map((name) => name.trim().toLowerCase())
    );
    hasWorkspaceTables = existingNames.size > 0;
    currentStarters = buildStartersFromSummary(summary);
    currentTemplates = fetchedTemplates.filter((item) => !existingNames.has(item.name.toLowerCase()));

    const bar = document.getElementById('vantage-quick-starters');
    const chips = bar ? bar.querySelector('.qs-chips') : null;
    if (chips) renderChipsInto(chips, currentStarters);
    syncTemplatesSection(bar);
  }

  function ensureStarterBar() {
    const dock = document.querySelector('.conversation-dock');
    const form = document.getElementById('compose-form');
    if (!dock || !form) return null;

    let bar = document.getElementById('vantage-quick-starters');
    if (!bar) {
      bar = buildStarterBar();
      dock.insertBefore(bar, form);
    } else if (bar.parentElement !== dock || bar.nextElementSibling !== form) {
      dock.insertBefore(bar, form);
    }
    return bar;
  }

  function syncStarterBar() {
    const bar = ensureStarterBar();
    const history = document.getElementById('compose-history');
    const form = document.getElementById('compose-form');
    if (!bar || !history || !form) return;

    const hasUserMessages = Boolean(history.querySelector('.conversation-user'));
    const shouldShow = !sessionDismissed && !hasUserMessages && !form.hidden;
    bar.hidden = !shouldShow;
  }

  function observeConversation() {
    const history = document.getElementById('compose-history');
    const form = document.getElementById('compose-form');
    if (history && !historyObserver) {
      historyObserver = new MutationObserver(() => {
        syncStarterBar();
      });
      historyObserver.observe(history, { childList: true, subtree: true });
    }
    if (form && !formObserver) {
      formObserver = new MutationObserver(() => {
        syncStarterBar();
      });
      formObserver.observe(form, { attributes: true, attributeFilter: ['hidden'] });
    }
  }

  function createChipList(names, isBoard) {
    const wrap = document.createElement('div');
    wrap.className = 'wt-chips';
    if (!names.length) {
      const hint = document.createElement('span');
      hint.className = 'hint';
      hint.textContent = isBoard ? 'Blank canvas ready' : 'Create any table directly from chat';
      wrap.append(hint);
      return wrap;
    }
    for (const name of names) {
      const chip = document.createElement('span');
      chip.className = isBoard ? 'wt-chip wt-chip-board' : 'wt-chip';
      chip.textContent = name;
      wrap.append(chip);
    }
    return wrap;
  }

  async function openWalkthrough() {
    if (typeof document === 'undefined' || !document.body) return;

    const existingModal = document.getElementById('vantage-walkthrough-dialog');
    if (existingModal) existingModal.remove();

    const state = await fetchWorkspaceSummary();
    currentStarters = buildStartersFromSummary(state);
    const existingChips = document.querySelector('#vantage-quick-starters .qs-chips');
    if (existingChips) renderChipsInto(existingChips, currentStarters);

    const dialog = document.createElement('dialog');
    dialog.id = 'vantage-walkthrough-dialog';
    dialog.className = 'wt-dialog';

    const container = document.createElement('div');
    container.className = 'wt-form';

    const head = document.createElement('div');
    head.className = 'section-head';

    const headText = document.createElement('div');
    const eyebrow = document.createElement('p');
    eyebrow.className = 'wt-eyebrow';
    eyebrow.textContent = 'Private Workspace Overview';

    const heading = document.createElement('h2');
    heading.textContent = 'Your dashboards & tables are ready';
    headText.append(eyebrow, heading);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.id = 'vantage-walkthrough-skip';
    closeBtn.className = 'quiet';
    closeBtn.textContent = 'Close';

    head.append(headText, closeBtn);

    const starterBox = document.createElement('div');
    starterBox.className = 'wt-starter-box';

    const boardLabel = document.createElement('p');
    boardLabel.className = 'wt-starter-label';
    boardLabel.textContent = 'Dashboards in your workspace:';
    starterBox.append(boardLabel, createChipList(state.dashboards, true));

    if (state.tables.length) {
      const tableLabel = document.createElement('p');
      tableLabel.className = 'hint';
      tableLabel.textContent = 'Tables ready for your entries:';
      starterBox.append(tableLabel, createChipList(state.tables.slice(0, 10), false));
    }

    const note = document.createElement('p');
    note.className = 'hint';
    note.textContent = 'Type or tap any quick-start prompt in Compose to add entries, ask questions, or customize your workspace.';

    const actions = document.createElement('div');
    actions.className = 'wt-actions';

    const startBtn = document.createElement('button');
    startBtn.type = 'button';
    startBtn.id = 'vantage-walkthrough-start';
    startBtn.textContent = 'Start chatting';

    actions.append(startBtn);
    container.append(head, starterBox, note, actions);
    dialog.append(container);

    document.body.appendChild(dialog);
    if (typeof dialog.showModal === 'function') dialog.showModal();
    void postTelemetry('walkthrough_opened', {
      dashboards: state.dashboards,
      tablesCount: state.tables.length
    });

    const dismissModal = (reason) => {
      try {
        localStorage.setItem(WALKTHROUGH_KEY, '1');
      } catch {
        // Storage unavailable
      }
      void postTelemetry('walkthrough_dismissed', { reason });
      if (dialog.open && typeof dialog.close === 'function') dialog.close();
      dialog.remove();
    };

    closeBtn.addEventListener('click', () => dismissModal('close'));
    dialog.addEventListener('cancel', () => dismissModal('escape'));

    startBtn.addEventListener('click', () => {
      dismissModal('start_chatting');
      const settingsDialog = document.getElementById('settings-dialog');
      if (settingsDialog && settingsDialog.open) settingsDialog.close();

      setSessionDismissed(false);
      window.location.hash = '#compose';
      syncStarterBar();

      requestAnimationFrame(() => {
        const input = document.getElementById('compose-request');
        if (input) input.focus();
      });
    });
  }

  window.openVantageWalkthrough = () => openWalkthrough();

  function init() {
    const replayBtn = document.getElementById('start-walkthrough-btn');
    if (replayBtn) {
      replayBtn.addEventListener('click', () => {
        void openWalkthrough();
      });
    }
    ensureStarterBar();
    syncStarterBar();
    observeConversation();
    void refreshStarterPrompts();
    globalThis.addEventListener('vantage:data-changed', () => {
      void refreshStarterPrompts();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
