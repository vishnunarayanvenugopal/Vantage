export function queueStorageKey(scope = 'default') {
  return `life-os.offline-queue.${scope || 'default'}`;
}

function attachRetryKey(path, body, retryKey) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const copy = { ...body };
  if (/^\/api\/trackers\/[0-9a-f-]{36}\/entries$/i.test(path)) {
    if (!copy.idempotencyKey && !copy.retryKey) copy.idempotencyKey = retryKey;
  } else if (path === '/api/trackers/rows') {
    if (!copy.entryId && !copy.remove && !copy.retryKey && !copy.idempotencyKey) copy.retryKey = retryKey;
  } else if (!copy.idempotencyKey && !copy.retryKey) {
    copy.idempotencyKey = retryKey;
  }
  return copy;
}

export function createOfflineQueue({
  scope = 'default',
  storage = globalThis.localStorage,
  fetchImpl = (...args) => globalThis.fetch(...args),
  getAuthHeaders,
  baseUrl = ''
} = {}) {
  const key = queueStorageKey(scope);
  let activeFlush = null;

  function list() {
    try {
      const raw = storage?.getItem(key);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter(item => item && typeof item.retryKey === 'string' && typeof item.path === 'string') : [];
    } catch {
      return [];
    }
  }

  function write(items) {
    try {
      if (!items.length) storage?.removeItem(key);
      else storage?.setItem(key, JSON.stringify(items));
    } catch {
      /* storage quota or private mode */
    }
  }

  function enqueue({ path, method = 'POST', body = {}, retryKey, createdAt }) {
    const resolvedKey = typeof retryKey === 'string' && retryKey.length >= 8 ? retryKey : globalThis.crypto.randomUUID();
    const items = list();
    const existingIndex = items.findIndex(item => item.retryKey === resolvedKey);
    const entry = {
      retryKey: resolvedKey,
      path,
      method,
      body: attachRetryKey(path, body, resolvedKey),
      createdAt: createdAt ?? new Date().toISOString()
    };
    if (existingIndex >= 0) items[existingIndex] = entry;
    else items.push(entry);
    write(items);
    return entry;
  }

  function remove(retryKey) {
    const items = list();
    const next = items.filter(item => item.retryKey !== retryKey);
    write(next);
    return next.length !== items.length;
  }

  function clear() {
    write([]);
  }

  function size() {
    return list().length;
  }

  async function flushQueue() {
    if (activeFlush) return activeFlush;
    activeFlush = (async () => {
      const pending = list();
      let flushed = 0;
      let dropped = 0;
      for (let index = 0; index < pending.length; index += 1) {
        const current = pending[index];
        const extraHeaders = typeof getAuthHeaders === 'function' ? getAuthHeaders() : {};
        const headers = { 'content-type': 'application/json', ...extraHeaders };
        let response;
        try {
          response = await fetchImpl(baseUrl + current.path, {
            method: current.method || 'POST',
            headers,
            body: JSON.stringify(current.body)
          });
        } catch {
          const remaining = pending.slice(index);
          write(remaining);
          return { flushed, dropped, remaining: remaining.length, stoppedOffline: true, authRequired: false };
        }
        if (response.status === 401) {
          const remaining = pending.slice(index);
          write(remaining);
          return { flushed, dropped, remaining: remaining.length, stoppedOffline: false, authRequired: true };
        }
        if (response.status >= 500 || response.status === 429) {
          const remaining = pending.slice(index);
          write(remaining);
          return { flushed, dropped, remaining: remaining.length, stoppedOffline: true, authRequired: false };
        }
        if (response.ok || response.status === 409) {
          flushed += 1;
        } else {
          dropped += 1;
        }
        write(pending.slice(index + 1));
      }
      return { flushed, dropped, remaining: 0, stoppedOffline: false, authRequired: false };
    })();
    try {
      return await activeFlush;
    } finally {
      activeFlush = null;
    }
  }

  async function sendOrQueue({ path, method = 'POST', body = {}, retryKey }) {
    const resolvedKey = typeof retryKey === 'string' && retryKey.length >= 8 ? retryKey : globalThis.crypto.randomUUID();
    const payload = attachRetryKey(path, body, resolvedKey);
    if (globalThis.navigator && globalThis.navigator.onLine === false) {
      enqueue({ path, method, body: payload, retryKey: resolvedKey });
      return { queued: true, retryKey: resolvedKey, data: null };
    }
    const extraHeaders = typeof getAuthHeaders === 'function' ? getAuthHeaders() : {};
    try {
      const response = await fetchImpl(baseUrl + path, {
        method,
        headers: { 'content-type': 'application/json', ...extraHeaders },
        body: JSON.stringify(payload)
      });
      if (response.status >= 502 && response.status <= 504) {
        enqueue({ path, method, body: payload, retryKey: resolvedKey });
        return { queued: true, retryKey: resolvedKey, data: null };
      }
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
      return { queued: false, retryKey: resolvedKey, data };
    } catch (error) {
      if (error instanceof TypeError || /fetch|network|offline|failed to fetch|econnrefused/i.test(String(error?.message || error))) {
        enqueue({ path, method, body: payload, retryKey: resolvedKey });
        return { queued: true, retryKey: resolvedKey, data: null };
      }
      throw error;
    }
  }

  function bindOnlineListener(target = globalThis) {
    if (typeof target?.addEventListener !== 'function') return () => {};
    const onOnline = () => { void flushQueue(); };
    target.addEventListener('online', onOnline);
    return () => { target.removeEventListener?.('online', onOnline); };
  }

  return { key, list, size, enqueue, remove, clear, flushQueue, sendOrQueue, bindOnlineListener };
}
