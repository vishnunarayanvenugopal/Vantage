#!/usr/bin/env node
/**
 * Phase M2 Zero-Token iOS Evaluation Gate (0 LLM tokens).
 * Verifies:
 * 1. Swift & mobile bridge subject-leak guardrail (Code knows shapes; data knows subjects)
 * 2. App Store static compliance (Info.plist, PrivacyInfo.xcprivacy, ATS, UsageDescriptions)
 * 3. Staged dist/ compliance hooks (account deletion 5.1.1(v), AI consent 5.1.2(i))
 * 4. Generic repo subject guard (tests/no-subject-in-generic-code.test.ts)
 * 5. Xcode Release iOS Simulator build (CODE_SIGNING_ALLOWED=NO)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = process.cwd();
const iosAppDir = resolve(root, 'apps/mobile/ios/App/App');
const distDir = resolve(root, 'apps/mobile/dist');

function walk(dir, ext) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walk(full, ext));
    else if (name.endsWith(ext)) out.push(full);
  }
  return out;
}

function assert(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  PASS: ${msg}`);
}

console.log('=== Phase M2 Zero-Token iOS Evaluation Gate ===');

// 1. Swift & mobile JS subject-leak guardrail
console.log('\n[1/5] Swift & mobile bridge subject-leak guardrail');
const forbidden = /\b(calories|protein|carbs|fat_g|weight_kg|bench\s*press|biceps|triceps|quads|lats|finance|budget|expense)\b/i;
const swiftFiles = walk(iosAppDir, '.swift');
assert(swiftFiles.length >= 3, `Found ${swiftFiles.length} Swift source files in App target`);
for (const file of [...swiftFiles, resolve(root, 'apps/mobile/src/native-bridge.js')]) {
  const content = readFileSync(file, 'utf8');
  const match = forbidden.exec(content);
  assert(!match, `No subject word in ${file.replace(root + '/', '')}${match ? ` (found: ${match[0]})` : ''}`);
}

// 2. App Store static compliance (Info.plist + PrivacyInfo.xcprivacy)
console.log('\n[2/5] App Store static compliance (Info.plist & PrivacyInfo.xcprivacy)');
const infoPlist = join(iosAppDir, 'Info.plist');
const privacyPlist = join(iosAppDir, 'PrivacyInfo.xcprivacy');
assert(existsSync(infoPlist), 'Info.plist exists');
assert(existsSync(privacyPlist), 'PrivacyInfo.xcprivacy exists');
execFileSync('plutil', ['-lint', infoPlist, privacyPlist], { stdio: 'inherit' });

const infoXml = readFileSync(infoPlist, 'utf8');
const privacyXml = readFileSync(privacyPlist, 'utf8');
assert(!infoXml.includes('NSAllowsArbitraryLoads'), 'NSAllowsArbitraryLoads is absent in Release Info.plist');
assert(privacyXml.includes('<key>NSPrivacyTracking</key>') && privacyXml.includes('<false/>'), 'NSPrivacyTracking is false');
for (const key of ['NSFaceIDUsageDescription', 'NSMicrophoneUsageDescription', 'NSSpeechRecognitionUsageDescription']) {
  assert(infoXml.includes(`<key>${key}</key>`), `${key} declared in Info.plist`);
}

// 3. Staged dist/ compliance hooks
console.log('\n[3/5] Staged dist/ compliance hooks');
const stagedHtml = readFileSync(join(distDir, 'index.html'), 'utf8');
const stagedBridge = readFileSync(join(distDir, 'native-bridge.js'), 'utf8');
assert(stagedHtml.includes('native-bridge.js'), 'index.html loads native-bridge.js');
assert(stagedHtml.includes('account-delete-btn') && stagedBridge.includes('/api/v1/account'), 'Account deletion (5.1.1(v)) wired');
assert(stagedHtml.includes('ai-consent-toggle') && stagedBridge.includes('vantage_ai_consent_at'), 'AI consent (5.1.2(i)) wired');

// 4. Generic repo subject guard
console.log('\n[4/5] Generic repo subject-leak test');
execFileSync('pnpm', ['exec', 'vitest', 'run', 'tests/no-subject-in-generic-code.test.ts'], { stdio: 'inherit' });

// 5. Xcode Release Simulator build
console.log('\n[5/5] Xcode Release iOS Simulator build');
execFileSync(
  'xcodebuild',
  [
    '-workspace', 'apps/mobile/ios/App/App.xcworkspace',
    '-scheme', 'App',
    '-configuration', 'Release',
    '-sdk', 'iphonesimulator',
    '-destination', 'generic/platform=iOS Simulator',
    'CODE_SIGNING_ALLOWED=NO',
    'build'
  ],
  {
    stdio: 'inherit',
    env: { ...process.env, DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer' }
  }
);

console.log('\nALL PHASE M2 iOS GATES PASSED (0 LLM tokens).');
