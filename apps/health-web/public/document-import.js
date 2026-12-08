const TRACKERS_URL = '/api/trackers';
const ARCHIVES_URL = '/api/v1/personal/documents/archives';
const VAULT_URL = '/api/v1/personal/documents/vault';
const PARSE_URL = '/api/v1/personal/documents/parse';
const COMMIT_URL = '/api/v1/personal/documents/commit';

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the selected file.'));
    reader.onload = () => {
      const raw = typeof reader.result === 'string' ? reader.result : '';
      const commaIndex = raw.indexOf(',');
      resolve(commaIndex >= 0 ? raw.slice(commaIndex + 1) : raw);
    };
    reader.readAsDataURL(file);
  });
}

function clearElement(node) {
  while (node && node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function formatDateLabel(isoText) {
  if (!isoText) return '';
  const parsed = new Date(isoText);
  if (Number.isNaN(parsed.getTime())) return String(isoText);
  return parsed.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function initDocumentImport() {
  const dialog = document.getElementById('doc-import-dialog');
  if (!dialog) return;

  const openBtn = document.getElementById('open-doc-import-btn');
  const closeBtn = document.getElementById('doc-import-close-btn');
  const cancelBtn = document.getElementById('doc-import-cancel-btn');
  const trackerSelect = document.getElementById('doc-import-tracker');
  const fileInput = document.getElementById('doc-import-file');
  const passwordInput = document.getElementById('doc-import-password');
  const archiveCheckbox = document.getElementById('doc-import-archive');
  const parseBtn = document.getElementById('doc-import-parse-btn');
  const commitBtn = document.getElementById('doc-import-commit-btn');
  const statusEl = document.getElementById('doc-import-status');
  const insightsEl = document.getElementById('doc-import-insights');
  const previewEl = document.getElementById('doc-import-preview');
  const archivesSummary = document.getElementById('doc-import-archives-summary');
  const archivesList = document.getElementById('doc-import-archives-list');
  const vaultSummary = document.getElementById('doc-vault-summary');
  const vaultLabelInput = document.getElementById('doc-vault-label');
  const vaultMatchInput = document.getElementById('doc-vault-match');
  const vaultSecretInput = document.getElementById('doc-vault-secret');
  const vaultSaveBtn = document.getElementById('doc-vault-save-btn');
  const vaultStatusEl = document.getElementById('doc-vault-status');
  const vaultList = document.getElementById('doc-vault-list');

  let activePreviewId = null;

  function setStatus(message, isError = false) {
    if (!statusEl) return;
    statusEl.textContent = message || '';
    statusEl.classList.toggle('qf-doc-status-error', Boolean(isError));
  }

  function resetPreview() {
    activePreviewId = null;
    if (commitBtn) {
      commitBtn.hidden = true;
      commitBtn.disabled = false;
      commitBtn.textContent = 'Approve & Import';
    }
    if (insightsEl) {
      clearElement(insightsEl);
      insightsEl.hidden = true;
    }
    if (previewEl) {
      clearElement(previewEl);
      previewEl.hidden = true;
    }
  }

  function renderInsights(insights) {
    if (!insightsEl) return;
    clearElement(insightsEl);
    if (!Array.isArray(insights) || insights.length === 0) {
      insightsEl.hidden = true;
      return;
    }
    for (const item of insights) {
      const text = typeof item === 'string' ? item.trim() : '';
      if (!text) continue;
      const li = document.createElement('li');
      li.textContent = text;
      insightsEl.appendChild(li);
    }
    insightsEl.hidden = insightsEl.childElementCount === 0;
  }

  function renderPreviewTable(rows) {
    if (!previewEl) return;
    clearElement(previewEl);
    if (!Array.isArray(rows) || rows.length === 0) {
      previewEl.hidden = true;
      return;
    }
    const columns = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      for (const key of Object.keys(row)) {
        if (!columns.includes(key)) columns.push(key);
      }
    }
    if (columns.length === 0) {
      previewEl.hidden = true;
      return;
    }

    const table = document.createElement('table');
    table.className = 'qf-doc-preview-table';

    const thead = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const col of columns) {
      const th = document.createElement('th');
      th.textContent = col;
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const tr = document.createElement('tr');
      for (const col of columns) {
        const td = document.createElement('td');
        const value = row[col];
        td.textContent = value == null ? '' : String(value);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);

    previewEl.appendChild(table);
    previewEl.hidden = false;
  }

  async function loadTrackers() {
    if (!trackerSelect) return;
    const previous = trackerSelect.value;
    try {
      const res = await fetch(TRACKERS_URL, { credentials: 'same-origin' });
      if (!res.ok) return;
      const data = await res.json();
      const list = Array.isArray(data)
        ? data
        : Array.isArray(data?.trackers)
          ? data.trackers
          : [];
      clearElement(trackerSelect);
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = list.length > 0 ? 'Select a table…' : 'No tables available yet';
      trackerSelect.appendChild(placeholder);

      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const id = String(item.id ?? item.trackerId ?? '');
        if (!id) continue;
        const option = document.createElement('option');
        option.value = id;
        option.textContent = String(item.name ?? item.title ?? id);
        trackerSelect.appendChild(option);
      }

      if (previous && Array.from(trackerSelect.options).some((opt) => opt.value === previous)) {
        trackerSelect.value = previous;
      } else if (list.length === 1 && trackerSelect.options.length > 1) {
        trackerSelect.selectedIndex = 1;
      }
    } catch {
      // Keep existing options if network fails
    }
  }

  async function loadArchives() {
    if (!archivesList) return;
    try {
      const res = await fetch(ARCHIVES_URL, { credentials: 'same-origin' });
      if (!res.ok) return;
      const data = await res.json();
      const folder = typeof data?.folder === 'string' && data.folder ? data.folder : 'Isolated folder';
      const archives = Array.isArray(data?.archives) ? data.archives : [];
      if (archivesSummary) {
        archivesSummary.textContent = `Archived files · ${folder} (${archives.length})`;
      }
      clearElement(archivesList);
      if (archives.length === 0) {
        const empty = document.createElement('li');
        empty.className = 'hint';
        empty.textContent = 'No archived files yet.';
        archivesList.appendChild(empty);
        return;
      }
      for (const entry of archives) {
        const li = document.createElement('li');
        li.className = 'qf-doc-archive-item';

        const nameSpan = document.createElement('span');
        nameSpan.textContent = String(entry.fileName || entry.id || 'File');

        const metaSpan = document.createElement('span');
        metaSpan.className = 'qf-doc-archive-meta';
        const parts = [];
        if (typeof entry.rowCount === 'number') {
          parts.push(`${entry.rowCount} rows`);
        }
        const dateLabel = formatDateLabel(entry.storedAt);
        if (dateLabel) parts.push(dateLabel);
        metaSpan.textContent = parts.join(' · ');

        li.appendChild(nameSpan);
        li.appendChild(metaSpan);
        archivesList.appendChild(li);
      }
    } catch {
      // Ignore archive load errors silently
    }
  }

  function setVaultStatus(message, isError = false) {
    if (!vaultStatusEl) return;
    vaultStatusEl.textContent = message || '';
    vaultStatusEl.classList.toggle('qf-doc-status-error', Boolean(isError));
  }

  function renderVaultRules(rules) {
    if (!vaultList) return;
    const list = Array.isArray(rules) ? rules : [];
    if (vaultSummary) {
      vaultSummary.textContent = `Saved PDF unlock keys · encrypted (${list.length})`;
    }
    clearElement(vaultList);
    if (list.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'hint';
      empty.textContent = 'No saved PDF unlock keys yet.';
      vaultList.appendChild(empty);
      return;
    }
    for (const rule of list) {
      if (!rule || typeof rule !== 'object' || !rule.id) continue;
      const li = document.createElement('li');
      li.className = 'qf-doc-archive-item';

      const infoSpan = document.createElement('span');
      const labelText = String(rule.label || 'Saved key');
      const matchText = typeof rule.matchPattern === 'string' && rule.matchPattern ? ` · matches "${rule.matchPattern}"` : '';
      infoSpan.textContent = `${labelText}${matchText}`;

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'quiet';
      removeBtn.textContent = 'Remove';
      removeBtn.addEventListener('click', () => {
        void handleDeleteVaultRule(String(rule.id));
      });

      li.appendChild(infoSpan);
      li.appendChild(removeBtn);
      vaultList.appendChild(li);
    }
  }

  async function loadVaultRules() {
    if (!vaultList) return;
    try {
      const res = await fetch(VAULT_URL, { credentials: 'same-origin' });
      if (!res.ok) return;
      const data = await res.json();
      renderVaultRules(data?.rules);
    } catch {
      // Ignore vault load errors silently
    }
  }

  async function handleSaveVaultRule() {
    const label = vaultLabelInput ? vaultLabelInput.value.trim() : '';
    const matchPattern = vaultMatchInput ? vaultMatchInput.value.trim() : '';
    const secret = vaultSecretInput ? vaultSecretInput.value : '';
    if (!label) {
      setVaultStatus('Please enter a label for this key.', true);
      return;
    }
    if (!secret || !secret.trim()) {
      setVaultStatus('Please enter the PDF password to save.', true);
      return;
    }
    if (vaultSecretInput) vaultSecretInput.value = '';
    if (vaultSaveBtn) vaultSaveBtn.disabled = true;
    setVaultStatus('Encrypting and saving key…');

    try {
      const payload = { label, secret };
      if (matchPattern) payload.matchPattern = matchPattern;
      const res = await fetch(VAULT_URL, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || 'Could not save key.');
      }
      if (vaultLabelInput) vaultLabelInput.value = '';
      if (vaultMatchInput) vaultMatchInput.value = '';
      renderVaultRules(data?.rules);
      setVaultStatus('Key saved and encrypted at rest.');
    } catch (err) {
      setVaultStatus(err instanceof Error ? err.message : 'Could not save key.', true);
    } finally {
      if (vaultSaveBtn) vaultSaveBtn.disabled = false;
    }
  }

  async function handleDeleteVaultRule(id) {
    setVaultStatus('Removing key…');
    try {
      const res = await fetch(VAULT_URL, {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || 'Could not remove key.');
      }
      renderVaultRules(data?.rules);
      setVaultStatus('Key removed.');
    } catch (err) {
      setVaultStatus(err instanceof Error ? err.message : 'Could not remove key.', true);
    }
  }

  async function openImportDialog() {
    resetPreview();
    setStatus('');
    setVaultStatus('');
    if (passwordInput) passwordInput.value = '';
    if (vaultSecretInput) vaultSecretInput.value = '';
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
    await Promise.all([loadTrackers(), loadArchives(), loadVaultRules()]);
  }

  function closeImportDialog() {
    if (passwordInput) passwordInput.value = '';
    if (vaultSecretInput) vaultSecretInput.value = '';
    resetPreview();
    if (typeof dialog.close === 'function' && dialog.open) {
      dialog.close();
    } else {
      dialog.removeAttribute('open');
    }
  }

  async function handleParse() {
    const trackerId = trackerSelect ? trackerSelect.value.trim() : '';
    const file = fileInput && fileInput.files ? fileInput.files[0] : null;
    if (!trackerId) {
      setStatus('Please select a target table first.', true);
      return;
    }
    if (!file) {
      setStatus('Please choose a CSV, TSV, JSON, or PDF file to parse.', true);
      return;
    }

    const password = passwordInput ? passwordInput.value : '';
    if (passwordInput) passwordInput.value = '';
    const archive = archiveCheckbox ? Boolean(archiveCheckbox.checked) : true;

    resetPreview();
    setStatus('Parsing and analysing file…');
    if (parseBtn) parseBtn.disabled = true;

    try {
      const base64 = await readFileAsBase64(file);
      const payload = {
        trackerId,
        fileName: file.name,
        mimeType: file.type || 'application/octet-stream',
        base64,
        archive,
      };
      if (password) {
        payload.password = password;
      }

      const res = await fetch(PARSE_URL, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || data?.message || 'Could not parse the selected file.');
      }

      activePreviewId = data.previewId || null;
      const total = Number(data.totalParsed ?? 0);
      const fresh = Number(data.newRowCount ?? 0);
      const dupes = Number(data.duplicateCount ?? 0);
      const targetName = data.targetTable || 'selected table';

      setStatus(
        `Parsed ${total} rows for ${targetName}: ${fresh} new, ${dupes} duplicate${dupes === 1 ? '' : 's'} skipped.`,
      );
      renderInsights(data.insights);
      renderPreviewTable(data.sampleRows);

      if (commitBtn && activePreviewId) {
        commitBtn.textContent = fresh > 0 ? `Approve & Import (${fresh})` : 'Approve & Import';
        commitBtn.hidden = false;
      }
      if (archive) {
        void loadArchives();
      }
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Failed to parse file.', true);
    } finally {
      if (parseBtn) parseBtn.disabled = false;
    }
  }

  async function handleCommit() {
    if (!activePreviewId) return;
    if (commitBtn) commitBtn.disabled = true;
    setStatus('Importing approved rows…');

    try {
      const res = await fetch(COMMIT_URL, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ previewId: activePreviewId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || data?.message || 'Import failed.');
      }

      const imported = Number(data.imported ?? 0);
      const skipped = Number(data.skippedDuplicates ?? 0);
      const tableName = data.tableName || 'table';

      activePreviewId = null;
      if (commitBtn) commitBtn.hidden = true;
      setStatus(
        `Imported ${imported} row${imported === 1 ? '' : 's'} into ${tableName}${skipped > 0 ? ` (${skipped} duplicates skipped)` : ''}.`,
      );

      window.dispatchEvent(
        new CustomEvent('vantage:data-updated', {
          detail: { source: 'document-import', tableName, imported, skippedDuplicates: skipped },
        }),
      );
      void loadArchives();
    } catch (err) {
      if (commitBtn) commitBtn.disabled = false;
      setStatus(err instanceof Error ? err.message : 'Could not complete import.', true);
    }
  }

  if (openBtn) {
    openBtn.addEventListener('click', () => {
      void openImportDialog();
    });
  }
  if (closeBtn) {
    closeBtn.addEventListener('click', closeImportDialog);
  }
  if (cancelBtn) {
    cancelBtn.addEventListener('click', closeImportDialog);
  }
  if (parseBtn) {
    parseBtn.addEventListener('click', () => {
      void handleParse();
    });
  }
  if (commitBtn) {
    commitBtn.addEventListener('click', () => {
      void handleCommit();
    });
  }
  if (vaultSaveBtn) {
    vaultSaveBtn.addEventListener('click', () => {
      void handleSaveVaultRule();
    });
  }

  // Also add an "Import CSV / PDF" button inside #connectors-settings
  const connectorsSection = document.getElementById('connectors-settings');
  if (connectorsSection && !document.getElementById('connectors-doc-import-btn')) {
    const syncBtn = document.getElementById('connectors-sync-btn');
    const actionRow = syncBtn ? syncBtn.parentElement : connectorsSection;
    if (actionRow) {
      const btn = document.createElement('button');
      btn.id = 'connectors-doc-import-btn';
      btn.type = 'button';
      btn.className = 'quiet';
      btn.textContent = 'Import CSV / PDF';
      btn.addEventListener('click', () => {
        const settingsDialog = document.getElementById('settings-dialog');
        if (settingsDialog && typeof settingsDialog.close === 'function' && settingsDialog.open) {
          settingsDialog.close();
        }
        void openImportDialog();
      });
      actionRow.appendChild(btn);
    }
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initDocumentImport, { once: true });
} else {
  initDocumentImport();
}
