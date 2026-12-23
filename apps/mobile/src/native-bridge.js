/**
 * Thin native capability bridge for Capacitor iOS/Android shells.
 * Loaded synchronously at the top of <head> so window.fetch is patched
 * before any dashboard ES module executes.
 * Code knows shapes; stored data knows subjects.
 */
(function () {
  const DEFAULT_SERVER_URL = 'https://vantage.example.com';
  const SERVER_URL_KEY = 'vantage_server_url';
  const AI_CONSENT_KEY = 'vantage_ai_consent_at';
  const BIOMETRIC_LOCK_KEY = 'vantage_biometric_lock';

  function getCapacitor() {
    return typeof window !== 'undefined' ? window.Capacitor : undefined;
  }

  function isNativeApp() {
    const cap = getCapacitor();
    return Boolean(cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform());
  }

  function getConfiguredServerUrl() {
    try {
      return localStorage.getItem(SERVER_URL_KEY) || DEFAULT_SERVER_URL;
    } catch {
      return DEFAULT_SERVER_URL;
    }
  }

  function setConfiguredServerUrl(url) {
    const normalized = String(url || DEFAULT_SERVER_URL).trim().replace(/\/+$/, '');
    localStorage.setItem(SERVER_URL_KEY, normalized);
    return normalized;
  }

  function getAiConsentTimestamp() {
    try {
      return localStorage.getItem(AI_CONSENT_KEY) || '';
    } catch {
      return '';
    }
  }

  function setAiConsent(allowed) {
    try {
      if (allowed) {
        localStorage.setItem(AI_CONSENT_KEY, new Date().toISOString());
      } else {
        localStorage.removeItem(AI_CONSENT_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }

  function isBiometricLockEnabled() {
    try {
      return localStorage.getItem(BIOMETRIC_LOCK_KEY) === '1';
    } catch {
      return false;
    }
  }

  function setBiometricLockEnabled(enabled) {
    try {
      if (enabled) localStorage.setItem(BIOMETRIC_LOCK_KEY, '1');
      else localStorage.removeItem(BIOMETRIC_LOCK_KEY);
    } catch {
      // Ignore storage errors
    }
  }

  async function getAuthToken() {
    const plugin = getCapacitor()?.Plugins?.VantageAuth;
    if (plugin && typeof plugin.getToken === 'function') {
      const res = await plugin.getToken();
      return res?.token || null;
    }
    return null;
  }

  async function setAuthToken(token) {
    const plugin = getCapacitor()?.Plugins?.VantageAuth;
    if (plugin && typeof plugin.setToken === 'function') {
      await plugin.setToken({ token });
      return true;
    }
    return false;
  }

  async function clearAuthToken() {
    const plugin = getCapacitor()?.Plugins?.VantageAuth;
    if (plugin && typeof plugin.clearToken === 'function') {
      await plugin.clearToken();
      return true;
    }
    return false;
  }

  async function verifyBiometric(reason = 'Unlock Vantage') {
    const plugin = getCapacitor()?.Plugins?.VantageAuth;
    if (plugin && typeof plugin.verifyBiometric === 'function') {
      const res = await plugin.verifyBiometric({ reason });
      return Boolean(res?.verified);
    }
    return true;
  }

  async function triggerHaptic(style = 'light') {
    const haptics = getCapacitor()?.Plugins?.Haptics;
    if (haptics && typeof haptics.impact === 'function') {
      try {
        await haptics.impact({ style: style.toUpperCase() });
      } catch {
        // Ignore haptics errors on unsupported simulators
      }
    }
  }

  async function speakNative(text) {
    const speech = getCapacitor()?.Plugins?.VantageSpeech;
    if (speech && typeof speech.speak === 'function') {
      await speech.speak({ text });
      return true;
    }
    return false;
  }

  async function syncDeviceConnectors(days = 3, preferredSource = '') {
    const plugin = getCapacitor()?.Plugins?.VantageHealthSync;
    if (!plugin || typeof plugin.syncRecent !== 'function') {
      return { supported: false, synced: 0, updated: 0 };
    }
    const platform = typeof getCapacitor()?.getPlatform === 'function' ? getCapacitor().getPlatform() : '';
    const defaultSource = platform === 'android' ? 'health-connect' : 'apple-health';
    const targetSource = preferredSource && (preferredSource === 'apple-health' || preferredSource === 'health-connect')
      ? preferredSource
      : defaultSource;
    const mapRes = await window.fetch('/api/v1/connectors/mappings');
    if (!mapRes.ok) return { supported: true, synced: 0, updated: 0 };
    const { mappings } = await mapRes.json();
    const metricKeys = [
      ...new Set(
        (mappings || [])
          .filter((m) => m.connector?.enabled && m.connector?.source === targetSource)
          .map((m) => m.connector.metricKey)
      )
    ];
    if (!metricKeys.length) return { supported: true, synced: 0, updated: 0 };
    await plugin.requestPermissions({ metricKeys });
    const { samples } = await plugin.syncRecent({ metricKeys, days });
    if (!Array.isArray(samples) || !samples.length) return { supported: true, synced: 0, updated: 0 };
    const syncRes = await window.fetch('/api/v1/connectors/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ samples })
    });
    const out = syncRes.ok ? await syncRes.json() : { synced: 0, updated: 0 };
    return { supported: true, ...out };
  }

  const originalFetch = typeof window !== 'undefined' && typeof window.fetch === 'function'
    ? window.fetch.bind(window)
    : null;

  function injectNativeStyles() {
    if (typeof document === 'undefined' || document.getElementById('vantage-native-ios-style')) return;
    const style = document.createElement('style');
    style.id = 'vantage-native-ios-style';
    style.textContent = `
      html, body {
        -webkit-tap-highlight-color: transparent;
        -webkit-touch-callout: none;
      }
      body {
        padding-top: env(safe-area-inset-top, 0px);
        padding-bottom: env(safe-area-inset-bottom, 0px);
      }
      dialog::backdrop {
        background: rgba(15, 23, 42, 0.45);
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
      }
      #vantage-offline-pill {
        position: fixed;
        top: calc(env(safe-area-inset-top, 12px) + 8px);
        left: 50%;
        transform: translateX(-50%);
        z-index: 9999;
        padding: 6px 14px;
        border-radius: 999px;
        font-size: 13px;
        font-weight: 600;
        background: #1e293b;
        color: #f8fafc;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.2);
        pointer-events: none;
        transition: opacity 0.2s ease;
      }
      #vantage-lock-overlay {
        position: fixed;
        inset: 0;
        z-index: 10000;
        display: grid;
        place-items: center;
        background: rgba(15, 23, 42, 0.92);
        backdrop-filter: blur(18px);
        -webkit-backdrop-filter: blur(18px);
        color: #f8fafc;
        text-align: center;
        padding: 24px;
      }
      #vantage-lock-overlay button {
        min-height: 48px;
        padding: 0 24px;
        border-radius: 12px;
        border: none;
        background: #ffffff;
        color: #0f172a;
        font-size: 16px;
        font-weight: 600;
      }
    `;
    document.head.appendChild(style);
  }

  function showOfflinePill(offline) {
    if (typeof document === 'undefined' || !document.body) return;
    let pill = document.getElementById('vantage-offline-pill');
    if (offline) {
      if (!pill) {
        pill = document.createElement('div');
        pill.id = 'vantage-offline-pill';
        pill.setAttribute('role', 'status');
        document.body.appendChild(pill);
      }
      pill.textContent = 'Offline · changes will sync when connected';
      pill.hidden = false;
    } else if (pill) {
      pill.textContent = 'Back online';
      setTimeout(() => { if (pill) pill.hidden = true; }, 1800);
    }
  }

  function wireNetworkStatus() {
    if (typeof window === 'undefined') return;
    window.addEventListener('offline', () => showOfflinePill(true));
    window.addEventListener('online', () => showOfflinePill(false));
    const net = getCapacitor()?.Plugins?.Network;
    if (net && typeof net.addListener === 'function') {
      net.addListener('networkStatusChange', (status) => {
        showOfflinePill(!status?.connected);
      });
    }
  }

  function wireNativeHaptics() {
    if (typeof document === 'undefined') return;
    document.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target.closest('button, [role="tab"]') : null;
      if (target) void triggerHaptic('light');
    }, { passive: true });
  }

  function requestAiConsentModal() {
    return new Promise((resolve) => {
      if (typeof document === 'undefined' || !document.body) {
        resolve(false);
        return;
      }
      const existing = document.getElementById('vantage-ai-consent-modal');
      if (existing) existing.remove();
      const dialog = document.createElement('dialog');
      dialog.id = 'vantage-ai-consent-modal';
      dialog.style.cssText = 'max-width:420px;width:92vw;border-radius:18px;padding:22px;border:1px solid #d0d7de;background:#fff;color:#0f172a;';
      dialog.innerHTML = `
        <div style="display:grid;gap:12px;">
          <h2 style="margin:0;font-size:1.2rem;">AI Assistant Privacy</h2>
          <p style="margin:0;font-size:0.92rem;line-height:1.45;color:#334155;">
            To answer chat requests, Vantage sends your typed or transcribed message and relevant table schemas to your configured AI model provider.
          </p>
          <p style="margin:0;font-size:0.88rem;line-height:1.4;color:#475569;">
            Dashboards, tables, goals, and offline logging work 100% without AI. You can change this anytime in Profile settings.
          </p>
          <div style="display:grid;gap:8px;margin-top:4px;">
            <button id="vantage-ai-allow" type="button" style="min-height:46px;border-radius:12px;border:none;background:#0f172a;color:#fff;font-weight:600;font-size:15px;">Allow AI Assistant</button>
            <button id="vantage-ai-manual" type="button" style="min-height:44px;border-radius:12px;border:1px solid #cbd5e1;background:#fff;color:#0f172a;font-weight:500;font-size:15px;">Use Manual Tracking Only</button>
          </div>
        </div>
      `;
      document.body.appendChild(dialog);
      dialog.showModal();
      dialog.querySelector('#vantage-ai-allow').addEventListener('click', () => {
        setAiConsent(true);
        dialog.close();
        dialog.remove();
        resolve(true);
      });
      dialog.querySelector('#vantage-ai-manual').addEventListener('click', () => {
        setAiConsent(false);
        dialog.close();
        dialog.remove();
        resolve(false);
      });
    });
  }

  function showNativeConnectModal() {
    if (typeof document === 'undefined') return;
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', showNativeConnectModal, { once: true });
      return;
    }
    const existing = document.getElementById('vantage-native-connect');
    if (existing) {
      if (!existing.open) existing.showModal();
      return;
    }
    const currentUrl = getConfiguredServerUrl();
    const dialog = document.createElement('dialog');
    dialog.id = 'vantage-native-connect';
    dialog.style.cssText = 'max-width:420px;width:92vw;border-radius:20px;padding:24px;border:1px solid #e2e8f0;background:#fff;color:#0f172a;box-shadow:0 20px 48px rgba(15,23,42,0.18);';
    dialog.innerHTML = `
      <form method="dialog" id="vantage-connect-form" style="display:grid;gap:14px;">
        <div style="display:grid;gap:4px;">
          <h2 style="margin:0;font-size:1.35rem;letter-spacing:-0.02em;">Sign in to Vantage</h2>
          <p style="margin:0;font-size:0.9rem;color:#475569;">Your 30-day session token is stored securely in iOS Keychain.</p>
        </div>
        <label style="display:grid;gap:5px;font-size:0.9rem;font-weight:500;">Username
          <input id="vantage-user-input" type="text" required autocomplete="username" autocapitalize="none" autocorrect="off" placeholder="Enter username" style="padding:12px;border-radius:10px;border:1px solid #cbd5e1;font-size:16px;">
        </label>
        <label style="display:grid;gap:5px;font-size:0.9rem;font-weight:500;">Password
          <input id="vantage-pass-input" type="password" required autocomplete="current-password" placeholder="Enter password" style="padding:12px;border-radius:10px;border:1px solid #cbd5e1;font-size:16px;">
        </label>
        <details style="font-size:0.88rem;color:#475569;">
          <summary style="cursor:pointer;font-weight:500;padding:4px 0;">Server settings (${currentUrl})</summary>
          <label style="display:grid;gap:5px;margin-top:8px;">Server URL
            <input id="vantage-server-input" type="url" required placeholder="https://vantage.yourdomain.com" value="${currentUrl}" style="padding:10px;border-radius:10px;border:1px solid #cbd5e1;font-size:15px;">
          </label>
        </details>
        <p id="vantage-connect-error" role="alert" style="margin:0;color:#b42318;font-size:0.9rem;"></p>
        <button id="vantage-connect-submit" type="submit" style="min-height:48px;border-radius:12px;font-weight:600;font-size:16px;background:#0f172a;color:#fff;border:none;">Sign In</button>
      </form>
    `;
    document.body.appendChild(dialog);
    dialog.showModal();
    const form = dialog.querySelector('#vantage-connect-form');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const errEl = dialog.querySelector('#vantage-connect-error');
      const submitBtn = dialog.querySelector('#vantage-connect-submit');
      errEl.textContent = '';
      submitBtn.disabled = true;
      submitBtn.textContent = 'Signing in…';
      const serverUrl = setConfiguredServerUrl(dialog.querySelector('#vantage-server-input').value);
      const username = dialog.querySelector('#vantage-user-input').value.trim();
      const password = dialog.querySelector('#vantage-pass-input').value;
      try {
        const res = await originalFetch(`${serverUrl}/api/v1/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.token) {
          errEl.textContent = data.error || `Sign-in failed (${res.status})`;
          submitBtn.disabled = false;
          submitBtn.textContent = 'Sign In';
          return;
        }
        await setAuthToken(data.token);
        await triggerHaptic('medium');
        dialog.close();
        window.location.reload();
      } catch (error) {
        errEl.textContent = error instanceof Error ? error.message : 'Unable to reach server';
        submitBtn.disabled = false;
        submitBtn.textContent = 'Sign In';
      }
    });
  }

  async function enforceBiometricLockIfEnabled() {
    if (!isNativeApp() || !isBiometricLockEnabled()) return;
    if (typeof document === 'undefined' || !document.body) return;
    const overlay = document.createElement('div');
    overlay.id = 'vantage-lock-overlay';
    overlay.innerHTML = `
      <div style="display:grid;gap:16px;max-width:300px;">
        <h2 style="margin:0;font-size:1.5rem;">Vantage is Locked</h2>
        <p style="margin:0;opacity:0.8;font-size:0.95rem;">Use Face ID or your device passcode to continue.</p>
        <button id="vantage-unlock-btn" type="button">Unlock with Face ID</button>
      </div>
    `;
    document.body.appendChild(overlay);
    const attemptUnlock = async () => {
      const ok = await verifyBiometric('Unlock Vantage');
      if (ok) {
        await triggerHaptic('medium');
        overlay.remove();
      }
    };
    overlay.querySelector('#vantage-unlock-btn').addEventListener('click', () => { void attemptUnlock(); });
    void attemptUnlock();
  }

  function wireComplianceControls() {
    if (typeof document === 'undefined') return;

    if (isNativeApp()) {
      const bioSection = document.getElementById('biometric-lock-section');
      const bioToggle = document.getElementById('biometric-lock-toggle');
      const bioStatus = document.getElementById('biometric-lock-status');
      const switchBtn = document.getElementById('native-switch-server-btn');
      if (bioSection) bioSection.hidden = false;
      if (bioToggle) {
        bioToggle.checked = isBiometricLockEnabled();
        bioToggle.addEventListener('change', async () => {
          if (bioToggle.checked) {
            const ok = await verifyBiometric('Enable Face ID lock for Vantage');
            if (!ok) {
              bioToggle.checked = false;
              if (bioStatus) bioStatus.textContent = 'Biometric verification was cancelled.';
              return;
            }
          }
          setBiometricLockEnabled(bioToggle.checked);
          if (bioStatus) bioStatus.textContent = bioToggle.checked ? 'Face ID / Passcode lock enabled.' : 'Device lock disabled.';
        });
      }
      if (switchBtn) {
        switchBtn.addEventListener('click', async () => {
          await clearAuthToken();
          window.location.reload();
        });
      }
    }

    const syncBtn = document.getElementById('connectors-sync-btn');
    const syncStatus = document.getElementById('connectors-status');
    if (syncBtn) {
      syncBtn.addEventListener('click', async () => {
        if (syncStatus) syncStatus.textContent = 'Syncing connected sources...';
        try {
          const res = await syncDeviceConnectors(3);
          if (!res.supported) {
            if (syncStatus) syncStatus.textContent = 'Device health sync is available in the iOS / Android app.';
          } else {
            if (syncStatus) syncStatus.textContent = `Synced ${res.synced} new, updated ${res.updated}.`;
          }
        } catch (error) {
          if (syncStatus) syncStatus.textContent = error instanceof Error ? error.message : 'Sync failed';
        }
      });
    }

    const consentToggle = document.getElementById('ai-consent-toggle');
    const consentStatus = document.getElementById('ai-consent-status');
    if (consentToggle) {
      const syncConsentUi = () => {
        const ts = getAiConsentTimestamp();
        consentToggle.checked = Boolean(ts);
        if (consentStatus) {
          consentStatus.textContent = ts ? `Enabled (${ts.slice(0, 10)})` : 'Manual tracking only (AI sharing disabled)';
        }
      };
      syncConsentUi();
      consentToggle.addEventListener('change', () => {
        setAiConsent(consentToggle.checked);
        syncConsentUi();
      });
    }

    const deleteBtn = document.getElementById('account-delete-btn');
    const deleteInput = document.getElementById('account-delete-confirm');
    const deleteStatus = document.getElementById('account-delete-status');
    if (deleteBtn && deleteInput) {
      deleteBtn.addEventListener('click', async () => {
        if (deleteInput.value.trim() !== 'DELETE') {
          if (deleteStatus) deleteStatus.textContent = 'Type DELETE in the confirmation box first.';
          return;
        }
        if (deleteStatus) deleteStatus.textContent = 'Deleting account and all data...';
        try {
          const res = await window.fetch('/api/v1/account', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ confirm: 'DELETE' })
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            if (deleteStatus) deleteStatus.textContent = data.error || `Delete failed (${res.status})`;
            return;
          }
          await clearAuthToken();
          try { localStorage.clear(); } catch { /* ignore */ }
          if (deleteStatus) deleteStatus.textContent = 'Account deleted.';
          window.location.reload();
        } catch (error) {
          if (deleteStatus) deleteStatus.textContent = error instanceof Error ? error.message : 'Delete failed';
        }
      });
    }
  }

  // Patch fetch synchronously before any ES module runs.
  // In native mode:
  // - hold /api/* requests while unauthenticated so dashboard JS never triggers location.replace('/')
  // - prompt one-time AI consent (5.1.2(i)) before first /api/chat call
  if (isNativeApp() && originalFetch) {
    window.fetch = async (input, init = {}) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
      if (url.startsWith('/api/')) {
        const base = getConfiguredServerUrl();
        const token = await getAuthToken();
        if (!base || !token) {
          showNativeConnectModal();
          return new Promise(() => {});
        }
        if (url.startsWith('/api/chat') && !getAiConsentTimestamp()) {
          const allowed = await requestAiConsentModal();
          if (!allowed) {
            return new Response(JSON.stringify({ error: 'AI assistant is disabled. Enable it in Profile settings.' }), {
              status: 403,
              headers: { 'Content-Type': 'application/json' }
            });
          }
        }
        const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
        if (!headers.has('Authorization')) {
          headers.set('Authorization', `Bearer ${token}`);
        }
        const response = await originalFetch(`${base}${url}`, { ...init, headers });
        if (response.status === 401) {
          await clearAuthToken();
          showNativeConnectModal();
          return new Promise(() => {});
        }
        return response;
      }
      return originalFetch(input, init);
    };
  }

  if (typeof window !== 'undefined') {
    window.VantageNative = {
      isNativeApp,
      getConfiguredServerUrl,
      setConfiguredServerUrl,
      getAuthToken,
      setAuthToken,
      clearAuthToken,
      verifyBiometric,
      triggerHaptic,
      speakNative,
      getAiConsentTimestamp,
      setAiConsent,
      isBiometricLockEnabled,
      setBiometricLockEnabled
    };
  }

  if (typeof document !== 'undefined') {
    const boot = async () => {
      if (isNativeApp()) {
        injectNativeStyles();
        wireNetworkStatus();
        wireNativeHaptics();
      }
      wireComplianceControls();
      if (isNativeApp()) {
        const base = getConfiguredServerUrl();
        const token = await getAuthToken();
        if (!base || !token) {
          showNativeConnectModal();
        } else {
          await enforceBiometricLockIfEnabled();
        }
      }
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => { void boot(); }, { once: true });
    } else {
      void boot();
    }
  }
})();
