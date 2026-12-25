/**
 * Zero-dependency OAuth 2.0 Authorization Code + PKCE Google sign-in via Auth0
 * AND Bidirectional QR Scan-to-Login (scan from Telegram / Mini App / Phone Camera).
 * Code knows shapes; stored data knows subjects.
 */
(async function () {
  const VERIFIER_KEY = 'vantage_auth0_pkce_verifier';
  const STATE_KEY = 'vantage_auth0_pkce_state';

  function base64Url(bytes) {
    let str = '';
    for (const b of bytes) str += String.fromCharCode(b);
    return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  async function createPkce() {
    const verifierBytes = new Uint8Array(32);
    crypto.getRandomValues(verifierBytes);
    const verifier = base64Url(verifierBytes);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const challenge = base64Url(new Uint8Array(digest));
    const stateBytes = new Uint8Array(16);
    crypto.getRandomValues(stateBytes);
    const state = base64Url(stateBytes);
    return { verifier, challenge, state };
  }

  const cfgRes = await fetch('/api/v1/auth/config').catch(() => null);
  const cfg = cfgRes && cfgRes.ok ? await cfgRes.json().catch(() => ({})) : {};

  // --- QR Scan-to-Login Widget & Modal ---
  let qrPollTimer = null;

  function stopQrPolling() {
    if (qrPollTimer) {
      clearInterval(qrPollTimer);
      qrPollTimer = null;
    }
  }

  async function openQrLoginModal(nextPath) {
    stopQrPolling();
    let modal = document.getElementById('vantage-qr-login-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'vantage-qr-login-modal';
      modal.style.cssText =
        'position:fixed;inset:0;z-index:9999;background:rgba(15,23,42,0.68);backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;padding:16px;';
      document.body.appendChild(modal);
    }
    modal.hidden = false;
    modal.innerHTML =
      '<div style="background:#ffffff;color:#0f172a;border-radius:18px;max-width:360px;width:100%;padding:22px;box-shadow:0 24px 50px rgba(0,0,0,0.28);text-align:center;font-family:system-ui,-apple-system,sans-serif">' +
      '<div style="font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#4f46e5;margin-bottom:6px">Instant Phone Sign-In</div>' +
      '<h3 style="margin:0 0 6px;font-size:19px">Scan with Telegram or Camera</h3>' +
      '<p style="margin:0 0 14px;font-size:13px;color:#475569;line-height:1.45">Point your phone camera or Vantage Telegram Mini App scanner at this QR code and tap <strong>Approve</strong>.</p>' +
      '<div id="vantage-qr-svg-box" style="width:216px;height:216px;margin:0 auto 12px;padding:10px;border-radius:14px;border:1px solid #e2e8f0;display:flex;align-items:center;justify-content:center;background:#fff">Generating QR…</div>' +
      '<div id="vantage-qr-status" style="font-size:13px;font-weight:600;color:#334155;margin-bottom:14px">Waiting for scan…</div>' +
      '<div style="display:flex;gap:8px;justify-content:center">' +
      '<button type="button" id="vantage-qr-refresh" style="padding:8px 14px;border-radius:10px;border:1px solid #cbd5e1;background:#f8fafc;color:#0f172a;font-size:13px;font-weight:600;cursor:pointer">Refresh QR</button>' +
      '<button type="button" id="vantage-qr-close" style="padding:8px 14px;border-radius:10px;border:none;background:#e2e8f0;color:#0f172a;font-size:13px;font-weight:600;cursor:pointer">Close</button>' +
      '</div></div>';

    modal.querySelector('#vantage-qr-close').addEventListener('click', () => {
      stopQrPolling();
      modal.hidden = true;
    });
    modal.querySelector('#vantage-qr-refresh').addEventListener('click', () => {
      void openQrLoginModal(nextPath);
    });

    const box = modal.querySelector('#vantage-qr-svg-box');
    const st = modal.querySelector('#vantage-qr-status');
    try {
      const res = await fetch('/api/v1/auth/qr/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nextPath: nextPath || '/personal-dashboard' })
      });
      const data = await res.json();
      if (!res.ok || !data.challengeId || !data.svg) {
        box.textContent = 'QR login unavailable';
        st.textContent = data.error || 'Could not create QR code.';
        return;
      }
      box.innerHTML = data.svg;
      const svgEl = box.querySelector('svg');
      if (svgEl) {
        svgEl.style.width = '100%';
        svgEl.style.height = '100%';
      }

      qrPollTimer = setInterval(async () => {
        try {
          const pollRes = await fetch(`/api/v1/auth/qr/poll?id=${encodeURIComponent(data.challengeId)}`, {
            cache: 'no-store'
          });
          const pollData = await pollRes.json().catch(() => ({}));
          if (pollData.status === 'approved') {
            stopQrPolling();
            st.style.color = '#16a34a';
            st.textContent = 'Approved! Signing you in…';
            window.location.replace(pollData.nextPath || '/personal-dashboard');
          } else if (pollData.status === 'denied') {
            stopQrPolling();
            st.style.color = '#dc2626';
            st.textContent = 'Sign-in was declined on phone.';
          } else if (pollData.status === 'expired') {
            stopQrPolling();
            st.style.color = '#d97706';
            st.textContent = 'QR expired — tap Refresh QR.';
          }
        } catch {
          // Keep polling on transient network blip
        }
      }, 1600);
    } catch {
      box.textContent = 'Network error';
      st.textContent = 'Unable to reach server.';
    }
  }

  function mountLoginButtons() {
    const loginForm = document.getElementById('login-form');
    if (loginForm && !document.getElementById('vantage-extra-auth-wrap')) {
      const wrap = document.createElement('div');
      wrap.id = 'vantage-extra-auth-wrap';
      wrap.className = 'google-auth-wrap';
      const buttons = [];
      if (cfg.auth0Enabled && cfg.domain && cfg.clientId) {
        buttons.push('<button id="google-auth0-btn" type="button" class="secondary google-auth-btn">Continue with Google</button>');
      }
      if (cfg.qrLoginEnabled !== false) {
        buttons.push('<button id="qr-telegram-auth-btn" type="button" class="secondary google-auth-btn" style="margin-top:8px">📱 Sign in with Telegram QR</button>');
      }
      if (buttons.length) {
        wrap.innerHTML = `<div class="google-auth-divider"><span></span><em>or</em><span></span></div>${buttons.join('')}`;
        loginForm.insertAdjacentElement('afterend', wrap);
      }
      const qrBtn = wrap.querySelector('#qr-telegram-auth-btn');
      if (qrBtn) {
        qrBtn.addEventListener('click', () => {
          void openQrLoginModal('/personal-dashboard');
        });
      }
    }

    // Also add a "QR Sign in" trigger next to landing page Sign in nav if present
    const landingNavSignIn = document.getElementById('landing-nav-signin');
    if (landingNavSignIn && cfg.qrLoginEnabled !== false && !document.getElementById('landing-qr-signin')) {
      const btn = document.createElement('button');
      btn.id = 'landing-qr-signin';
      btn.type = 'button';
      btn.className = landingNavSignIn.className;
      btn.style.marginRight = '8px';
      btn.textContent = 'Scan QR';
      btn.addEventListener('click', () => {
        void openQrLoginModal('/personal-dashboard');
      });
      landingNavSignIn.insertAdjacentElement('beforebegin', btn);
    }
  }

  mountLoginButtons();

  if (!cfg.auth0Enabled || !cfg.domain || !cfg.clientId) return;

  const redirectUri = `${window.location.origin}/`;

  // 1. Handle Auth0 redirect callback (?code=...&state=...)
  const params = new URLSearchParams(window.location.search);
  const code = params.get('code');
  const returnedState = params.get('state');
  const authError = params.get('error_description') || params.get('error');
  const statusEl = document.getElementById('status');

  if (authError && statusEl) {
    statusEl.hidden = false;
    statusEl.textContent = authError;
  }

  if (code && returnedState) {
    const savedState = sessionStorage.getItem(STATE_KEY);
    const verifier = sessionStorage.getItem(VERIFIER_KEY);
    sessionStorage.removeItem(STATE_KEY);
    sessionStorage.removeItem(VERIFIER_KEY);
    window.history.replaceState({}, '', '/');

    if (!verifier || savedState !== returnedState) {
      if (statusEl) { statusEl.hidden = false; statusEl.textContent = 'Sign-in state mismatch. Please try again.'; }
      return;
    }

    try {
      const tokenRes = await fetch(`https://${cfg.domain}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          client_id: cfg.clientId,
          code_verifier: verifier,
          code,
          redirect_uri: redirectUri
        })
      });
      const tokenData = await tokenRes.json().catch(() => ({}));
      if (!tokenRes.ok || !tokenData.access_token) {
        if (statusEl) { statusEl.hidden = false; statusEl.textContent = tokenData.error_description || 'Google sign-in failed.'; }
        return;
      }
      const loginRes = await fetch('/api/v1/auth/auth0', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessToken: tokenData.access_token })
      });
      const loginData = await loginRes.json().catch(() => ({}));
      if (!loginRes.ok) {
        if (statusEl) { statusEl.hidden = false; statusEl.textContent = loginData.error || 'Account not authorized.'; }
        return;
      }
      window.location.replace('/personal-dashboard');
      return;
    } catch (error) {
      if (statusEl) { statusEl.hidden = false; statusEl.textContent = error instanceof Error ? error.message : 'Google sign-in failed.'; }
      return;
    }
  }

  async function startGoogleLogin(forceSelectAccount = true) {
    const { verifier, challenge, state } = await createPkce();
    sessionStorage.setItem(VERIFIER_KEY, verifier);
    sessionStorage.setItem(STATE_KEY, state);
    const authorizeUrl = new URL(`https://${cfg.domain}/authorize`);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', cfg.clientId);
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    authorizeUrl.searchParams.set('scope', 'openid profile email');
    authorizeUrl.searchParams.set('connection', 'google-oauth2');
    if (forceSelectAccount) {
      authorizeUrl.searchParams.set('prompt', 'select_account');
    }
    authorizeUrl.searchParams.set('code_challenge', challenge);
    authorizeUrl.searchParams.set('code_challenge_method', 'S256');
    authorizeUrl.searchParams.set('state', state);
    window.location.assign(authorizeUrl.toString());
  }

  document.querySelectorAll('[data-google-login]').forEach((el) => {
    el.addEventListener('click', (event) => {
      event.preventDefault();
      void startGoogleLogin(true);
    });
  });

  if (params.get('login') === 'google' && !code && !authError) {
    void startGoogleLogin(true);
    return;
  }

  const googleBtn = document.getElementById('google-auth0-btn');
  if (googleBtn) {
    googleBtn.addEventListener('click', () => { void startGoogleLogin(); });
  }
})();
