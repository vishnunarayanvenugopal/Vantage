# Vantage — Mobile Apps (iOS Xcode + Android) & 20-User Zero-Cost Cloud Hosting Plan

> **Purpose**: Complete handoff blueprint so development can continue seamlessly on another Mac with **Xcode** installed.
> Read alongside `AGENTS.md`, `governance/data-driven-design.md`, `.cursor/rules/data-driven.mdc`, and `HANDOFF.md`.

---

## 1. Non-Negotiable Architecture Rules on Mobile & Cloud

1. **Code knows shapes; stored data knows subjects (`governance/data-driven-design.md`)**:
   - Native Swift (iOS) and Kotlin (Android) plugins must **never** hardcode subject/domain names (`weight`, `calories`, `protein`, `bench press`, `lats`, `sleep`, `finance`).
   - Native device bridges emit generic shape payloads (`{ source, metricKey, onDate, values, retryKey }`), which map into user trackers solely via user-owned `table_settings` / `tracker_contracts`.
   - Every dashboard and tracker renders through the shared common legos in `apps/health-web/public/legos/*.js` + `apps/health-web/src/blocks.json`.
2. **Zero-Token Release Gate First**:
   - Every phase ships with deterministic Vitest + Playwright + build/static checks (`0` LLM tokens) before activation.
   - Current baseline gate (`Phase M1`): `node tooling/eval-phase-m1.mjs` (`11/11` gates, `68/68` checks, `0` tokens).

---

## 2. What Is Already Done (Phase M1 — Completed & Live)

- **Mobile Bearer Auth & Session Management (`apps/health-web/src/server.ts`)**:
  - `POST /api/v1/login` issues a 30-day high-entropy Bearer token stored hashed (`SHA-256`) in `device_logins`.
  - `POST /api/v1/logout` revokes only that device's Bearer token.
  - Strict workspace isolation via Postgres Row-Level Security (`app.workspace`), verified by Alice/Bob isolation tests (`tests/phase-m1-mobile-auth.test.ts`).
- **Reverse-Proxy HTTPS & Native WebView Origin Support**:
  - Trusts `X-Forwarded-Proto: https` when behind Caddy / Cloud Run TLS termination.
  - Allows `capacitor://localhost` and `http://localhost` origins for Bearer-authenticated native mobile clients while keeping strict `Origin` CSRF checks for cookie browsers.
- **App Store Guideline `5.1.1(v)` Account Deletion Backend**:
  - `DELETE /api/v1/account` deletes all workspace domain rows, layouts, memory, threads, and device tokens inside a single transaction.
- **Offline Mutation Queue & Idempotency**:
  - `apps/health-web/public/mobile-offline-queue.js` queues writes offline with a UUID `retryKey` and flushes on reconnect.
  - `apps/health-web/src/trackers.ts` enforces canonical JSONB `retryKey` idempotency (`200` replay on identical retry, `409` on tampered payload).
- **Linux / Cloud Speech Fallback**:
  - `/api/speech` gracefully returns `{ supported: false }` on Linux/Cloud containers instead of failing when macOS `/usr/bin/say` is absent.
- **Mobile-Responsive UI & Common Legos**:
  - Verified at `375×667` (iPhone SE), `393×852` (iPhone 15 Pro), `412×915` (Pixel 7), `768×1024` (iPad), and `1280×800` (Desktop) with `0px` horizontal bleed, zero card overlap on 41-card boards, and `>= 44px` mobile tap targets.

---

## 3. Phase M2 — iOS Native App in Xcode (Capacitor Shared Architecture)

### 3.1 Why Capacitor + Native Swift Plugins (Instead of Bare WebView or Full SwiftUI Rewrite)
- **92%+ Code Reuse**: Every new common lego (`ui.region-map@1`, `ui.focus-now@1`, `ui.matrix@1`, `ui.table@1`, charts), chat streaming update, and layout spec works identically on Web, iOS, and Android with zero duplicate UI code.
- **Passes Apple Guideline `4.2` (Minimum Functionality)**: Unlike a remote URL wrapper, Capacitor bundles the static UI shell inside the `.ipa` for instant offline launch and pairs it with genuine native iOS capabilities (Keychain + Face ID, `SFSpeechRecognizer`, HealthKit generic sync, WidgetKit / App Intents, native haptics).
- **Replaces Legacy Prototype**: Archives/replaces the old Google-Sheets-specific Swift prototype in `ios/Vantage` with the real data-driven Vantage app.

### 3.2 Directory & Build Layout to Create on the Xcode Mac
```text
apps/mobile/
  package.json              # @capacitor/core, @capacitor/cli, @capacitor/ios, @capacitor/android
  capacitor.config.ts       # appId: "app.vantage.personal", appName: "Vantage", webDir: "dist"
  scripts/stage-web.mjs     # Copies apps/health-web/public/* + mobile bootstrap config into apps/mobile/dist
  src/native-bridge.js      # Thin capability detector (Keychain token inject, Face ID, native STT/TTS, haptics)
  ios/                      # Xcode workspace (`npx cap open ios`)
    App/App/
      PrivacyInfo.xcprivacy # Required Reason API manifest (UserDefaults, FileTimestamp, etc.)
      Plugins/
        VantageAuthPlugin.swift       # iOS Keychain + LocalAuthentication (Face ID / Touch ID)
        VantageSpeechPlugin.swift     # On-device SFSpeechRecognizer + AVSpeechSynthesizer
        VantageHealthSyncPlugin.swift # Generic HealthKit -> { source, metricKey, onDate, values, retryKey }
      Widgets/
        VantageQuickLogWidget.swift   # WidgetKit + AppIntents generic tracker quick-log
```

### 3.3 Step-by-Step Xcode Implementation Checklist

1. **Scaffold Capacitor Workspace (`apps/mobile`)**:
   ```bash
   mkdir -p apps/mobile
   cd apps/mobile
   corepack pnpm add @capacitor/core @capacitor/ios @capacitor/haptics @capacitor/network
   corepack pnpm add -D @capacitor/cli
   npx cap init Vantage app.vantage.personal --web-dir dist
   node scripts/stage-web.mjs
   npx cap add ios
   ```
2. **Server Endpoint Selector + Keychain Bearer Injection (`VantageAuthPlugin.swift`)**:
   - On first launch in native iOS mode, show a clean **"Connect Server"** field (defaults to your hosted Vantage HTTPS URL, e.g. `https://vantage.yourdomain.com`, or local dev URL).
   - Sign in via `POST /api/v1/login`. Store the returned 30-day `token` in **iOS Keychain** (`kSecClassGenericPassword`, `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`) — **never** in `localStorage` or `UserDefaults`.
   - Attach `Authorization: Bearer <token>` on all `/api/*` `fetch` and SSE requests.
   - Optional **Face ID / Passcode Lock** toggle using `LAContext().evaluatePolicy(.deviceOwnerAuthentication, ...)`.
3. **In-App Account Deletion UI (Apple Guideline `5.1.1(v)` — Mandatory)**:
   - Inside `#settings-dialog` (`Profile settings`), add a **"Delete account & all data"** section with a two-step confirmation dialog (`Type DELETE to confirm`).
   - Calls `DELETE /api/v1/account`, clears the iOS Keychain token, wipes IndexedDB offline queue, and returns to the login screen.
4. **Third-Party AI Data Consent Modal (Apple Guidelines `5.1.1(i)` & `5.1.2(i)` — Mandatory)**:
   - Before the user's first chat message is sent to a cloud LLM transport, show a one-time clear disclosure sheet:
     - *What is sent*: typed/transcribed message text and relevant tracker schema/summary context.
     - *Who receives it*: the configured AI model provider (e.g., Google Gemini API).
     - *Choice*: **Allow AI Assistant** vs **Use Manual Tracking Only** (app remains 100% functional for dashboards, trackers, and offline logging without AI).
   - Persist consent choice in user settings (`ai_consent_at`) and allow revoking anytime in `Profile settings`.
5. **Native iOS Voice Input & Reply Playback (`VantageSpeechPlugin.swift`)**:
   - Uses `SFSpeechRecognizer` (on-device recognition preferred) and `AVSpeechSynthesizer` so voice logging and spoken replies work natively on iPhone/iPad even when hosted on Linux Cloud.
6. **Generic HealthKit Opt-In Bridge (`VantageHealthSyncPlugin.swift`)**:
   - Reads only user-approved `HKQuantityType` / `HKCategoryType` samples and converts them to generic `{ metricKey, unit, onDate, value, retryKey }` records mapped via `table_settings` (zero subject logic in generic app code).
   - Add required non-medical disclaimer in Health/Fitness views: *"Vantage organizes personal self-tracking records and is not a medical device or clinical advisor."*
7. **Apple App Store Submission & Privacy Checklist**:
   - [ ] `PrivacyInfo.xcprivacy` included in Xcode target (declares Required Reason APIs; `NSPrivacyTracking = false`, empty `NSPrivacyTrackingDomains`).
   - [ ] `Info.plist` usage strings written in plain, specific user-facing language:
     - `NSFaceIDUsageDescription`
     - `NSMicrophoneUsageDescription`
     - `NSSpeechRecognitionUsageDescription`
     - `NSHealthShareUsageDescription` (if HealthKit plugin enabled)
   - [ ] App Transport Security (`NSAppTransportSecurity`) enforces HTTPS (`NSAllowsArbitraryLoads = false`; localhost exception only in Debug build configuration).
   - [ ] **Guideline `4.8` (Sign in with Apple)**: Not required as long as Vantage uses exclusively first-party username/password auth. If Google/social OAuth is ever added, add Sign in with Apple at the same time.
   - [ ] Public Privacy Policy URL & Support URL linked on both the login screen and App Store Connect.

### 3.4 Phase M2 Zero-Token Automated Evaluation (`tooling/eval-phase-m2-ios.mjs`)
Run before TestFlight / App Store archive (`0` LLM tokens):
1. `node tooling/eval-phase-m1.mjs` (all 11 web + API + mobile viewport + RLS gates pass).
2. **Swift Subject-Leak Guardrail**: Scans `apps/mobile/ios/**/*.swift` to verify zero hardcoded tracker/subject names outside isolated HealthKit unit-mapping data JSON.
3. **App Store Static Compliance Gate**: Parses `Info.plist` and `PrivacyInfo.xcprivacy` via `/usr/libexec/PlistBuddy` / `plutil -lint` to assert:
   - `NSAllowsArbitraryLoads` is absent/`false` in Release,
   - `NSPrivacyTracking` is `false`,
   - All required `*UsageDescription` keys exist and are non-empty,
   - Account deletion (`DELETE /api/v1/account`) and AI consent UI hooks exist in staged `dist/`.
4. **Xcode Simulator Build Gate**:
   ```bash
   xcodebuild -workspace apps/mobile/ios/App/App.xcworkspace \
     -scheme App \
     -configuration Release \
     -sdk iphonesimulator \
     -destination 'generic/platform=iOS Simulator' \
     CODE_SIGNING_ALLOWED=NO build
   ```

---

## 4. Phase M3 — Android App Reuse Plan (`npx cap add android`)

Once Phase M2 is verified on iOS, Android reuses **100% of `apps/mobile/dist` + TypeScript bridge**:
1. `cd apps/mobile && corepack pnpm add @capacitor/android && npx cap add android`
2. Implement matching Kotlin plugins (`VantageAuthPlugin.kt` using Android `EncryptedSharedPreferences` + `BiometricPrompt`; `VantageSpeechPlugin.kt` using `android.speech.SpeechRecognizer` + `TextToSpeech`; optional `HealthConnectClient` generic sync).
3. Target `compileSdk = 35` / `targetSdk = 35`, complete Google Play Data Safety form + in-app + web account deletion link, and verify with `./gradlew assembleRelease` (`0` LLM tokens).

---

## 5. 20-User Zero-Out-of-Pocket Hosting Plan (Google AI Ultra `$40/month` Credit)

### 5.1 Activating Your `$40/month` Credit Safely
1. In Google AI Studio / Developer Program benefits, click **Create Google Cloud Billing Account** (`Expiring Dec 1, 2027`), then return and click **Activate / Claim `$40` monthly credit**.
2. Immediately go to **Google Cloud Console → Billing → Budgets & alerts** and create a budget:
   - **Amount**: `$35.00 / month` (leaves a `$5` safety buffer below your `$40` monthly credit)
   - **Alert thresholds**: `50%` (`$17.50`), `80%` (`$28.00`), `100%` (`$35.00`).

### 5.2 Recommended Architecture (`~$14–$17/month` Covered 100% by Credit = `₹0` Out-of-Pocket)

For **20 users**, a single right-sized GCE VM in **Mumbai (`asia-south1`)** is simpler, cheaper, and avoids serverless cold starts or Cloud SQL fixed fees (`Cloud SQL` alone costs ~$10–$35/mo, whereas Postgres 16 on persistent SSD inside the VM costs `$0` extra compute):

```
[ iPhone / Android / Web Clients ]
               │  HTTPS (TLS 1.3, HTTP/2, SSE flush)
               ▼
[ GCP Compute Engine: e2-small (2 vCPU, 2 GB RAM) in asia-south1 (~$13.50/mo) ]
  ├─ Caddy Reverse Proxy (:443 -> 127.0.0.1:4180, auto Let's Encrypt cert, X-Forwarded-Proto: https)
  ├─ Vantage Release Server (127.0.0.1:4180, ETag static cache, Bearer + Cookie auth)
  ├─ Postgres 16 (loopback 127.0.0.1:5432 on 30 GB Balanced Persistent Disk ~$3.00/mo, RLS per workspace)
  └─ Nightly cron -> `pg_dump | zstd` encrypted backup to Google Cloud Storage (~$0.20/mo)
```

- **Estimated Monthly GCP Bill**: `~$16.70 / month` → **100% absorbed by the `$40/month` credit (`$0` billed to card)**, leaving `~$23/month` of unused credit!

### 5.3 Multi-User Setup & Model-Free Mode for 20 Users

1. **Isolated Multi-User Accounts (Already Supported by Schema + RLS!)**:
   - `server.ts` already maps each user account (`username`, `salt`, `digest`, `workspace`) to its own isolated `workspace` string and sets `SET LOCAL app.workspace = ...` on Postgres queries with Row-Level Security (`tests/phase-m1-mobile-auth.test.ts` proves User A can never read/modify User B's rows or layouts).
   - **Small CLI to add before launch (`tooling/provision-user.mjs`)**: Generates `scrypt` salt+digest + unique `workspace` ID for each of your 20 invited users (or adds an invite-code signup endpoint).
2. **Running Without an LLM (`0` Model Cost)**:
   - Leave `LIFE_OS_COMPOSER_COMMAND_JSON` unset on the server.
   - All 20 users get full access to dashboards (`Body building`, `Goals and ambitions`, custom boards), trackers, spreadsheet entry, offline mobile logging, search/sort, `ui.focus-now@1` 2-min timer, and **Profile settings → Import/Export** starter templates (`setup-export` / `setup-import` in `personal-dashboard.html`) at **`$0.00` token cost**.
3. **Optional Later Upgrade — Enable Gemini Flash for All 20 Users Still Inside `$0` Out-of-Pocket**:
   - Because `$40/mo credit − $16.70/mo VM = ~$23.30/mo remaining GCP credit`, and our chat harness now caches the static 15k-char system/tool prefix at byte `0` (`80–90%` cache hit), wiring **Gemini Flash** via Vertex AI / AI Studio API for 20 users (~20 turns/user/day) costs only **`~$2–$4/month`** — still keeping your total bill at **`₹0` out-of-pocket**!

### 5.4 Caddyfile Snippet for Production SSE + Mobile Auth
```caddyfile
vantage.yourdomain.com {
  encode zstd gzip
  reverse_proxy 127.0.0.1:4180 {
    flush_interval -1
  }
}
```
*(Note: `flush_interval -1` ensures real-time SSE chat streaming flows token-by-token without proxy buffering, matching `X-Accel-Buffering: no` in `server.ts`.)*
