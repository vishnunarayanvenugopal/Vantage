/**
 * Zero-dependency OAuth 2.0 Authorization Code + PKCE Google sign-in via Auth0.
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
  if (!cfgRes || !cfgRes.ok) return;
  const cfg = await cfgRes.json().catch(() => ({}));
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

  // Bind any explicit [data-google-login] triggers (e.g. on the landing page)
  document.querySelectorAll('[data-google-login]').forEach((el) => {
    el.addEventListener('click', (event) => {
      event.preventDefault();
      void startGoogleLogin(true);
    });
  });

  // Auto-trigger Google sign-in when invited or switching accounts via /?login=google
  if (params.get('login') === 'google' && !code && !authError) {
    void startGoogleLogin(true);
    return;
  }

  // 2. Render "Continue with Google" button below #login-form
  const loginForm = document.getElementById('login-form');
  if (!loginForm || document.getElementById('google-auth0-btn')) return;

  const wrap = document.createElement('div');
  wrap.className = 'google-auth-wrap';
  wrap.innerHTML = `
    <div class="google-auth-divider"><span></span><em>or</em><span></span></div>
    <button id="google-auth0-btn" type="button" class="secondary google-auth-btn">Continue with Google</button>
  `;
  loginForm.insertAdjacentElement('afterend', wrap);

  wrap.querySelector('#google-auth0-btn').addEventListener('click', () => { void startGoogleLogin(); });
})();
