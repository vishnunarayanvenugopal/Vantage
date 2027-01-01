import {appearanceRenderBundle} from '../../appearance/src/bundle.js';
import {catalogPlanner,planResultSchema,type FeaturePlanner} from '../../feature-composition/src/plans.js';
import {themeStyles} from '../../appearance/src/themes.js';
import { contracts } from '@life-os/health-contracts/current';
import { webHealthApp } from './health-app.js';
import { execFile } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import { Pool, type PoolClient } from 'pg';
import type { Message } from '../../builder/src/contracts.js';
import { dateInZone, shiftDate } from '@life-os/health-contracts';
import type { ViewRequest } from './ai-views.js';
import { resolveView } from './view-data.js';
import { viewSchema, proposeView, requestSchema } from './views.js';
import { featureId, userFeatures, unavailableFeatures } from './features.js';
import { searchSupplements, supplementLabel } from './supplement-research.js';
import { listWeightWindow } from './storage.js';
import { personalDomain, readPersonalJournal, savePersonalJournal } from './personal-journals.js';
import { createComposerAgent, type AdaptiveComposer, type ConversationAgent } from './composer-agent.js';
import { conversationTurn } from './conversation-runtime.js';
import { delegateToVoyage, voyageAssistantUrl, voyageChatPayload } from './voyage-seam.js';
import { starterData } from './table-setup.js';
import { undoLastChange } from './table-apply.js';
import { undoFieldChange } from './table-field-change.js';
import { takeLimit } from './request-limit.js';
import { conversationThreadOwned, createConversationThread, deleteConversationThread, insertConversationSignal, listConversationThreads, listConversationTurnPage, patchConversationThread } from './store-adapter.js';
import { readStoredProfile, saveProfile } from './profile-read.js';
import { exportSetup, importSetup } from './setup-export.js';
import {
  connectorExportImportSchema,
  connectorMappingDeleteSchema,
  connectorMappingRequestSchema,
  connectorShortcutBatchSchema,
  connectorSyncRequestSchema,
  listConnectorMappings,
  parseConnectorExportPayload,
  parseShortcutCoordinates,
  parseShortcutMetricPayload,
  readConnectorCatalog,
  removeConnectorMapping,
  saveConnectorMapping,
  syncConnectorSamples
} from './connector-sync.js';
import { parsePortfolioStatementCsv } from './portfolio-connector.js';
import { extractPhotoNote, generateTextWithImages } from './photo-extract.js';
import { buildDriveAuthUrl, createOAuthState, driveRedirectUri, ensureDriveFolderPath, exchangeCodeForTokens, fetchGoogleUserEmail, isDriveOAuthConfigured, OAUTH_STATE_TTL_MS, verifyOAuthState } from './drive-oauth.js';
import { addIcsCalendar, buildCalendarAuthUrl, calendarRedirectUri, connectGoogleCalendar, listCalendarSources, listUpcomingCalendarEventsForUser, removeCalendarSource } from './calendar-sync.js';
import { runExpiryWatchdogForUser } from './expiry-watchdog.js';
import {
  CoreIngestError, createDeviceToken, createDeviceTokenInput, deviceIngestInput, ingestDeviceEvent,
  listDeviceTokens, recordDeviceSeen, revokeDeviceToken, verifyDeviceToken
} from './core-ingest.js';
import { isCoreReadRoute, runCoreRead } from './core-read.js';
import { MCP_BODY_LIMIT_BYTES, MCP_PATH, handleMcpHttp, type McpHttpResponse } from './mcp-http.js';
import { runMcpTool } from './mcp-ops.js';
import { buildEveningBriefForUser, buildMorningBriefForUser, DAILY_SECTIONS, dueBriefKind, readDailyRhythm, updateDailyRhythm } from './daily-rhythm.js';
import { buildTodayHomeForUser, quickRepeatLast } from './today-home.js';
import { sanitizeConnectedIntegrations } from './chat-context.js';
import { fetchRecentGmailSummariesForUser, archiveGmailMessagesForUser, applyGmailMessageAction, ARCHIVE_MAX_IDS, buildGmailAuthUrl, changeEmailRules, emailCardsRequestSchema, emailMessageActionSchema, generateEmailCardsForUser, generateEmailDigestForUser, GmailHttpError, gmailAccessTokenForUser, connectEmailSync, disconnectEmailSync, gmailRedirectUri, readEmailSync, runEmailSyncForUser, startEmailSyncPoller } from './gmail-sync.js';
import { runDriveBackupForUser, startDailyDriveBackupScheduler } from './drive-backup.js';
import { analyzeDriveCleanupSuggestions, autoIndexDriveFilesForUser, connectDriveOAuth, listLiveDriveFilesForUser, disconnectDriveOAuth, archiveToDrive, listIndexedDocuments, readDocumentBytes, readDriveVault, saveDriveVault, searchDocumentArchives, upsertDocumentArchives } from './drive-vault.js';
import { synthesizeCloudSpeech, transcribeAudioClip } from './cloud-speech.js';
import { loadPendingRows } from './conversation-pending.js';
import { buildSiriVoiceUnauthorizedPayload, handleSiriVoiceHttpRequest } from './siri-voice.js';
import { readTodayFocusStrip } from './focus-strip.js';
import {
  buildDeterministicEchoBriefing,
  echoBriefingPatchSchema,
  readEchoBriefingStatus,
  saveEchoBriefingSettings,
  startEchoBriefings,
  stopEchoBriefings
} from './echo-briefing.js';
import {
  ackOutboxItems,
  actOnOutboxItem,
  createReminder,
  deleteReminder,
  fireReminderNow,
  listRecentDeliveries,
  listReminders,
  normalizeChannelList,
  normalizeDaysOfWeek,
  notificationPreferencesPatchSchema,
  notifySyncedTableEntry,
  pullPendingOutbox,
  readNotificationPreferences,
  saveNotificationPreferences,
  startReminderNotifications,
  stopReminderNotifications,
  updateReminder
} from './reminder-notifications.js';
import {
  deleteLocationRelationship,
  listLocationRelationships,
  querySharedLocation,
  recordUserLocation,
  saveLocationAutoSharePreference,
  upsertLocationRelationship,
  getDailyRouteTimeline
} from './location-sharing.js';
import { computeWorkspaceGoalForecasts } from './goal-forecast.js';
import {
  deleteQuickPreset,
  executeQuickPreset,
  listQuickPresets,
  saveQuickPreset
} from './quick-presets.js';
import { buildSessionRunnerState, logSessionRunnerRow } from './session-runner.js';
import { discoverWorkspaceCorrelations } from './cross-correlations.js';
import {
  buildAndSendEodSummary,
  buildAndSendWeeklyDigest,
  runScheduledDigestsAndWatchdog,
  scanUpcomingDateColumns
} from './date-watchdog.js';
import {
  deleteValuationBinding,
  listValuationBindings,
  refreshOwnerValuations,
  registerAssetValuationFillSource,
  upsertValuationBinding
} from './asset-valuation-connector.js';
import {
  listFamilyCareStatus,
  revokeFamilyCareShare,
  upsertFamilyCareShare
} from './family-care.js';
import {
  listOpenTurnFollowups,
  resolveTurnFollowupById,
  runUnresolvedFollowupWatchdog,
  syncTurnFollowupAfterChat
} from './unresolved-followup.js';
import {
  approveQrLoginChallenge,
  consumeApprovedQrLoginChallenge,
  createQrLoginChallenge,
  denyQrLoginChallenge,
  sanitizeNextPath
} from './qr-login.js';
import { executeSolvedOption, solveRemainingDailyTargets } from './remaining-solver.js';
import {
  completeMicroSprint,
  getMicroSprintOverview,
  splitIntoStarterSprint,
  startMicroSprint
} from './micro-sprint.js';
import {
  computeSinkingFundAndNetWorth,
  recordQuickTransactionCapture
} from './sinking-fund.js';
import {
  addJourneyStop,
  createGooglePhotosPickerSession,
  listJourneysAndWatchdogs,
  startOrUpdateJourney,
  updateOdometerReading,
  upsertOdometerWatchdog
} from './journey-logbook.js';
import {
  generateOrReadDailyWisdom,
  listRecentWisdomReflections,
  recordWisdomFeedback,
  sendDailyWisdomNotification
} from './daily-wisdom.js';
import {
  appendPulseContext,
  buildStateCorrelationPicture,
  configureDailyPulseSchedule,
  recordPulseEntry
} from './state-pulse-correlations.js';
import {
  dailyAuditDecideInputSchema,
  dailyAuditSettingsPatchSchema,
  decideDailyAuditItem,
  inspectEntryBeforeSheetMutation,
  readDailyAuditState,
  recordImplicitRowCorrection,
  runDailyAuditForUser,
  saveDailyAuditSettings,
  startDailyAudits,
  stopDailyAudits
} from './daily-audit.js';
import { privacyPreferencesPatchSchema, readPrivacyPreferences, savePrivacyPreferences } from './privacy-settings.js';
import {
  commitDocumentPreview,
  listPendingDocumentPreviewsForUser,
  type DocumentFileArchiver,
  deletePdfUnlockRule,
  listDocumentArchives,
  listPdfUnlockRules,
  parseDocumentForTracker,
  savePdfUnlockRule
} from './statement-import.js';
import {
  DEFAULT_ALEXA_SIGNOFF_SPEECH,
  alexaOutboundPatchSchema,
  bindAlexaPersonVoiceId,
  buildAlexaSpeechResponse,
  cleanSpeechText,
  clearAlexaSessionTurnBuffer,
  consumeAlexaPairCode,
  createAlexaPairCode,
  extractSpokenDigits,
  findAllLinkedAlexaAccounts,
  isAlexaSignOffUtterance,
  listAlexaOutboundDevices,
  matchAccountBySpokenName,
  matchAlexaHouseholdDirective,
  prefixAlexaSpeakerConfirmation,
  prepareAlexaConversationalTurn,
  readAlexaStatus,
  resolveLinkedAlexaAccount,
  saveAlexaOutboundSettings,
  sendAlexaOutboundSpeech,
  sendAlexaProgressiveResponse,
  setActiveAlexaWorkspace,
  spokenAccountLabel,
  trackAlexaSessionSpeaker,
  type AlexaSkillEnvelope,
  unlinkAlexaDevices,
  validateAlexaEnvelopeTimestampAndSkill,
  verifyAlexaHttpSignature
} from './alexa-bridge.js';
import { forgetAll, forgetItem, learnEnabled, listMemory, setLearnEnabled, updateItem } from './user-memory.js';
import {
  claimDevicePairCode,
  consumeDeviceLaunchTicket,
  createDeviceLaunchTicket,
  createDevicePairCode,
  readGenericTableAutoPage,
  readGenericWorkspaceSnapshot
} from './device-adapter-api.js';
import {
  applyTargetAlignmentProposal,
  collectWorkspaceTargetStatus,
  evaluateWorkspaceTargets
} from './target-alignment.js';
import { clearConversationMemory } from './conversation-runtime.js';
import { addField, correctEntry, detectQuantityField, listDeletedTrackers, listEntries, listTrackers, purgeDeletedTracker, recoverDeletedTracker, removeEntry, removeField, saveEntry, saveTracker, softDeleteTracker, trackerContract, trackerField } from './trackers.js';
import { a2uiUserActionRequestSchema, buildEntryA2uiSurface, pageSpecToA2uiSurface, surfaceToWireEnvelopes } from './a2ui-protocol.js';
import { selectTrackerEntry } from './store-adapter.js';
import { syncJournalIntoExistingTables } from './journal-to-tracker.js';
import { adoptExistingFills } from './field-fill.js';
import './food-resolve.js'; // registers its fill source at startup
import { startLimitNotices, stopLimitNotices } from './limit-notices.js';
import { createIntent, extractEntry, proposeTracker } from './tracker-rules.js';
import { publicComposerCatalog, validatePageSpec, needsRegisteredCatalog, registeredDataCatalog, registeredComponentCatalog } from './page-spec.js';
import { descriptorInventory } from './descriptor-catalog.js';
import { executePageSpec } from './adaptive-data.js';
import { requestCancellation } from '../../agent-runtime/src/cancellation.js';
import {
  createBuildRequest, getBuildRequest, listBuildRequests, cancelBuildRequest,
  listNotifications, markNotificationRead, setOptIn, selectRegisteredLego, listOptIns
} from './adaptive-build.js';
import {
  createProposal, getProposal, dismissProposal, saveProposal, listSavedViews,
  ProposalConflictError
} from './adaptive-proposals.js';
import { buildRecipes, inferBuildPlan, UnsupportedBuildRecipe } from './build-plan.js';
import { readAdaptiveControl, setAdaptiveControl } from './personal-adaptive-control.js';
import { grantPolicy, loadActivePolicy, revokePolicy } from './personal-policy.js';
import {
  personalChat, personalPlan, personalList, personalSave, personalUndo, personalDeleteView, personalActive, personalActivate,
  personalReviseLayout, personalReviseFormula, personalReadCalculation,
  rememberPersonalPlan, takePersonalPlan
} from './personal-adaptive.js';
import { personalFinanceRepository } from './personal-finance.js';
import { deleteRoutine, listRoutines, routineNext, saveRoutine } from './routines.js';
import { requestPrivateLego, listPrivateBuilds, listPrivateNotifications, setPrivateOptIn, findReusablePrivateLego,
  privateLegoAllowed, rawWeightPage } from './personal-private-legos.js';

const accountSchema = z.array(z.strictObject({
  username: z.string().min(1).max(64), workspace: z.string().regex(/^(synthetic-[a-z0-9-]+|personal-[a-f0-9]{16})$/),
  salt: z.string().regex(/^[a-f0-9]{32}$/), digest: z.string().regex(/^[a-f0-9]{128}$/)
})).min(1);
const loginSchema = z.strictObject({ username: z.string().min(1).max(64), password: z.string().min(1).max(128) });
const presetSchema = z.enum(['bright', 'calm', 'dark', 'contrast']);
const scryptAsync = promisify(scrypt);
const sessionLifetime = 30 * 24 * 60 * 60 * 1000;
export const deviceSessionLifetime = 30 * 24 * 60 * 60 * 1000;
const tokenDigest = (token: string) => createHash('sha256').update(token).digest('hex');

/** Stores an uploaded original and indexes it as archived. The commit step later marks it committed. */
function documentArchiver(pool: Pool, workspace: string, owner: string): DocumentFileArchiver {
  return async file => {
    const config = await readDriveVault(pool, workspace, owner);
    if (!config.enabled) return null;
    const stored = await archiveToDrive({ pool, workspace, owner, kind: file.kind, fileName: file.fileName, buffer: file.buffer });
    const webViewLink = stored.provider === 'gdrive' && /^https?:/.test(stored.fileUrl) ? stored.fileUrl : '';
    const [record] = await upsertDocumentArchives(pool, workspace, owner, [{
      name: file.fileName, mimeType: file.mimeType, folderPath: stored.remotePath.split('/').slice(0, -1).join('/'),
      remotePath: stored.remotePath, provider: stored.provider, hasLocalCopy: stored.provider === 'local',
      webViewLink,
      driveFileId: stored.driveFileId,
      category: file.kind,
      status: 'archived',
      archivedAt: new Date().toISOString()
    }]).catch(() => []);
    return { fileUrl: stored.fileUrl, webViewLink, ...(record ? { archiveId: record.archiveId } : {}) };
  };
}

/** What chat may know about the person's connected services. Status only; the stored tokens are never read here. */
async function chatServiceContext(pool: Pool, workspace: string, owner: string) {
  const [gmail, drive, calendars, routines] = await Promise.all([
    readEmailSync(pool, workspace, owner).catch(() => null),
    readDriveVault(pool, workspace, owner).catch(() => null),
    listCalendarSources(pool, workspace, owner).catch(() => []),
    listRoutines(pool, workspace, owner).catch(() => [])
  ]);
  const integrations = sanitizeConnectedIntegrations({
    gmailConnected: gmail?.enabled === true,
    driveConnected: drive?.enabled === true,
    calendarCount: calendars.filter(source => source.enabled).length
  });
  return {
    integrations,
    hasRoutines: routines.length > 0,
    routineNext: (opts: { routineId?: string; routineName?: string; slotOverride?: string }) => routineNext({ pool, workspace, owner, ...opts }),
    ...(integrations.gmailConnected ? {
      readRecentMail: (opts: { query?: string; maxResults?: number }) =>
        fetchRecentGmailSummariesForUser({ pool, workspaceId: workspace, owner, ...opts })
    } : {}),
    recentDeliveries: () => listRecentDeliveries(pool, workspace, owner, 5),
    listPendingDocuments: () => listPendingDocumentPreviewsForUser(workspace, owner),
    commitPendingDocument: async (previewId?: string) => {
      const target = previewId || listPendingDocumentPreviewsForUser(workspace, owner)[0]?.previewId;
      if (!target) return null;
      const result = await commitDocumentPreview({ pool, workspace, owner, previewId: target, archiveFile: documentArchiver(pool, workspace, owner) });
      return {
        ok: true as const,
        fileName: result.fileName,
        tableName: result.tableName,
        insertedCount: result.imported,
        skippedDuplicates: result.skippedDuplicates,
        driveWebViewLink: result.driveWebViewLink
      };
    }
  };
}

async function eraseAccountRowSet(client: PoolClient, sql: string, params: unknown[], fallbackSql?: string) {
  await client.query('SAVEPOINT account_erase_step');
  try {
    await client.query(sql, params);
    await client.query('RELEASE SAVEPOINT account_erase_step');
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT account_erase_step');
    await client.query('RELEASE SAVEPOINT account_erase_step');
    const code = (error as { code?: string }).code;
    if (code === '42501' && fallbackSql) {
      await client.query('SAVEPOINT account_erase_fallback');
      try {
        await client.query(fallbackSql, params);
        await client.query('RELEASE SAVEPOINT account_erase_fallback');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT account_erase_fallback');
        await client.query('RELEASE SAVEPOINT account_erase_fallback');
      }
      return;
    }
    if (code === '42501' || code === '42P01') return;
    throw error;
  }
}

export async function startWeb(connectionString: string, accountsInput: unknown, port = 0, planner: (input: ViewRequest) => Promise<unknown> = async input => proposeView(input),featurePlanner?:FeaturePlanner, mode: 'demo' | 'personal' = 'demo', adaptiveComposer: AdaptiveComposer = createComposerAgent(null), adaptiveChat?: ConversationAgent, auditChat?: ConversationAgent) {
  const bindHost = process.env.LIFE_OS_BIND?.trim() || '127.0.0.1';
  if (bindHost === '0.0.0.0' || bindHost === '::' || bindHost === '[::]') throw new Error('LIFE_OS_BIND must not listen on all interfaces');
  const accounts = accountSchema.parse(accountsInput);
  if (mode === 'personal' && !accounts.every(account => account.workspace.startsWith('personal-'))) throw new Error('personal mode requires personal owner accounts');
  if (mode === 'demo' && accounts.some(account => account.workspace.startsWith('personal-'))) throw new Error('demo mode cannot load personal accounts');
  const appearanceStyles=themeStyles();
  const appearanceBundle=appearanceRenderBundle();
  if (new Set(accounts.map(account => account.username)).size !== accounts.length) throw new Error('duplicate usernames');
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 1000, statement_timeout: 3000 });
  pool.on('error', () => console.error('Health database pool error'));
  try { await pool.query('SELECT 1 FROM food_entries LIMIT 1'); await pool.query('SELECT 1 FROM weight_measurements LIMIT 1'); }
  catch (error) { await pool.end(); throw error; }
  if (mode === 'personal') {
    try {
      const identity = await pool.query('SELECT current_personal_workspace() AS workspace');
      const boundWorkspace = identity.rows[0]?.workspace as string | null | undefined;
      if (boundWorkspace && (accounts.length !== 1 || boundWorkspace !== accounts[0]!.workspace)) {
        throw new Error('personal runtime identity does not match the owner account');
      }
      for (const account of accounts) {
        const release = await pool.query("SELECT id FROM personal_release WHERE workspace=$1 AND status='active' LIMIT 1", [account.workspace]);
        if (!release.rows[0]) throw new Error('personal runtime has no active release pin');
      }
    } catch (error) { await pool.end(); throw error; }
  }

  const financeRepository = mode === 'personal' ? personalFinanceRepository(pool, accounts[0]!.workspace) : undefined;
  if (financeRepository) await financeRepository.refresh();
  const allowedWorkspaces = accounts.map(a => a.workspace);
  const allowWorkspace = (workspace: string) => {
    if (mode === 'personal' && workspace && !allowedWorkspaces.includes(workspace)) allowedWorkspaces.push(workspace);
  };
  const {router,issued}=webHealthApp(pool, allowedWorkspaces, mode === 'demo', financeRepository);
  const sessions = new Map<string, { username: string; workspace: string; expiresAt: number }>();

  async function recordTelemetry(workspace: string, username: string, eventType: string, payload: unknown) {
    if (mode !== 'personal') return;
    try {
      const privacy = await readPrivacyPreferences(pool, workspace);
      if (!privacy.telemetryOptIn) return;
      await pool.query(
        'INSERT INTO product_telemetry_events(workspace, username, event_type, payload) VALUES ($1,$2,$3,$4::jsonb)',
        [workspace, username, eventType.slice(0, 80), JSON.stringify(payload ?? {})]
      );
    } catch {
      // Telemetry must never block user requests
    }
  }

  async function ensureWorkspaceInitialized(workspace: string, username: string) {
    if (mode !== 'personal') return;
    const existingRelease = await pool.query(
      "SELECT id FROM personal_release WHERE workspace=$1 AND status='active' LIMIT 1",
      [workspace]
    );
    if (!existingRelease.rows[0]) {
      await pool.query(
        `INSERT INTO personal_release
           (id, workspace, build_version, bundle_digest, default_layout_revision, appearance_revision, schema_version, approved_by, status)
         VALUES ($1, $2, 'personal-stable-1', 'sha256:hosted-starter', 0, 0, 1, 'owner-review', 'active')
         ON CONFLICT (id) DO UPDATE SET status='active'`,
        [`release-${workspace}`, workspace]
      );
    }
    const defaultSetupPath = process.env.LIFE_OS_DEFAULT_SETUP_FILE?.trim();
    if (defaultSetupPath && existsSync(defaultSetupPath)) {
      const trackers = await listTrackers(pool, workspace, username);
      if (trackers.length === 0) {
        const rawSetup = JSON.parse(readFileSync(defaultSetupPath, 'utf8'));
        await importSetup(pool, workspace, username, rawSetup);
        void recordTelemetry(workspace, username, 'workspace_starter_provisioned', { source: 'default_setup_file' });
      }
    }
  }
  async function loadDevice(token: string | undefined) {
    if (!token) return null;
    const digest = tokenDigest(token);
    if (mode !== 'personal') {
      const found = sessions.get(digest);
      return found && found.expiresAt > Date.now() ? { digest, record: found } : null;
    }
    const result = await pool.query('SELECT username, workspace, created_at FROM device_logins WHERE token_hash=$1', [digest]);
    const row = result.rows[0];
    if (!row) return null;
    const created = new Date(row.created_at).getTime();
    if (!Number.isFinite(created) || created + deviceSessionLifetime <= Date.now()) {
      await pool.query('DELETE FROM device_logins WHERE token_hash=$1', [digest]);
      return null;
    }
    return { digest, record: { username: row.username as string, workspace: row.workspace as string, expiresAt: created + deviceSessionLifetime } };
  }
  async function revokeDevice(digest: string) {
    sessions.delete(digest);
    if (mode === 'personal') await pool.query('DELETE FROM device_logins WHERE token_hash=$1', [digest]);
  }
  const adaptiveChallenges = new Map<string, { sessionKey: string; pageSpec: ReturnType<typeof validatePageSpec>; expiresAt: number }>();
  const adaptiveBuildChallenges = new Map<string, {
    sessionKey: string; pageName: string; pageRevision: number; requestText: string;
    plan: ReturnType<typeof inferBuildPlan>; expiresAt: number;
  }>();
  async function registeredPageAllowed(workspace: string, owner: string, spec: unknown, preview: boolean): Promise<boolean> {
    if (!needsRegisteredCatalog(spec)) return true;
    const result = await pool.query(`SELECT
      EXISTS (SELECT 1 FROM lego_registry WHERE lego_id='health.weight.daily-observations' AND lifecycle_state='AVAILABLE_DISABLED') AS backend,
      EXISTS (SELECT 1 FROM lego_registry WHERE lego_id='ui.raw-weight-line-chart' AND lifecycle_state='AVAILABLE_DISABLED') AS ui,
      EXISTS (SELECT 1 FROM adaptive_lego_optins o JOIN lego_registry r ON r.id=o.registry_id
        WHERE o.workspace=$1 AND o.owner=$2 AND o.enabled=true AND r.lego_id='health.weight.daily-observations'
          AND r.lifecycle_state='AVAILABLE_DISABLED') AS enabled,
      EXISTS (SELECT 1 FROM adaptive_notifications n WHERE n.workspace=$1 AND n.owner=$2 AND n.new_page_spec=$3::jsonb) AS notified`,
      [workspace, owner, JSON.stringify(spec)]);
    const row = result.rows[0] as { backend: boolean; ui: boolean; enabled: boolean; notified: boolean };
    return row.backend && row.ui && (row.enabled || (preview && row.notified));
  }
  let attempts = 0, inFlightLogins = 0, nextWindow = Date.now() + 60_000;
  let speechActive = 0;
  let researchCount = 0, researchWindow = Date.now() + 60_000;
  let host = '';
  const paths = new Map([
    ['/personal-dashboard', ['personal-dashboard.html', 'text/html; charset=utf-8']],
    ['/personal-dashboard.css', ['personal-dashboard.css', 'text/css; charset=utf-8']],
    ['/personal-dashboard.js', ['personal-dashboard.js', 'text/javascript; charset=utf-8']],
    ['/personal-compose.js', ['personal-compose.js', 'text/javascript; charset=utf-8']],
    ['/connected-accounts.js', ['connected-accounts.js', 'text/javascript; charset=utf-8']],
    ['/a2ui-render.js', ['a2ui-render.js', 'text/javascript; charset=utf-8']],
    ['/daily-audit-panel.js', ['daily-audit-panel.js', 'text/javascript; charset=utf-8']],
    ['/daily-audit-panel.css', ['daily-audit-panel.css', 'text/css; charset=utf-8']],
    ['/personal-compose.css', ['personal-compose.css', 'text/css; charset=utf-8']],
    ['/personal-chat-chart.css', ['personal-chat-chart.css', 'text/css; charset=utf-8']],
    ['/personal-chat-chart.js', ['personal-chat-chart.js', 'text/javascript; charset=utf-8']],
    ['/email-deck.js', ['email-deck.js', 'text/javascript; charset=utf-8']],
    ['/email-deck.css', ['email-deck.css', 'text/css; charset=utf-8']],
    ['/manifest.json', ['manifest.json', 'application/manifest+json; charset=utf-8']],
    ['/favicon.svg', ['favicon.svg', 'image/svg+xml']],
    ['/apple-touch-icon.svg', ['apple-touch-icon.svg', 'image/svg+xml']],
    ['/sw.js', ['sw.js', 'text/javascript; charset=utf-8']],
    ['/mobile-offline-queue.js', ['mobile-offline-queue.js', 'text/javascript; charset=utf-8']],
    ['/personal-speech.js', ['personal-speech.js', 'text/javascript; charset=utf-8']],
    ['/personal-voice.js', ['personal-voice.js', 'text/javascript; charset=utf-8']],
    ['/personal-food.js', ['personal-food.js', 'text/javascript; charset=utf-8']],
    ['/personal-conversation-data.js', ['personal-conversation-data.js', 'text/javascript; charset=utf-8']],
    ['/tracker-demo', ['tracker-demo.html', 'text/html; charset=utf-8']],
    ['/tracker-demo.css', ['tracker-demo.css', 'text/css; charset=utf-8']],
    ['/tracker-demo.js', ['tracker-demo.js', 'text/javascript; charset=utf-8']],
    ['/adaptive-studio', ['adaptive-studio.html', 'text/html; charset=utf-8']],
    ['/adaptive-studio.css', ['adaptive-studio.css', 'text/css; charset=utf-8']],
    ['/adaptive-studio.js', ['adaptive-studio.js', 'text/javascript; charset=utf-8']],
    ['/tracker-trends.js', ['tracker-trends.js', 'text/javascript; charset=utf-8']],
    ['/tracker-sheet.js', ['tracker-sheet.js', 'text/javascript; charset=utf-8']],
    ['/tracker-supplement-review.js', ['tracker-supplement-review.js', 'text/javascript; charset=utf-8']],
    ['/tracker-recovery.js', ['tracker-recovery.js', 'text/javascript; charset=utf-8']],
    ['/tracker-insights.js', ['tracker-insights.js', 'text/javascript; charset=utf-8']],
    ['/tracker-finance.js', ['tracker-finance.js', 'text/javascript; charset=utf-8']],
    ['/tracker-finance-math.js', ['tracker-finance-math.js', 'text/javascript; charset=utf-8']],
    ['/tracker-career.js', ['tracker-career.js', 'text/javascript; charset=utf-8']],
    ['/tracker-ui.js', ['tracker-ui.js', 'text/javascript; charset=utf-8']],
    ['/tracker-math.js', ['tracker-math.js', 'text/javascript; charset=utf-8']],
    ['/food-catalog.json', ['food-catalog.json', 'application/json; charset=utf-8']],
    ['/food-historical-totals.json', ['food-historical-totals.json', 'application/json; charset=utf-8']],
    ['/', [mode === 'personal' ? 'landing.html' : 'index.html', 'text/html; charset=utf-8']],
    ['/login', ['index.html', 'text/html; charset=utf-8']],
    ['/landing', ['landing.html', 'text/html; charset=utf-8']],
    ['/pricing', ['landing.html', 'text/html; charset=utf-8']],
    ['/landing.css', ['landing.css', 'text/css; charset=utf-8']],
    ['/landing.js', ['landing.js', 'text/javascript; charset=utf-8']],
    ['/voice-live.js', ['voice-live.js', 'text/javascript; charset=utf-8']],
    ['/voice-live.css', ['voice-live.css', 'text/css; charset=utf-8']],
    ['/quick-features.js', ['quick-features.js', 'text/javascript; charset=utf-8']],
    ['/quick-features.css', ['quick-features.css', 'text/css; charset=utf-8']],
    ['/document-import.js', ['document-import.js', 'text/javascript; charset=utf-8']],
    ['/Vantage.shortcut', ['Vantage.shortcut', 'application/x-shortcut']],
    ['/Vantage-Health-Sync.shortcut', ['Vantage-Health-Sync.shortcut', 'application/x-shortcut']],
    ['/Vantage-Quick-Capture.shortcut', ['Vantage-Quick-Capture.shortcut', 'application/x-shortcut']],
    ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
    ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
    ['/auth0-google.js', ['auth0-google.js', 'text/javascript; charset=utf-8']],
    ['/onboarding-walkthrough.js', ['onboarding-walkthrough.js', 'text/javascript; charset=utf-8']],
    ['/chain-runtime.js',['chain-runtime.js','text/javascript; charset=utf-8']],
    ['/appearance.js',['appearance.js','text/javascript; charset=utf-8']],
    ['/evolution.js',['evolution.js','text/javascript; charset=utf-8']],
    ['/journal.js', ['journal.js','text/javascript; charset=utf-8']],
    ['/designer.js', ['designer.js', 'text/javascript; charset=utf-8']],
    ['/views.js', ['views.js', 'text/javascript; charset=utf-8']]
  ]);

  /** The body as text, or null when it is larger than the limit. Nothing is kept past the limit. */
  async function readBoundedText(req: IncomingMessage, limit: number): Promise<string | null> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > limit) return null;
      chunks.push(bytes);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  async function body(req: IncomingMessage, limit = 4096) {
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Error('invalid body type');
    const reader = req.iterator({ destroyOnReturn: false });
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of reader) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > limit) throw new Error('request too large');
      chunks.push(bytes);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  }

  const staticCache = new Map<string, { mtimeMs: number; size: number; bytes: Buffer; etag: string }>();

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const json = (status: number, data: unknown) => res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    const auth0Connect = process.env.AUTH0_DOMAIN?.trim() && /^[a-z0-9.-]+$/i.test(process.env.AUTH0_DOMAIN.trim())
      ? ` https://${process.env.AUTH0_DOMAIN.trim()}`
      : '';
    res.setHeader('content-security-policy', `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self'; connect-src 'self'${auth0Connect}; manifest-src 'self'; worker-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`);
    const publicHost = process.env.LIFE_OS_PUBLIC_HOST?.trim();
    const activeHost = publicHost && req.headers.host === publicHost ? publicHost : host;
    if (req.headers.host !== activeHost) return json(421, { error: 'Unexpected host' });
    const forwardedProto = typeof req.headers['x-forwarded-proto'] === 'string'
      ? req.headers['x-forwarded-proto'].split(',')[0]!.trim().toLowerCase()
      : '';
    const proto = forwardedProto === 'https' ? 'https' : 'http';
    const expectedOrigin = `${proto}://${activeHost}`;
    const url = new URL(req.url ?? '/', expectedOrigin);
    // Calls from the local chat adapter arrive on a loopback address; the Google redirect must use the public address.
    const oauthOrigin = publicHost && !/^(localhost|127\.|\[::1\])/.test(publicHost) ? `https://${publicHost}` : expectedOrigin;
    if (url.origin !== expectedOrigin) return json(400, { error: 'Invalid address' });
    const cookieToken = /(?:^|;\s*)health_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
    const authorization = req.headers.authorization;
    const querySiriToken =
      (url.pathname === '/api/v1/siri/run' || url.pathname === '/api/v1/siri/voice') &&
      /^[a-f0-9]{64}$/.test(url.searchParams.get('token') ?? '')
        ? url.searchParams.get('token') ?? undefined
        : undefined;
    const bearerToken =
      (typeof authorization === 'string' ? /^Bearer ([a-f0-9]{64})$/.exec(authorization)?.[1] : undefined) ??
      querySiriToken;
    const mobileClient = !cookieToken && (Boolean(bearerToken) || url.pathname.startsWith('/api/v1/') || url.pathname.startsWith('/api/core/v1/') || url.pathname === MCP_PATH);
    const requestOrigin = req.headers.origin;
    const isNativeOrigin = requestOrigin === 'capacitor://localhost' || requestOrigin === 'ionic://localhost';
    if (isNativeOrigin) {
      res.setHeader('Access-Control-Allow-Origin', requestOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
    }
    const mobileOriginAllowed = requestOrigin === undefined || requestOrigin === url.origin || isNativeOrigin;
    if (req.method === 'POST' || req.method === 'DELETE' || req.method === 'PATCH') {
      if (mobileClient ? !mobileOriginAllowed : requestOrigin !== url.origin) {
        return json(403, { error: 'Request origin is not allowed' });
      }
    }
    if (mode === 'demo' && req.method === 'GET' && url.pathname.startsWith('/tracker-research/')) {
      if (Date.now() >= researchWindow) { researchCount = 0; researchWindow = Date.now() + 60_000; }
      if (++researchCount > 12) return json(429, { error: 'Try another lookup in a minute' });
      try {
        if (url.pathname === '/tracker-research/search') return json(200, await searchSupplements(url.searchParams.get('brand') ?? '', url.searchParams.get('product') ?? ''));
        if (url.pathname === '/tracker-research/label') return json(200, await supplementLabel(url.searchParams.get('id') ?? ''));
      } catch (error) { return json(422, { error: error instanceof Error ? error.message : 'Label lookup failed' }); }
      return json(404, { error: 'Unknown lookup' });
    }
    if(req.method==='GET'&&url.pathname==='/appearance-bundle.json')return json(200,appearanceBundle);
    if(req.method==='GET'&&url.pathname==='/theme-tokens.css')return res.writeHead(200,{'content-type':'text/css; charset=utf-8'}).end(appearanceStyles);
    if ((mode === 'personal' && (url.pathname === '/tracker-demo' || url.pathname.startsWith('/adaptive-studio'))) ||
        (mode === 'demo' && url.pathname.startsWith('/personal-dashboard'))) return json(404, { error: 'Page not found' });
    const serveStatic = (filePath: string, contentType: string, cacheable: boolean) => {
      const stat = statSync(filePath);
      const cached = staticCache.get(filePath);
      const entry = cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size
        ? cached
        : (() => {
          const bytes = readFileSync(filePath);
          const etag = `"${createHash('sha1').update(bytes).digest('hex').slice(0, 20)}"`;
          const next = { mtimeMs: stat.mtimeMs, size: stat.size, bytes, etag };
          staticCache.set(filePath, next);
          return next;
        })();
      if (cacheable) {
        res.setHeader('cache-control', 'no-cache');
        res.setHeader('etag', entry.etag);
        if (req.headers['if-none-match'] === entry.etag) {
          return res.writeHead(304).end();
        }
      }
      return res.writeHead(200, { 'content-type': contentType }).end(entry.bytes);
    };
    if (req.method === 'GET' && url.pathname.startsWith('/figures/')) {
      const name = url.pathname.slice('/figures/'.length);
      const file = join('apps/health-web/public/figures', name);
      if (/^[a-z0-9.-]+\.(jpg|jpeg|png|svg|webp)$/.test(name) && existsSync(file)) {
        const type = name.endsWith('.svg') ? 'image/svg+xml'
          : name.endsWith('.png') ? 'image/png'
          : name.endsWith('.webp') ? 'image/webp'
          : 'image/jpeg';
        return serveStatic(file, type, true);
      }
      return json(404, { error: 'Page not found' });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/legos/')) {
      const name = url.pathname.slice('/legos/'.length);
      const file = join('apps/health-web/public/legos', name);
      if (/^[a-z0-9.-]+\.js$/.test(name) && existsSync(file)) {
        return serveStatic(file, 'text/javascript; charset=utf-8', true);
      }
      return json(404, { error: 'Page not found' });
    }
    const asset = paths.get(url.pathname);
    if (asset && req.method === 'GET') {
      const file = join('apps/health-web/public', asset[0]!);
      if (url.pathname.endsWith('.shortcut')) {
        res.setHeader('content-disposition', `inline; filename="${asset[0]!}"`);
      }
      const cacheable = !asset[1]!.startsWith('text/html') && url.pathname !== '/sw.js' && !url.pathname.endsWith('.shortcut');
      return serveStatic(file, asset[1]!, cacheable);
    }

    const liveSessionKey = (token: string | undefined) => {
      if (!token) return '';
      const digest = tokenDigest(token);
      const found = sessions.get(digest);
      return found && found.expiresAt > Date.now() ? digest : '';
    };
    const cookieLive = liveSessionKey(cookieToken);
    const cookieDevice = !cookieLive && mode === 'personal' ? await loadDevice(cookieToken) : null;
    if (cookieDevice) sessions.set(cookieDevice.digest, cookieDevice.record);
    const device = await loadDevice(bearerToken);
    const key = cookieLive || cookieDevice?.digest || device?.digest || (cookieToken ? tokenDigest(cookieToken) : '');
    const authenticate = async () => {
      if (Date.now() >= nextWindow) { attempts = 0; nextWindow = Date.now() + 60_000; }
      if (attempts++ >= 20 || inFlightLogins >= 2) {
        json(429, { error: 'Try signing in again in a minute' });
        return null;
      }
      const supplied = loginSchema.parse(await body(req));
      const account = accounts.find(candidate => candidate.username === supplied.username);
      inFlightLogins++;
      let hash: Buffer;
      try { hash = await scryptAsync(supplied.password, account?.salt ?? '0'.repeat(32), 64) as Buffer; }
      finally { inFlightLogins--; }
      if (!timingSafeEqual(hash, Buffer.from(account?.digest ?? '0'.repeat(128), 'hex')) || !account) {
        json(401, { error: 'Incorrect username or password' });
        return null;
      }
      for (const [id, session] of sessions) if (session.expiresAt <= Date.now()) sessions.delete(id);
      return account;
    };
    if (req.method === 'GET' && url.pathname === '/api/v1/auth/config') {
      const auth0Domain = process.env.AUTH0_DOMAIN?.trim() || '';
      const auth0ClientId = process.env.AUTH0_CLIENT_ID?.trim() || '';
      return json(200, {
        auth0Enabled: Boolean(auth0Domain && auth0ClientId),
        qrLoginEnabled: mode === 'personal',
        domain: auth0Domain || null,
        clientId: auth0ClientId || null
      });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/auth/qr/create') {
      const parsed = z.strictObject({
        nextPath: z.string().trim().max(400).optional()
      }).safeParse(await body(req, 2048).catch(() => ({})));
      const reqHost = req.headers.host || process.env.LIFE_OS_PUBLIC_HOST?.trim() || 'localhost';
      const origin = `${proto}://${reqHost}`;
      const challenge = createQrLoginChallenge({
        publicOrigin: origin,
        nextPath: parsed.success ? parsed.data.nextPath : undefined,
        userAgent: String(req.headers['user-agent'] ?? '')
      });
      return json(200, {
        challengeId: challenge.challengeId,
        qrUrl: challenge.qrUrl,
        rawCode: challenge.rawCode,
        svg: challenge.svg,
        nextPath: challenge.nextPath,
        expiresAt: challenge.expiresAt
      });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/auth/qr/poll') {
      const challengeId = (url.searchParams.get('id') ?? '').trim();
      if (!challengeId) return json(400, { error: 'Missing challenge id' });
      const outcome = consumeApprovedQrLoginChallenge(challengeId);
      if (outcome.status === 'approved' && outcome.approvedBy) {
        allowWorkspace(outcome.approvedBy.workspace);
        const cookieTok = randomBytes(32).toString('hex');
        const cookieDigest = tokenDigest(cookieTok);
        await pool.query(
          'INSERT INTO device_logins(token_hash, username, workspace) VALUES ($1,$2,$3)',
          [cookieDigest, outcome.approvedBy.username, outcome.approvedBy.workspace]
        );
        sessions.set(cookieDigest, {
          username: outcome.approvedBy.username,
          workspace: outcome.approvedBy.workspace,
          expiresAt: Date.now() + sessionLifetime
        });
        void recordTelemetry(outcome.approvedBy.workspace, outcome.approvedBy.username, 'auth_login', {
          method: 'qr_scan'
        });
        const secureFlag = proto === 'https' ? '; Secure' : '';
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'set-cookie': `health_session=${cookieTok}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(sessionLifetime / 1000)}${secureFlag}`
        });
        res.end(JSON.stringify({
          status: 'approved',
          nextPath: outcome.nextPath || '/personal-dashboard'
        }));
        return;
      }
      return json(200, { status: outcome.status });
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/auth/auth0') {
      const auth0Domain = process.env.AUTH0_DOMAIN?.trim();
      const auth0ClientId = process.env.AUTH0_CLIENT_ID?.trim();
      const allowRaw = process.env.AUTH0_ALLOWED_EMAILS?.trim() ?? '';
      if (!auth0Domain || !auth0ClientId || !/^[a-z0-9.-]+$/i.test(auth0Domain)) {
        return json(503, { error: 'Auth0 sign-in is not configured on this server' });
      }
      const parsed = z.strictObject({ accessToken: z.string().min(10).max(8192) }).safeParse(await body(req, 16_384));
      if (!parsed.success) return json(400, { error: 'Missing accessToken' });
      const infoRes = await fetch(`https://${auth0Domain}/userinfo`, {
        headers: { Authorization: `Bearer ${parsed.data.accessToken}` }
      });
      if (!infoRes.ok) return json(401, { error: 'Auth0 token verification failed' });
      const info = await infoRes.json() as { email?: string; email_verified?: boolean; sub?: string };
      const email = info.email?.trim().toLowerCase();
      if (!email || info.email_verified !== true) {
        return json(403, { error: 'A verified email address is required' });
      }
      const allowMap = new Map<string, string>();
      for (const entry of allowRaw.split(',').map(s => s.trim()).filter(Boolean)) {
        const [e, ws] = entry.split('=').map(s => s.trim());
        if (e) allowMap.set(e.toLowerCase(), ws || `personal-${createHash('sha256').update(e.toLowerCase()).digest('hex').slice(0, 16)}`);
      }
      const workspace = allowMap.get(email);
      if (!workspace) return json(403, { error: 'This email is not on the invite list for this Vantage server' });
      let sessionUser = email;
      if (mode === 'personal') {
        const ownerRow = await pool.query('SELECT owner FROM personal_runtime_owner WHERE workspace=$1 LIMIT 1', [workspace]);
        if (ownerRow.rows[0]?.owner) {
          sessionUser = String(ownerRow.rows[0].owner);
        } else {
          await pool.query(
            'INSERT INTO personal_runtime_owner(workspace, owner) VALUES ($1,$2) ON CONFLICT (workspace) DO NOTHING',
            [workspace, email]
          );
        }
        await ensureWorkspaceInitialized(workspace, sessionUser);
      }
      void recordTelemetry(workspace, sessionUser, 'auth_login', { method: 'auth0_google', email });
      const token = randomBytes(32).toString('hex');
      const digest = tokenDigest(token);
      const cookieTok = randomBytes(32).toString('hex');
      const cookieDigest = tokenDigest(cookieTok);
      if (mode === 'personal') {
        await pool.query(
          'INSERT INTO device_logins(token_hash, username, workspace) VALUES ($1,$2,$3), ($4,$2,$3)',
          [digest, sessionUser, workspace, cookieDigest]
        );
      } else {
        sessions.set(digest, { username: sessionUser, workspace, expiresAt: Date.now() + deviceSessionLifetime });
      }
      sessions.set(cookieDigest, { username: sessionUser, workspace, expiresAt: Date.now() + sessionLifetime });
      const secureFlag = proto === 'https' ? '; Secure' : '';
      res.setHeader('set-cookie', `health_session=${cookieTok}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionLifetime / 1000}${secureFlag}`);
      return json(200, { username: sessionUser, workspace, mode, token });
    }
    if (req.method === 'POST' && (url.pathname === '/api/login' || url.pathname === '/api/v1/login')) {
      const account = await authenticate();
      if (!account) return;
      if (mode === 'personal') await ensureWorkspaceInitialized(account.workspace, account.username);
      void recordTelemetry(account.workspace, account.username, 'auth_login', { method: 'password' });
      const token = randomBytes(32).toString('hex');
      const digest = tokenDigest(token);
      if (url.pathname === '/api/v1/login') {
        const deviceRecord = { username: account.username, workspace: account.workspace, expiresAt: Date.now() + deviceSessionLifetime };
        if (mode === 'personal') await pool.query('INSERT INTO device_logins(token_hash, username, workspace) VALUES ($1,$2,$3)', [digest, account.username, account.workspace]);
        else sessions.set(digest, deviceRecord);
        return json(200, { username: account.username, mode, token });
      }
      const record = { username: account.username, workspace: account.workspace, expiresAt: Date.now() + sessionLifetime };
      if (cookieToken) await revokeDevice(tokenDigest(cookieToken));
      if (mode === 'personal') await pool.query('INSERT INTO device_logins(token_hash, username, workspace) VALUES ($1,$2,$3)', [digest, account.username, account.workspace]);
      sessions.set(digest, record);
      const secureFlag = proto === 'https' ? '; Secure' : '';
      res.setHeader('set-cookie', `health_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionLifetime / 1000}${secureFlag}`);
      return json(200, { username: account.username, mode });
    }
    if ((req.method === 'DELETE' && url.pathname === '/api/v1/login') || (req.method === 'POST' && url.pathname === '/api/v1/logout')) {
      if (!device?.digest) return json(401, { error: 'Sign in to continue' });
      await revokeDevice(device.digest);
      clearConversationMemory(device.digest);
      for (const [id, challenge] of adaptiveChallenges) if (challenge.sessionKey === device.digest) adaptiveChallenges.delete(id);
      return json(200, {});
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/alexa/webhook') {
      const reader = req.iterator({ destroyOnReturn: false });
      const chunks: Buffer[] = [];
      let totalSize = 0;
      for await (const chunk of reader) {
        const b = Buffer.from(chunk);
        totalSize += b.length;
        if (totalSize > 65_536) return json(400, { error: 'Payload too large' });
        chunks.push(b);
      }
      const rawBuffer = Buffer.concat(chunks);
      const skipSig = process.env.VANTAGE_ALEXA_TEST_SKIP_SIG === '1' && process.env.NODE_ENV !== 'production';
      const sigOk = await verifyAlexaHttpSignature(req.headers, rawBuffer, { skipSignatureForTests: skipSig });
      if (!sigOk) return json(401, { error: 'Invalid Alexa request signature' });

      let envelope: AlexaSkillEnvelope;
      try {
        envelope = JSON.parse(rawBuffer.toString('utf8')) as AlexaSkillEnvelope;
      } catch {
        return json(400, { error: 'Invalid Alexa JSON' });
      }
      const envErr = validateAlexaEnvelopeTimestampAndSkill(envelope);
      if (envErr) return json(400, { error: envErr });

      const reqType = envelope.request?.type ?? '';
      if (reqType === 'SessionEndedRequest') {
        return json(200, { version: '1.0', response: {} });
      }

      const alexaUserId =
        envelope.session?.user?.userId ??
        envelope.context?.System?.user?.userId ??
        '';
      if (!alexaUserId) {
        return json(200, buildAlexaSpeechResponse('Unable to identify this Alexa device.', true));
      }

      const alexaPersonId = envelope.context?.System?.person?.personId;
      const householdAccounts = await findAllLinkedAlexaAccounts(pool, alexaUserId);
      const resolvedAlexa = await resolveLinkedAlexaAccount(pool, alexaUserId, alexaPersonId);
      let linked = resolvedAlexa?.account ?? null;
      const matchedByVoice = resolvedAlexa?.matchedBy === 'voice';

      // Extract spoken utterance across LaunchRequest / IntentRequest
      const intentName = envelope.request?.intent?.name ?? '';
      const slots = envelope.request?.intent?.slots ?? {};
      const slotValues = Object.values(slots)
        .map(s => (typeof s?.value === 'string' ? s.value.trim() : ''))
        .filter(Boolean)
        .join(' ')
        .trim();

      if (
        intentName === 'AMAZON.StopIntent' ||
        intentName === 'AMAZON.CancelIntent' ||
        intentName === 'AMAZON.NavigateHomeIntent'
      ) {
        return json(200, buildAlexaSpeechResponse('Goodbye.', true));
      }

      if (intentName === 'AMAZON.HelpIntent') {
        const helpSpeech = linked
          ? `Active profile is ${spokenAccountLabel(linked.username)}. Tell me anything to record, ask how your progress looks, ${
              householdAccounts.length >= 2
                ? 'say switch to followed by a name to change profiles, '
                : 'have another household member pair their 6-digit code to enable profile switching, '
            }or say stop.`
          : 'Open Profile Settings in Vantage on your phone or browser, tap Pair Echo voice skill, and say link followed by the 6-digit code.';
        return json(200, buildAlexaSpeechResponse(helpSpeech, false, 'What would you like to do?'));
      }

      // Check if the user is speaking a 6-digit pairing code (supports linking additional household members on the same Echo!)
      const spokenCode = extractSpokenDigits(slotValues);
      if (spokenCode && (!linked || intentName === 'LinkAccountIntent' || /\b(link|pair|code|connect)\b/i.test(slotValues))) {
        const paired = await consumeAlexaPairCode(pool, spokenCode, alexaUserId, Date.now(), alexaPersonId);
        if (!paired) {
          return json(
            200,
            buildAlexaSpeechResponse(
              'That 6-digit code was invalid or expired. Tap Pair Echo voice skill in Vantage Settings for a fresh code and try again.',
              false,
              'Say link followed by your 6-digit code.'
            )
          );
        }
        trackAlexaSessionSpeaker(envelope.session?.sessionId, paired.workspace, envelope.session?.new);
        const updatedHousehold = await findAllLinkedAlexaAccounts(pool, alexaUserId);
        const switchNote = updatedHousehold.length >= 2
          ? ` Both household profiles are now connected (${updatedHousehold.map(a => spokenAccountLabel(a.username)).join(' and ')}).`
          : '';
        return json(
          200,
          buildAlexaSpeechResponse(
            `Hi ${spokenAccountLabel(paired.username)} — connected!${switchNote} What would you like to record or check?`,
            false,
            'Tell me anything to record or ask a question.'
          )
        );
      }

      if (!linked) {
        return json(
          200,
          buildAlexaSpeechResponse(
            'Welcome to Vantage. To connect in ten seconds, open Vantage Settings, tap Pair Echo voice skill, and say link followed by your 6-digit code.',
            false,
            'Say link followed by your 6-digit code.'
          )
        );
      }

      if (reqType === 'LaunchRequest') {
        trackAlexaSessionSpeaker(envelope.session?.sessionId, linked.workspace, envelope.session?.new);
        const speakerLabel = spokenAccountLabel(linked.username);
        const greeting = householdAccounts.length >= 2
          ? matchedByVoice
            ? `Hi ${speakerLabel}, recognized your voice — your profile is active. What would you like to record or ask?`
            : `Hi ${speakerLabel}, your profile is active. Say this is followed by your name to switch profiles, or tell me what to record or ask.`
          : `Hi ${speakerLabel}, Vantage is ready on your profile. What would you like to record or ask?`;
        return json(
          200,
          buildAlexaSpeechResponse(greeting, false, 'Tell me an entry to log, or ask about your progress.')
        );
      }

      const alexaIntentPrefix: Record<string, string> = {
        WhatIntent: 'what ',
        WhoIntent: 'who ',
        HowIntent: 'how ',
        WhyIntent: 'why ',
        WhenIntent: 'when ',
        WhereIntent: 'where ',
        ExplainIntent: 'explain ',
        CompareIntent: 'compare ',
        LogIntent: 'log ',
        ShowIntent: 'show ',
        UpdateIntent: 'update ',
        RemoveIntent: 'remove ',
        CreateIntent: 'create ',
        SwitchIntent: 'switch to '
      };
      const prefix = alexaIntentPrefix[intentName] ?? '';
      let userMessage = slotValues ? `${prefix}${slotValues}`.trim() : '';
      console.info('[alexa]', JSON.stringify({ reqType, intentName, slotValues, userMessage, active: linked.username }));
      if (intentName === 'AMAZON.YesIntent') userMessage = 'yes';
      else if (intentName === 'AMAZON.NoIntent') userMessage = 'no';
      else if (intentName === 'UndoIntent' && !userMessage) userMessage = 'undo';
      else if (intentName === 'SignOffIntent' && !userMessage) {
        return json(200, buildAlexaSpeechResponse(DEFAULT_ALEXA_SIGNOFF_SPEECH, true));
      }

      const directive = matchAlexaHouseholdDirective(userMessage, householdAccounts);
      if (directive) {
        if (directive.kind === 'whoami') {
          trackAlexaSessionSpeaker(envelope.session?.sessionId, linked.workspace, envelope.session?.new);
          const allLabels = householdAccounts.map(a => spokenAccountLabel(a.username)).join(', ');
          const speech = householdAccounts.length >= 2
            ? `Hi ${spokenAccountLabel(linked.username)} — your profile is active${matchedByVoice ? ' (matched by your voice)' : ''}. Connected household profiles: ${allLabels}.`
            : `Hi ${spokenAccountLabel(linked.username)} — only your profile is connected on this Echo right now.`;
          return json(200, buildAlexaSpeechResponse(`${speech} What next?`, false, 'What would you like to record or ask?'));
        }
        if (directive.kind === 'single-account-only') {
          if (directive.matchesActive && alexaPersonId) {
            await bindAlexaPersonVoiceId(pool, directive.active.workspace, alexaUserId, alexaPersonId);
          }
          trackAlexaSessionSpeaker(envelope.session?.sessionId, directive.active.workspace, envelope.session?.new);
          const activeLabel = spokenAccountLabel(directive.active.username);
          const msg = directive.matchesActive
            ? `Hi ${activeLabel} — your profile is active${alexaPersonId ? ' and your voice is now saved' : ''}. Only your account is connected on this Echo right now; have the second person pair their 6-digit code from Vantage Settings to unlock profile switching.`
            : `Only ${activeLabel} is connected on this Echo so far. Profile switching unlocks once both accounts connect — have ${directive.asked} open Vantage Settings, tap Pair Echo voice skill, and say link followed by their 6-digit code.`;
          return json(200, buildAlexaSpeechResponse(msg, false, 'What would you like to record or ask?'));
        }
        if (directive.kind === 'switch') {
          setActiveAlexaWorkspace(alexaUserId, directive.account.workspace);
          if (alexaPersonId) {
            await bindAlexaPersonVoiceId(pool, directive.account.workspace, alexaUserId, alexaPersonId);
          }
          trackAlexaSessionSpeaker(envelope.session?.sessionId, directive.account.workspace, false);
          return json(
            200,
            buildAlexaSpeechResponse(
              `Hi ${spokenAccountLabel(directive.account.username)} — switched to your profile${alexaPersonId ? ' and recognized your voice for next time' : ''}. What would you like to record or check?`,
              false,
              'Tell me anything to record or ask a question.'
            )
          );
        }
        if (directive.kind === 'switch-not-found') {
          const allLabels = householdAccounts.map(a => spokenAccountLabel(a.username)).join(', ');
          return json(
            200,
            buildAlexaSpeechResponse(
              `I don't see a connected profile matching ${directive.asked}. Connected profiles on this Echo are: ${allLabels}. Have them tap Pair Echo voice skill in their Vantage Settings and say link followed by their 6-digit code first.`,
              false,
              'Which profile would you like to use?'
            )
          );
        }
        if (directive.kind === 'switch-and-run') {
          setActiveAlexaWorkspace(alexaUserId, directive.account.workspace);
          if (alexaPersonId) {
            await bindAlexaPersonVoiceId(pool, directive.account.workspace, alexaUserId, alexaPersonId);
          }
          linked = directive.account;
          userMessage = directive.rest;
        }
        if (directive.kind === 'scoped') {
          setActiveAlexaWorkspace(alexaUserId, directive.account.workspace);
          linked = directive.account;
          userMessage = directive.rest;
        }
      }

      if (!userMessage) {
        return json(
          200,
          buildAlexaSpeechResponse(
            'I did not catch that. Tell me what you want to record or ask, or say bye when done.',
            false,
            'What would you like to record or ask?'
          )
        );
      }

      const alexaSessionKey = `alexa-${linked.workspace.slice(-8)}-${createHash('sha256').update(alexaUserId).digest('hex').slice(0, 16)}`;

      // Only end session on explicit short sign-off words ("bye", "goodbye", "ok bye", "that's it") — everything else goes straight to the web AI engine
      const pendingNow = await loadPendingRows(pool, linked.workspace).catch(() => []);
      if (userMessage.split(/\s+/).length <= 4 && isAlexaSignOffUtterance(userMessage, pendingNow.length > 0)) {
        clearAlexaSessionTurnBuffer(alexaSessionKey);
        return json(200, buildAlexaSpeechResponse(DEFAULT_ALEXA_SIGNOFF_SPEECH, true));
      }

      const limit = takeLimit(alexaSessionKey, 'chat');
      if (!limit.allowed) {
        return json(200, buildAlexaSpeechResponse(limit.refusal, true));
      }

      const progTimer = setTimeout(() => {
        void sendAlexaProgressiveResponse(
          envelope.context?.System?.apiEndpoint,
          envelope.context?.System?.apiAccessToken,
          envelope.request?.requestId,
          'Checking your workspace.'
        );
      }, 850);

      try {
        const briefingPrefs = await readEchoBriefingStatus(pool, linked.workspace, linked.username).catch(() => null);
        const timeZone = briefingPrefs?.timeZone || 'Asia/Kolkata';
        let day: { localDate: string; timeZone: string };
        try {
          day = { localDate: dateInZone(new Date().toISOString(), timeZone), timeZone };
        } catch {
          day = { localDate: dateInZone(new Date().toISOString(), 'UTC'), timeZone: 'UTC' };
        }
        const registered = await privateLegoAllowed(pool, linked.workspace, linked.username);
        const control = await readAdaptiveControl(pool);
        const generate = adaptiveChat?.generate
          ? async (messages: readonly Message[], seed: number, onPartial?: (text: string) => void) => {
              const generation = await adaptiveChat.generate!(messages, seed, onPartial);
              return { text: generation.text, model: generation.model };
            }
          : undefined;
        allowWorkspace(linked.workspace);
        const alexaContext = issued.issue(linked.workspace, linked.username);
        const turn = await conversationTurn({
          pool,
          workspace: linked.workspace,
          owner: linked.username,
          sessionKey: alexaSessionKey,
          message: userMessage,
          day,
          router,
          context: alexaContext,
          composer: adaptiveComposer,
          generate,
          registered,
          allowUi: control.enabled,
          interrupted: false,
          voice: true,
          ...(householdAccounts.length >= 2 ? {
            householdContext: {
              activeProfile: spokenAccountLabel(linked.username),
              linkedProfiles: householdAccounts.map(a => spokenAccountLabel(a.username))
            },
            switchProfile: async (name: string) => {
              const target = matchAccountBySpokenName(name, householdAccounts);
              if (!target) {
                const labels = householdAccounts.map(a => spokenAccountLabel(a.username)).join(', ');
                return { ok: false, message: `No linked profile matched "${name}". Connected profiles: ${labels}.` };
              }
              setActiveAlexaWorkspace(alexaUserId, target.workspace);
              if (alexaPersonId) {
                await bindAlexaPersonVoiceId(pool, target.workspace, alexaUserId, alexaPersonId);
              }
              trackAlexaSessionSpeaker(envelope.session?.sessionId, target.workspace, envelope.session?.new);
              const label = spokenAccountLabel(target.username);
              return { ok: true, label, message: `Switched active profile to ${label}.` };
            }
          } : {})
        });
        const rawSpeech = (turn.spoken && turn.spoken.trim()) || turn.reply || 'Done.';
        const sessionTrack = trackAlexaSessionSpeaker(
          envelope.session?.sessionId,
          linked.workspace,
          envelope.session?.new
        );
        const voiceVerifiedForTarget =
          matchedByVoice && resolvedAlexa?.account.workspace === linked.workspace && !directive;
        const confirmedSpeech =
          householdAccounts.length >= 2 && !voiceVerifiedForTarget
            ? prefixAlexaSpeakerConfirmation(rawSpeech, linked.username, 'for')
            : directive?.kind === 'switch-and-run' || directive?.kind === 'scoped' || sessionTrack.shouldConfirmName
              ? prefixAlexaSpeakerConfirmation(rawSpeech, linked.username, 'hi')
              : rawSpeech;
        return json(200, buildAlexaSpeechResponse(`${confirmedSpeech} Anything else?`, false, 'Take your time — tell me more, or say bye when done.'));
      } finally {
        clearTimeout(progTimer);
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/devices/pair-claim') {
      const remoteAddr = req.socket.remoteAddress ?? '';
      const isLoopback =
        remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
      if (!isLoopback) {
        return json(403, { error: 'Adapter pairing claim is restricted to local host' });
      }
      const parsed = z.strictObject({ code: z.string().trim().min(4).max(16) }).safeParse(
        await body(req, 2048).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Invalid pairing code payload' });
      const claimed = await claimDevicePairCode(pool, parsed.data.code);
      if (!claimed) return json(404, { error: 'Invalid or expired pairing code' });
      return json(200, claimed);
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/devices/launch') {
      const ticket = (url.searchParams.get('ticket') ?? '').trim();
      const consumed = consumeDeviceLaunchTicket(ticket);
      if (!consumed) {
        return json(401, { error: 'Launch link expired — reopen from your connected device or messaging app.' });
      }
      allowWorkspace(consumed.workspace);
      if (consumed.revision !== undefined && consumed.revision > 0) {
        await personalActivate(pool, consumed.workspace, consumed.username, consumed.revision).catch(() => null);
      }
      const cookieTok = randomBytes(32).toString('hex');
      const cookieDigest = tokenDigest(cookieTok);
      await pool.query(
        'INSERT INTO device_logins(token_hash, username, workspace) VALUES ($1,$2,$3)',
        [cookieDigest, consumed.username, consumed.workspace]
      );
      sessions.set(cookieDigest, {
        username: consumed.username,
        workspace: consumed.workspace,
        expiresAt: Date.now() + sessionLifetime
      });
      const nextDest = sanitizeNextPath(url.searchParams.get('next'));
      const secureFlag = proto === 'https' ? '; Secure' : '';
      res.writeHead(302, {
        'set-cookie': `health_session=${cookieTok}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(sessionLifetime / 1000)}${secureFlag}`,
        location: nextDest
      });
      res.end();
      return;
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/drive-vault/oauth/callback') {
      const page = (status: number, title: string, message: string) => {
        const esc = (t: string) => t.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
        res.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
        return res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>`
          + '<style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f7f9;color:#1a1d21}'
          + 'main{max-width:420px;margin:16px;padding:28px 24px;background:#fff;border-radius:16px;box-shadow:0 2px 12px rgba(0,0,0,.08);text-align:center}h1{font-size:1.25rem;margin:0 0 12px}p{line-height:1.5;margin:8px 0;color:#444}</style></head>'
          + `<body><main><h1>${esc(title)}</h1><p>${esc(message)}</p><p>You can close this tab and return to Vantage.</p></main></body></html>`
        );
      };
      const signed = verifyOAuthState(url.searchParams.get('state') ?? '');
      if (!signed) return page(400, 'Link expired', 'This Google Drive sign-in link is invalid or has expired. Start again with /drive connect.');
      if (url.searchParams.get('error')) return page(400, 'Google Drive not connected', 'Google sign-in was cancelled or declined.');
      const code = url.searchParams.get('code') ?? '';
      if (!code || !isDriveOAuthConfigured()) return page(400, 'Google Drive not connected', 'Google Drive sign-in is not available right now.');
      try {
        allowWorkspace(signed.workspaceId);
        const tokens = await exchangeCodeForTokens({ code, redirectUri: driveRedirectUri(oauthOrigin) });
        if (!tokens.refreshToken) return page(400, 'Google Drive not connected', 'Google did not grant offline access. Remove Vantage under your Google account permissions and try again.');
        const email = await fetchGoogleUserEmail(tokens.accessToken);
        const current = await readDriveVault(pool, signed.workspaceId, signed.owner);
        await ensureDriveFolderPath(tokens.accessToken, current.rootFolder);
        await connectDriveOAuth(pool, signed.workspaceId, signed.owner, { refreshToken: tokens.refreshToken, googleEmail: email });
        return page(200, `Google Drive Connected${email ? ` (${email})` : ''}`, `Your Vantage backups & files will sync to My Drive/${current.rootFolder}.`);
      } catch {
        return page(500, 'Google Drive not connected', 'Something went wrong while connecting. Please try again.');
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/calendar/oauth/callback') {
      const page = (status: number, title: string, message: string) => {
        const esc = (t: string) => t.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
        res.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
        return res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>`
          + '<style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f7f9;color:#1a1d21}'
          + 'main{max-width:420px;margin:16px;padding:28px 24px;background:#fff;border-radius:16px;box-shadow:0 2px 12px rgba(0,0,0,.08);text-align:center}h1{font-size:1.25rem;margin:0 0 12px}p{line-height:1.5;margin:8px 0;color:#444}</style></head>'
          + `<body><main><h1>${esc(title)}</h1><p>${esc(message)}</p><p>You can close this tab and return to Vantage.</p></main></body></html>`
        );
      };
      try {
        const signed = verifyOAuthState(url.searchParams.get('state') ?? '');
        if (!signed) return page(400, 'Link expired', 'This calendar sign-in link is invalid or has expired. Start again with /cal connect.');
        if (url.searchParams.get('error')) return page(400, 'Calendar not connected', 'Google sign-in was cancelled or declined.');
        const code = url.searchParams.get('code') ?? '';
        if (!code || !isDriveOAuthConfigured()) return page(400, 'Calendar not connected', 'Calendar sign-in is not available right now.');
        allowWorkspace(signed.workspaceId);
        const tokens = await exchangeCodeForTokens({ code, redirectUri: calendarRedirectUri(oauthOrigin) });
        if (!tokens.refreshToken) return page(400, 'Calendar not connected', 'Google did not grant offline access. Remove Vantage under your Google account permissions and try again.');
        const email = await fetchGoogleUserEmail(tokens.accessToken);
        const label = signed.label || 'Personal';
        await connectGoogleCalendar(pool, signed.workspaceId, signed.owner, { label, refreshToken: tokens.refreshToken, googleEmail: email });
        return page(200, `Calendar Connected (${label})${email ? ` – ${email}` : ''}`, 'Vantage can now read (never change) this calendar to show your day and free time.');
      } catch {
        return page(500, 'Calendar not connected', 'Something went wrong while connecting. Please try again.');
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/email-sync/oauth/callback') {
      const page = (status: number, title: string, message: string) => {
        const esc = (t: string) => t.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
        res.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
        return res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>`
          + '<style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f7f9;color:#1a1d21}'
          + 'main{max-width:420px;margin:16px;padding:28px 24px;background:#fff;border-radius:16px;box-shadow:0 2px 12px rgba(0,0,0,.08);text-align:center}h1{font-size:1.25rem;margin:0 0 12px}p{line-height:1.5;margin:8px 0;color:#444}</style></head>'
          + `<body><main><h1>${esc(title)}</h1><p>${esc(message)}</p><p>You can close this tab and return to Vantage.</p></main></body></html>`
        );
      };
      try {
        const signed = verifyOAuthState(url.searchParams.get('state') ?? '');
        if (!signed) return page(400, 'Link expired', 'This Gmail sign-in link is invalid or has expired. Start again with /email connect.');
        if (url.searchParams.get('error')) return page(400, 'Gmail not connected', 'Google sign-in was cancelled or declined.');
        const code = url.searchParams.get('code') ?? '';
        if (!code || !isDriveOAuthConfigured()) return page(400, 'Gmail not connected', 'Gmail sign-in is not available right now.');
        allowWorkspace(signed.workspaceId);
        const tokens = await exchangeCodeForTokens({ code, redirectUri: gmailRedirectUri(oauthOrigin) });
        if (!tokens.refreshToken) return page(400, 'Gmail not connected', 'Google did not grant offline access. Remove Vantage under your Google account permissions and try again.');
        const email = await fetchGoogleUserEmail(tokens.accessToken);
        await connectEmailSync(pool, signed.workspaceId, signed.owner, { refreshToken: tokens.refreshToken, googleEmail: email, scope: tokens.scope });
        return page(200, `Gmail Connected${email ? ` (${email})` : ''}`, 'Vantage can now read your mail. Only when you tap, it can archive, mark read, star, or move a message to Trash (recoverable in Gmail). It never sends mail and never permanently deletes anything.');
      } catch {
        return page(500, 'Gmail not connected', 'Something went wrong while connecting. Please try again.');
      }
    }
    const coreError = (error: unknown) => {
      if (error instanceof CoreIngestError) return json(error.status, { error: error.message });
      if (error instanceof Error && error.message === 'idempotency conflict') return json(409, { error: error.message });
      if (error instanceof Error && error.message === 'entry unavailable') return json(404, { error: 'Table not found.' });
      return json(422, { error: error instanceof Error ? error.message : 'The row could not be saved.' });
    };
    // Vantage MCP. Bearer device tokens only: it runs before the cookie session check and never reads a cookie.
    if (mode === 'personal' && url.pathname === MCP_PATH) {
      let response: McpHttpResponse;
      try {
        response = await handleMcpHttp({
          method: req.method ?? '',
          expectedOrigin,
          origin: typeof req.headers.origin === 'string' ? req.headers.origin : undefined,
          authorization: typeof authorization === 'string' ? authorization : undefined,
          contentType: typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined,
          protocolVersion: typeof req.headers['mcp-protocol-version'] === 'string' ? req.headers['mcp-protocol-version'] : undefined,
          body: req.method === 'POST' ? await readBoundedText(req, MCP_BODY_LIMIT_BYTES) : ''
        }, {
          verify: token => verifyDeviceToken(pool, token),
          touch: identity => recordDeviceSeen(pool, identity),
          runFor: identity => ({ scopes: identity.device.scopes, run: (name, args) => runMcpTool(pool, identity, name, args) }),
          log: line => console.log(JSON.stringify(line))
        });
      } catch {
        response = {
          status: 500,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
          body: JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Vantage could not answer. Try again.' } })
        };
      }
      res.writeHead(response.status, response.headers).end(response.body);
      return;
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/core/v1/ingest') {
      const presented = /^Bearer (vnt_dev_[a-f0-9]{64})$/.exec(typeof authorization === 'string' ? authorization : '')?.[1];
      const verified = presented ? await verifyDeviceToken(pool, presented) : null;
      if (!verified) return json(401, { error: 'Device token is missing, invalid or revoked.' });
      const parsed = deviceIngestInput.safeParse(await body(req, 16_384).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid ingest payload.' });
      try {
        const result = await ingestDeviceEvent(pool, {
          workspace: verified.workspace, owner: verified.owner, device: verified.device, ...parsed.data
        });
        return json(result.replayed ? 200 : 201, { ...result.saved, replayed: result.replayed, ...(result.batchId ? { batchId: result.batchId } : {}) });
      } catch (error) {
        return coreError(error);
      }
    }
    if (mode === 'personal' && isCoreReadRoute(req.method ?? '', url.pathname) && typeof authorization === 'string' && authorization.startsWith('Bearer vnt_dev_')) {
      const presented = /^Bearer (vnt_dev_[a-f0-9]{64})$/.exec(authorization)?.[1];
      const verified = presented ? await verifyDeviceToken(pool, presented) : null;
      if (!verified) return json(401, { error: 'Device token is missing, invalid or revoked.' });
      const parsedBody = req.method === 'POST' ? await body(req, 4096).catch(() => null) : undefined;
      const result = await runCoreRead(
        pool,
        { workspace: verified.workspace, owner: verified.owner, device: verified.device },
        { pathname: url.pathname, search: url.searchParams, body: parsedBody }
      );
      return json(result.status, result.body);
    }
    const session = cookieLive ? sessions.get(cookieLive) : cookieDevice?.record ?? device?.record ?? sessions.get(key);
    if (!session || session.expiresAt <= Date.now()) {
      if (url.pathname === '/api/v1/siri/voice') {
        return json(401, buildSiriVoiceUnauthorizedPayload());
      }
      return json(401, { error: 'Sign in to continue' });
    }
    allowWorkspace(session.workspace);
    if (req.method === 'POST' && url.pathname === '/api/v1/telemetry') {
      const parsed = z.strictObject({
        eventType: z.string().trim().min(1).max(80),
        payload: z.record(z.string(), z.unknown()).optional()
      }).safeParse(await body(req, 16_384).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid telemetry payload' });
      await recordTelemetry(session.workspace, session.username, parsed.data.eventType, parsed.data.payload ?? {});
      return json(200, { recorded: true });
    }
    if (mode === 'personal' && url.pathname === '/api/core/v1/devices') {
      const owner = { workspace: session.workspace, owner: session.username };
      try {
        if (req.method === 'GET') return json(200, { devices: await listDeviceTokens(pool, owner) });
        if (req.method === 'POST') {
          const parsed = createDeviceTokenInput.safeParse(await body(req, 4096).catch(() => null));
          if (!parsed.success) return json(400, { error: 'Invalid device payload.' });
          return json(201, await createDeviceToken(pool, { ...owner, ...parsed.data }));
        }
        if (req.method === 'DELETE') {
          const id = url.searchParams.get('id') ?? '';
          if (!z.string().uuid().safeParse(id).success) return json(400, { error: 'Missing device id.' });
          return json(200, { device: await revokeDeviceToken(pool, { ...owner, id }) });
        }
      } catch (error) {
        return coreError(error);
      }
    }
    if (mode === 'personal' && isCoreReadRoute(req.method ?? '', url.pathname)) {
      const parsedBody = req.method === 'POST' ? await body(req, 4096).catch(() => null) : undefined;
      const result = await runCoreRead(
        pool,
        { workspace: session.workspace, owner: session.username },
        { pathname: url.pathname, search: url.searchParams, body: parsedBody }
      );
      return json(result.status, result.body);
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/connectors/catalog') {
      return json(200, readConnectorCatalog());
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/connectors/mappings') {
      return json(200, { mappings: await listConnectorMappings(pool, session.workspace, session.username) });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/connectors/mappings') {
      const parsed = connectorMappingRequestSchema.safeParse(await body(req, 16_384).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid connector mapping' });
      try {
        const saved = await saveConnectorMapping(pool, session.workspace, session.username, parsed.data.table, parsed.data.connector);
        return json(200, saved);
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to save connector mapping' });
      }
    }
    if (mode === 'personal' && req.method === 'DELETE' && url.pathname === '/api/v1/connectors/mappings') {
      const parsed = connectorMappingDeleteSchema.safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid connector mapping delete request' });
      try {
        const result = await removeConnectorMapping(
          pool,
          session.workspace,
          session.username,
          parsed.data.table,
          parsed.data.source,
          parsed.data.metricKey,
          parsed.data.field
        );
        return json(200, result);
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to remove connector mapping' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/connectors/token') {
      const token = randomBytes(32).toString('hex');
      const digest = tokenDigest(token);
      await pool.query(
        'INSERT INTO device_logins(token_hash, username, workspace) VALUES ($1,$2,$3)',
        [digest, session.username, session.workspace]
      );
      const reqHost = req.headers.host || process.env.LIFE_OS_PUBLIC_HOST?.trim() || 'localhost';
      const origin = `${proto}://${reqHost}`;
      return json(200, {
        token,
        origin,
        setupKey: `${origin}|${token}`,
        syncEndpoint: `${origin}/api/v1/connectors/sync`,
        importEndpoint: `${origin}/api/v1/connectors/import-health`,
        appleHealthShortcutUrl: `${origin}/Vantage-Health-Sync.shortcut`,
        appleHealthWebhookUrl: `${origin}/api/v1/connectors/apple-health/shortcut`,
        quickCaptureShortcutUrl: `${origin}/Vantage-Quick-Capture.shortcut`,
        siriVoiceShortcutUrl: `${origin}/Vantage.shortcut`,
        quickCaptureEndpoint: `${origin}/api/v1/connectors/quick-capture`,
        expiresDays: 30
      });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/connectors/apple-health/shortcut') {
      const parsed = connectorShortcutBatchSchema.safeParse(await body(req, 1_100_000).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid Apple Health Shortcut payload' });
      try {
        const samples = parseShortcutMetricPayload(parsed.data);
        const syncResult = samples.length
          ? await syncConnectorSamples(pool, session.workspace, session.username, samples, { autoProvision: true })
          : { synced: 0, updated: 0, skipped: 0, readinessScore: undefined as number | undefined };

        let locationUpdated = false;
        let placeText = '';
        let notifiedViewers = 0;
        const coords = parseShortcutCoordinates(parsed.data);
        if (coords) {
          const cleanTrigger = parsed.data.triggerContext
            ? `ios_${parsed.data.triggerContext.replace(/[^a-z0-9_-]/gi, '').slice(0, 22)}`
            : 'ios_shortcut';
          const locRes = await recordUserLocation(pool, session.workspace, session.username, {
            latitude: coords.latitude,
            longitude: coords.longitude,
            ...(coords.accuracyMeters !== undefined ? { accuracyMeters: coords.accuracyMeters } : {}),
            source: cleanTrigger || 'ios_shortcut',
            timeZone: parsed.data.timeZone
          }).catch(() => null);
          if (locRes?.location) {
            locationUpdated = true;
            placeText = locRes.location.placeText;
            notifiedViewers = locRes.notifiedViewers;
          }
        }

        let capturedSaved = false;
        let capturedSummary = '';
        if (parsed.data.capturedText && parsed.data.capturedText.trim()) {
          const capRes = await recordQuickTransactionCapture(pool, session.workspace, session.username, {
            text: parsed.data.capturedText.trim(),
            timeZone: parsed.data.timeZone
          }).catch(() => null);
          if (capRes?.ok) {
            capturedSaved = true;
            capturedSummary = `${capRes.counterparty} (${capRes.amount}) -> ${capRes.tableName}`;
          }
        }

        const [recentReminderRes, openFollowups, sprintOverview] = await Promise.all([
          pool
            .query<{ title: string }>(
              `SELECT title FROM reminder_outbox
                WHERE workspace = $1 AND lower(owner) = lower($2)
                  AND status IN ('pending', 'sent')
                  AND scheduled_for >= now() - interval '90 minutes'
                ORDER BY scheduled_for DESC LIMIT 1`,
              [session.workspace, session.username]
            )
            .catch(() => ({ rows: [] as Array<{ title: string }> })),
          listOpenTurnFollowups(pool, session.workspace, session.username).catch(() => []),
          getMicroSprintOverview(pool, session.workspace, session.username, parsed.data.timeZone).catch(() => null)
        ]);

        const dueReminderTitle = recentReminderRes.rows[0]?.title?.trim() || '';
        const pendingQuestion = openFollowups[0]?.assistantPrompt?.trim() || '';
        const activeSprintTitle = sprintOverview?.activeSession?.sprintTitle?.trim() || '';
        const topStalledTitle = !activeSprintTitle ? sprintOverview?.candidates?.[0]?.title?.trim() || '' : '';

        const totalTouched = syncResult.synced + syncResult.updated;
        const readinessTxt =
          typeof syncResult.readinessScore === 'number' ? ` · Readiness ${syncResult.readinessScore}/100` : '';
        const notificationTitle =
          totalTouched > 0
            ? `Vantage Synced${readinessTxt}`
            : capturedSaved
              ? 'Vantage Quick-Capture Saved'
              : locationUpdated
                ? 'Vantage Location Updated'
                : dueReminderTitle
                  ? `Vantage Reminder: ${dueReminderTitle}`
                  : 'Vantage Connected';

        const bodyParts: string[] = [];
        if (totalTouched > 0) bodyParts.push(`${totalTouched} metrics saved`);
        if (locationUpdated && placeText) bodyParts.push(`📍 ${placeText}`);
        if (capturedSaved && capturedSummary) bodyParts.push(`⚡ ${capturedSummary}`);
        if (dueReminderTitle) bodyParts.push(`⏰ Due: ${dueReminderTitle}`);
        else if (pendingQuestion) bodyParts.push(`💬 Open reply needed: ${pendingQuestion.slice(0, 70)}`);
        else if (activeSprintTitle) bodyParts.push(`⏱ Active sprint: ${activeSprintTitle}`);
        else if (topStalledTitle && parsed.data.triggerContext === 'focus_guard') {
          bodyParts.push(`🎯 25m Sprint ready: ${topStalledTitle}`);
        }
        if (bodyParts.length === 0) {
          bodyParts.push('Cloud sync & token verified.');
        }

        const quietRequested =
          parsed.data.notifyOnDevice === false ||
          parsed.data.notifyOnDevice === 0 ||
          parsed.data.notifyOnDevice === '0';
        const shouldNotify =
          !quietRequested &&
          (totalTouched > 0 ||
            locationUpdated ||
            capturedSaved ||
            Boolean(dueReminderTitle) ||
            Boolean(parsed.data.triggerContext));

        const trigLower = (parsed.data.triggerContext ?? '').toLowerCase();
        const suggestedFocusMode = activeSprintTitle || trigLower === 'focus_guard'
          ? 'Work'
          : trigLower.includes('gym') || trigLower.includes('workout')
            ? 'Fitness'
            : '';

        return json(200, {
          ok: true,
          parsedSamples: samples.length,
          ...syncResult,
          locationUpdated,
          placeText,
          notifiedViewers,
          capturedSaved,
          capturedSummary,
          hasDueReminder: dueReminderTitle ? 1 : 0,
          dueReminderTitle,
          activeSprintTitle,
          suggestedFocusMode,
          hasNotification: shouldNotify ? 1 : 0,
          notifyFlag: shouldNotify ? 'yes' : 'no',
          notificationTitle,
          notificationBody: bodyParts.join(' · ')
        });
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Apple Health Shortcut sync failed' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/connectors/sync') {
      const parsed = connectorSyncRequestSchema.safeParse(await body(req, 65_536).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid connector samples payload' });
      const result = await syncConnectorSamples(pool, session.workspace, session.username, parsed.data.samples);
      return json(200, result);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/connectors/import-health') {
      const parsed = connectorExportImportSchema.safeParse(await body(req, 1_100_000).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Provide source, format (json or csv), and payload.' });
      try {
        const samples = parseConnectorExportPayload(
          parsed.data.source,
          parsed.data.format,
          parsed.data.payload,
          parsed.data.timeZone
        );
        const result = await syncConnectorSamples(pool, session.workspace, session.username, samples);
        return json(200, { parsedSamples: samples.length, ...result });
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Health export import failed' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/connectors/import-statement') {
      const parsed = z.strictObject({
        csv: z.string().min(10).max(500_000),
        onDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        timeZone: z.string().trim().min(1).max(64).default('Asia/Kolkata')
      }).safeParse(await body(req, 600_000).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Provide csv text and onDate (YYYY-MM-DD)' });
      try {
        const { samples, holdingsParsed } = parsePortfolioStatementCsv(parsed.data.csv, parsed.data.onDate, parsed.data.timeZone);
        const result = await syncConnectorSamples(pool, session.workspace, session.username, samples);
        return json(200, { holdingsParsed, samples, ...result });
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Statement import failed' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/starters') {
      return json(200, { starters: starterData().tables });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/a2ui/action') {
      const parsed = a2uiUserActionRequestSchema.safeParse(await body(req, 65536).catch(() => null));
      if (!parsed.success) return json(400, { error: 'That action was not understood.' });
      const { action, dataModel } = parsed.data;
      if (action.name === 'pending.confirm' || action.name === 'pending.cancel') {
        return json(200, { ok: true, via: 'chat', message: action.name === 'pending.confirm' ? 'yes' : 'no' });
      }
      const ctx = z.object({
        trackerId: z.string().uuid(),
        entryId: z.string().uuid(),
        factor: z.number().positive().max(100).optional()
      }).safeParse(action.context);
      if (!ctx.success) return json(400, { error: 'That action needs a row.' });
      try {
        if (action.name === 'entry.remove') {
          await removeEntry(pool, session.workspace, session.username, ctx.data.entryId);
          return json(200, { ok: true, removed: true, reply: 'Removed.' });
        }
        const trackers = await listTrackers(pool, session.workspace, session.username);
        const tracker = trackers.find(item => item.id === ctx.data.trackerId);
        if (!tracker) return json(404, { error: 'Table not found.' });
        const current = await selectTrackerEntry(pool, session.workspace, session.username, ctx.data.entryId);
        if (!current || current.trackerId !== tracker.id) return json(404, { error: 'Row not found.' });
        const storedValues = current.values && typeof current.values === 'object' && !Array.isArray(current.values)
          ? current.values as Record<string, unknown> : {};
        let nextValues: Record<string, unknown> = {};
        if (action.name === 'entry.scale') {
          const keyName = tracker.fields.find(field => field.type === 'text' && field.name !== tracker.timeField)?.name;
          const qty = detectQuantityField(tracker.fields, tracker.timeField, keyName);
          const base = qty ? Number(storedValues[qty.name]) : NaN;
          if (!qty || !Number.isFinite(base) || base <= 0 || !ctx.data.factor) return json(400, { error: 'This row has no amount to scale.' });
          nextValues = { [qty.name]: Math.round(base * ctx.data.factor * 100) / 100 };
        } else {
          const edited = dataModel?.values;
          const allowed = new Set(tracker.fields.map(field => field.name).filter(name => name !== tracker.timeField));
          if (edited && typeof edited === 'object' && !Array.isArray(edited)) {
            for (const [name, value] of Object.entries(edited as Record<string, unknown>)) {
              if (allowed.has(name)) nextValues[name] = value;
            }
          }
        }
        await correctEntry(pool, session.workspace, session.username, ctx.data.entryId, nextValues);
        const updated = await selectTrackerEntry(pool, session.workspace, session.username, ctx.data.entryId);
        const updatedValues = updated?.values && typeof updated.values === 'object' && !Array.isArray(updated.values)
          ? updated.values as Record<string, unknown> : nextValues;
        const surface = buildEntryA2uiSurface({
          trackerId: tracker.id,
          trackerName: tracker.name,
          timeField: tracker.timeField,
          fields: tracker.fields,
          entryId: ctx.data.entryId,
          values: updatedValues
        });
        return json(200, { ok: true, reply: 'Updated.', surface });
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'That change was not saved.' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/a2ui/page') {
      const pageName = url.searchParams.get('name')?.trim() ?? '';
      if (!pageName) return json(400, { error: 'Name the page.' });
      const zoneParam = url.searchParams.get('zone')?.trim() || 'Asia/Kolkata';
      let localDate: string;
      let zoneUsed = zoneParam;
      try { localDate = url.searchParams.get('date')?.trim() || dateInZone(new Date().toISOString(), zoneParam); }
      catch { zoneUsed = 'UTC'; localDate = dateInZone(new Date().toISOString(), 'UTC'); }
      const views = await personalList(pool, session.workspace, session.username, { includePageSpec: true });
      const view = views.find(item => item.name.toLowerCase() === pageName.toLowerCase());
      if (!view?.pageSpec) return json(404, { error: 'Page not found.' });
      const registered = needsRegisteredCatalog(view.pageSpec);
      if (registered && !(await privateLegoAllowed(pool, session.workspace, session.username))) {
        return json(403, { error: 'This page needs a private block that is not enabled.' });
      }
      const pageContext = issued.issue(session.workspace, session.username);
      const data = await executePageSpec(view.pageSpec, { localDate, timeZone: zoneUsed }, router, pageContext, {
        registered, pool, workspace: session.workspace, owner: session.username
      });
      const surface = pageSpecToA2uiSurface(view.pageSpec, data.queries.map(query => ({ id: query.id, rows: query.rows })), `page-${view.name}`);
      return json(200, { surface, envelopes: surfaceToWireEnvelopes(surface) });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/focus-strip') {
      const zoneParam = url.searchParams.get('zone')?.trim() || 'Asia/Kolkata';
      let todayStr: string;
      try {
        todayStr = dateInZone(new Date().toISOString(), zoneParam);
      } catch {
        todayStr = dateInZone(new Date().toISOString(), 'UTC');
      }
      const strip = await readTodayFocusStrip(pool, session.workspace, session.username, todayStr, 4);
      return json(200, strip);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/extract-photo') {
      const limit = takeLimit(key, 'chat');
      if (!limit.allowed) return json(429, { error: limit.refusal });
      const parsed = z.strictObject({
        imageBase64: z.string().min(16),
        mimeType: z.string().trim().min(5).max(64).default('image/jpeg'),
        hint: z.string().max(240).optional(),
        archive: z.boolean().optional(),
        caption: z.string().trim().max(300).optional(),
        timeZone: z.string().trim().max(80).optional()
      }).safeParse(await body(req, 6_000_000).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Provide imageBase64 and mimeType' });
      try {
        if (parsed.data.archive === true) {
          const buffer = Buffer.from(parsed.data.imageBase64.replace(/^data:[^;]+;base64,/, ''), 'base64');
          if (buffer.length > 0) {
            const ext = parsed.data.mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'jpg';
            const fileName = `${(parsed.data.caption || 'photo').slice(0, 60)}-${Date.now()}.${ext}`;
            const stored = await archiveToDrive({ pool, workspace: session.workspace, owner: session.username, kind: 'scan', fileName, buffer });
            await upsertDocumentArchives(pool, session.workspace, session.username, [{
              name: fileName, mimeType: parsed.data.mimeType, folderPath: stored.remotePath.split('/').slice(0, -1).join('/'),
              remotePath: stored.remotePath, provider: stored.provider, hasLocalCopy: stored.provider === 'local',
              webViewLink: stored.provider === 'gdrive' && /^https?:/.test(stored.fileUrl) ? stored.fileUrl : '',
              driveFileId: stored.driveFileId,
              category: 'scan', notes: parsed.data.caption ?? '',
              documentDate: dateInZone(new Date().toISOString(), parsed.data.timeZone || 'UTC')
            }]).catch(() => []);
          }
        }
        const storedTrackers = await listTrackers(pool, session.workspace, session.username).catch(() => []);
        const schemaHints = storedTrackers.map(t => ({
          name: t.name,
          fields: t.fields.map(f => ({ name: f.name, label: f.label, type: f.type, unit: f.unit }))
        }));
        const extracted = await extractPhotoNote(
          parsed.data.imageBase64,
          parsed.data.mimeType,
          parsed.data.hint,
          schemaHints
        );
        return json(200, extracted);
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to read photo' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/privacy') {
      return json(200, await readPrivacyPreferences(pool, session.workspace));
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/personal/daily-audit') {
      return json(200, await readDailyAuditState(pool, session.workspace, session.username));
    }
    if (mode === 'personal' && req.method === 'PATCH' && url.pathname === '/api/v1/personal/daily-audit/settings') {
      const parsed = dailyAuditSettingsPatchSchema.safeParse(await body(req, 4_096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid daily audit settings' });
      try {
        return json(200, await saveDailyAuditSettings(pool, session.workspace, session.username, parsed.data));
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Invalid daily audit settings' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/personal/daily-audit/run') {
      const limit = takeLimit(key, 'chat');
      if (!limit.allowed) return json(429, { error: limit.refusal });
      const parsed = z.strictObject({
        localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        dryRun: z.boolean().optional()
      }).safeParse(await body(req, 4_096).catch(() => ({})));
      if (!parsed.success) return json(400, { error: 'Invalid daily audit run request' });
      const primaryGen = auditChat?.generate ?? adaptiveChat?.generate;
      const fallbackGen = adaptiveChat?.generate;
      try {
        const result = await runDailyAuditForUser(pool, session.workspace, session.username, {
          ...(parsed.data.localDate ? { localDate: parsed.data.localDate } : {}),
          ...(parsed.data.dryRun !== undefined ? { dryRun: parsed.data.dryRun } : {}),
          ...(primaryGen ? { generate: (msgs, seed) => primaryGen(msgs, seed) } : {}),
          ...(fallbackGen ? { fallbackGenerate: (msgs, seed) => fallbackGen(msgs, seed) } : {})
        });
        return json(200, result);
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to run daily audit' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/personal/daily-audit/decide') {
      const parsed = dailyAuditDecideInputSchema.safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid daily audit decision' });
      try {
        return json(200, await decideDailyAuditItem(pool, session.workspace, session.username, parsed.data));
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to apply daily audit decision' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/privacy') {
      const parsed = privacyPreferencesPatchSchema.safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid privacy preferences' });
      return json(200, await savePrivacyPreferences(pool, session.workspace, parsed.data));
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/personal/documents/archives') {
      return json(200, await listDocumentArchives(pool, session.workspace, session.username));
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/personal/documents/index') {
      const item = z.strictObject({
        archiveId: z.string().trim().min(1).max(120).optional(),
        name: z.string().trim().min(1).max(200),
        driveFileId: z.string().trim().max(200).optional(),
        webViewLink: z.string().trim().max(600).optional(),
        mimeType: z.string().trim().max(120).optional(),
        folderPath: z.string().trim().max(400).optional(),
        tags: z.array(z.string().trim().max(60)).max(30).optional(),
        category: z.string().trim().max(80).optional(),
        documentDate: z.string().trim().max(40).optional(),
        notes: z.string().trim().max(1000).optional()
      });
      const parsed = z.union([item, z.strictObject({ documents: z.array(item).min(1).max(100) })]).safeParse(await body(req, 400_000).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid document index request' });
      const items = 'documents' in parsed.data ? parsed.data.documents : [parsed.data];
      if (items.some(entry => !entry.archiveId && !entry.driveFileId)) return json(400, { error: 'Each document needs a driveFileId or an archiveId' });
      try {
        const documents = await upsertDocumentArchives(pool, session.workspace, session.username, items);
        return json(200, { ok: true, documents });
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to index documents' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/personal/documents/search') {
      const q = (url.searchParams.get('q') ?? '').trim().slice(0, 200);
      const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 10));
      const list = await listIndexedDocuments(pool, session.workspace, session.username);
      if (!q) {
        const recent = [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
        return json(200, { query: q, matches: searchDocumentArchives(recent, '', limit) });
      }
      return json(200, { query: q, matches: searchDocumentArchives(list, q, limit) });
    }
    const documentDownload = /^\/api\/v1\/personal\/documents\/([^/]+)\/download$/.exec(url.pathname);
    if (mode === 'personal' && req.method === 'GET' && documentDownload) {
      const archiveId = decodeURIComponent(documentDownload[1] ?? '');
      const list = await listIndexedDocuments(pool, session.workspace, session.username);
      const doc = list.find(entry => entry.archiveId === archiveId);
      if (!doc) return json(404, { error: 'Document not found' });
      const bytes = await readDocumentBytes(pool, session.workspace, session.username, doc);
      if (!bytes) return json(404, { error: 'File bytes are not available', webViewLink: doc.webViewLink });
      const safeName = doc.name.replace(/[^A-Za-z0-9 ._()-]/g, '_');
      return res.writeHead(200, {
        'content-type': doc.mimeType || 'application/octet-stream',
        'content-length': bytes.length,
        'content-disposition': `attachment; filename="${safeName}"`,
        'cache-control': 'no-store'
      }).end(bytes);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/personal/documents/parse') {
      const parsed = z.strictObject({
        trackerId: z.string().trim().min(1).max(120).optional(),
        autoProposeTable: z.boolean().optional(),
        proposedTableName: z.string().trim().min(1).max(40).optional(),
        fileName: z.string().trim().min(1).max(200),
        mimeType: z.string().trim().max(120).optional(),
        base64: z.string().min(1).max(7_500_000),
        password: z.string().max(200).optional(),
        archive: z.boolean().optional(),
        timeZone: z.string().trim().max(80).optional()
      }).safeParse(await body(req, 8_000_000).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid document parse request' });
      const gen = adaptiveChat?.generate;
      try {
        const result = await parseDocumentForTracker({
          pool,
          workspace: session.workspace,
          owner: session.username,
          ...(parsed.data.trackerId ? { trackerId: parsed.data.trackerId } : {}),
          ...(parsed.data.autoProposeTable !== undefined ? { autoProposeTable: parsed.data.autoProposeTable } : {}),
          ...(parsed.data.proposedTableName ? { proposedTableName: parsed.data.proposedTableName } : {}),
          fileName: parsed.data.fileName,
          ...(parsed.data.mimeType ? { mimeType: parsed.data.mimeType } : {}),
          base64: parsed.data.base64,
          ...(parsed.data.password ? { password: parsed.data.password } : {}),
          ...(parsed.data.archive !== undefined ? { archive: parsed.data.archive } : {}),
          ...(parsed.data.timeZone ? { timeZone: parsed.data.timeZone } : {}),
          ...(gen ? { generate: (msgs, seed) => gen(msgs, seed) } : {}),
          generateWithImages: (prompt, images) => generateTextWithImages(prompt, images)
        });
        return json(200, result);
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to parse document' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/personal/documents/commit') {
      const parsed = z.strictObject({
        previewId: z.string().trim().min(1).max(120)
      }).safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid document commit request' });
      try {
        const result = await commitDocumentPreview({
          pool,
          workspace: session.workspace,
          owner: session.username,
          previewId: parsed.data.previewId,
          archiveFile: documentArchiver(pool, session.workspace, session.username)
        });
        return json(200, result);
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to commit document' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/calendar/sources') {
      return json(200, { sources: await listCalendarSources(pool, session.workspace, session.username), oauthConfigured: isDriveOAuthConfigured() });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/calendar/oauth/start') {
      if (!isDriveOAuthConfigured()) return json(200, { configured: false, authUrl: null });
      const label = (url.searchParams.get('label') ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60) || 'Personal';
      const state = createOAuthState({ workspaceId: session.workspace, owner: session.username, exp: Date.now() + OAUTH_STATE_TTL_MS, label });
      const authUrl = buildCalendarAuthUrl({ state, redirectUri: calendarRedirectUri(oauthOrigin) });
      if (url.searchParams.get('redirect') === '1') {
        res.writeHead(302, { location: authUrl }).end();
        return;
      }
      return json(200, { configured: true, authUrl, label });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/calendar/ics') {
      const parsed = z.strictObject({ label: z.string().trim().min(1).max(60), url: z.string().trim().min(8).max(2000) }).safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'A calendar needs a label and a link.' });
      try {
        return json(200, { sources: await addIcsCalendar(pool, session.workspace, session.username, parsed.data) });
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to add that calendar' });
      }
    }
    if (mode === 'personal' && req.method === 'DELETE' && url.pathname === '/api/v1/calendar/sources') {
      const parsed = z.strictObject({ id: z.string().trim().min(1).max(60) }).safeParse(await body(req, 4_096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid calendar remove request' });
      return json(200, { sources: await removeCalendarSource(pool, session.workspace, session.username, parsed.data.id) });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/calendar/today') {
      const prefs = await readEchoBriefingStatus(pool, session.workspace, session.username).catch(() => null);
      let timeZone = prefs?.timeZone || 'UTC';
      let day: string;
      try { day = dateInZone(new Date().toISOString(), timeZone); } catch { timeZone = 'UTC'; day = dateInZone(new Date().toISOString(), 'UTC'); }
      const requested = url.searchParams.get('date') ?? '';
      if (/^\d{4}-\d{2}-\d{2}$/.test(requested)) day = requested;
      return json(200, await listUpcomingCalendarEventsForUser(pool, session.workspace, session.username, { day, timeZone }));
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/watchdog/upcoming') {
      const prefs = await readEchoBriefingStatus(pool, session.workspace, session.username).catch(() => null);
      let today: string;
      try { today = dateInZone(new Date().toISOString(), prefs?.timeZone || 'UTC'); } catch { today = dateInZone(new Date().toISOString(), 'UTC'); }
      return json(200, await runExpiryWatchdogForUser(pool, session.workspace, session.username, today));
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/personal/daily-rhythm') {
      const config = await readDailyRhythm(pool, session.workspace, session.username);
      return json(200, { ...config, due: dueBriefKind(config, new Date()), sections: [...DAILY_SECTIONS] });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/personal/daily-rhythm') {
      const parsed = z.strictObject({
        enabled: z.boolean().optional(),
        morningTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
        eveningTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
        timeZone: z.string().trim().min(1).max(64).optional(),
        markSentKind: z.enum(['morning', 'evening']).optional(),
        markSentDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        mutedSections: z.array(z.enum(DAILY_SECTIONS)).max(DAILY_SECTIONS.length).optional(),
        skipDate: z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.null()]).optional()
      }).safeParse(await body(req, 4096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Send enabled, morningTime and eveningTime as HH:MM, timeZone, markSentKind with markSentDate, mutedSections from the known section names, or skipDate as YYYY-MM-DD' });
      try {
        const config = await updateDailyRhythm(pool, session.workspace, session.username, parsed.data);
        return json(200, { ...config, due: dueBriefKind(config, new Date()) });
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to save the daily rhythm' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/personal/daily-rhythm/brief') {
      const kind = url.searchParams.get('kind');
      if (kind !== 'morning' && kind !== 'evening') return json(400, { error: 'kind must be morning or evening' });
      const zone = (url.searchParams.get('timeZone') ?? '').trim();
      const deps = { pool, workspace: session.workspace, owner: session.username, ...(zone ? { timeZone: zone } : {}) };
      return json(200, kind === 'morning' ? await buildMorningBriefForUser(deps) : await buildEveningBriefForUser(deps));
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/personal/today') {
      const zone = (url.searchParams.get('timeZone') ?? '').trim();
      if (zone.length > 64) return json(400, { error: 'timeZone is too long' });
      return json(200, await buildTodayHomeForUser(pool, { workspace: session.workspace, owner: session.username, ...(zone ? { timeZone: zone } : {}) }));
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/personal/quick-repeat') {
      // A tap on a "Repeat last" chip: the person's yes. Values are the chip's stored values, checked again on save.
      const parsed = z.strictObject({
        trackerName: z.string().trim().min(1).max(120),
        values: z.record(z.string().min(1).max(80), z.union([z.string().max(500), z.number().finite(), z.boolean(), z.null()])),
        timeZone: z.string().trim().min(1).max(64).optional()
      }).safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success || Object.keys(parsed.data.values).length > 40) return json(400, { error: 'Send trackerName and the values to repeat' });
      try {
        const saved = await quickRepeatLast(pool, {
          workspace: session.workspace,
          owner: session.username,
          trackerName: parsed.data.trackerName,
          values: parsed.data.values,
          ...(parsed.data.timeZone ? { timeZone: parsed.data.timeZone } : {})
        });
        return json(200, saved);
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to repeat that row' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/email-sync') {
      return json(200, { ...(await readEmailSync(pool, session.workspace, session.username)), oauthConfigured: isDriveOAuthConfigured() });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/email-sync/oauth/start') {
      if (!isDriveOAuthConfigured()) return json(200, { configured: false, authUrl: null });
      const current = await readEmailSync(pool, session.workspace, session.username);
      const state = createOAuthState({ workspaceId: session.workspace, owner: session.username, exp: Date.now() + OAUTH_STATE_TTL_MS });
      const authUrl = buildGmailAuthUrl({ state, redirectUri: gmailRedirectUri(oauthOrigin), ...(current.googleEmail ? { loginHint: current.googleEmail } : {}) });
      if (url.searchParams.get('redirect') === '1') {
        res.writeHead(302, { location: authUrl }).end();
        return;
      }
      return json(200, { configured: true, authUrl });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/email-sync/disconnect') {
      return json(200, { ...(await disconnectEmailSync(pool, session.workspace, session.username)), oauthConfigured: isDriveOAuthConfigured() });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/email-sync/rules') {
      const parsed = z.discriminatedUnion('op', [
        z.strictObject({
          op: z.literal('upsert'),
          id: z.string().trim().max(60).optional(),
          label: z.string().trim().max(80).optional(),
          query: z.string().trim().min(1).max(500),
          action: z.enum(['archive_and_parse_pdf', 'archive_attachment', 'notify_only']),
          targetTable: z.string().trim().max(80).optional(),
          enabled: z.boolean().optional()
        }),
        z.strictObject({ op: z.literal('delete'), id: z.string().trim().min(1).max(60) })
      ]).safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid sync rule' });
      try {
        const { op, ...rest } = parsed.data;
        const result = op === 'delete'
          ? await changeEmailRules(pool, session.workspace, session.username, { op: 'delete', id: (rest as { id: string }).id })
          : await changeEmailRules(pool, session.workspace, session.username, { op: 'upsert', rule: rest });
        return json(200, result);
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to save rule' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/email-sync/run') {
      const gen = adaptiveChat?.generate;
      const summary = await runEmailSyncForUser({
        pool,
        workspace: session.workspace,
        owner: session.username,
        ...(gen ? { generate: (msgs, seed) => gen(msgs, seed) } : {}),
        generateWithImages: (prompt, images) => generateTextWithImages(prompt, images)
      });
      return json(200, summary);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/email-sync/digest') {
      try {
        return json(200, await generateEmailDigestForUser({ pool, workspace: session.workspace, owner: session.username }));
      } catch (error) {
        if (error instanceof GmailHttpError && error.status === 403) return json(403, { error: 'Gmail permission is missing. Reconnect Gmail to grant it.', code: 'insufficient_scope' });
        return json(400, { error: error instanceof Error ? error.message : 'Unable to build the inbox digest' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/email-sync/archive') {
      const parsed = z.strictObject({ messageIds: z.array(z.string().trim().min(1).max(64)).min(1).max(ARCHIVE_MAX_IDS) }).safeParse(await body(req, 16_384).catch(() => null));
      if (!parsed.success) return json(400, { error: `Send between 1 and ${ARCHIVE_MAX_IDS} message ids` });
      try {
        const accessToken = await gmailAccessTokenForUser(pool, session.workspace, session.username);
        return json(200, { archivedCount: await archiveGmailMessagesForUser(accessToken, parsed.data.messageIds) });
      } catch (error) {
        if (error instanceof GmailHttpError && error.status === 403) return json(403, { error: 'Gmail permission is missing. Reconnect Gmail to grant archive access.', code: 'insufficient_scope' });
        return json(400, { error: error instanceof Error ? error.message : 'Unable to archive messages' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/email-sync/cards') {
      const parsed = emailCardsRequestSchema.safeParse(await body(req, 2_048).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Send a limit from 1 to 50 and a search of up to 200 characters' });
      try {
        const [result, sync] = await Promise.all([
          generateEmailCardsForUser({ pool, workspace: session.workspace, owner: session.username, ...(parsed.data.limit ? { limit: parsed.data.limit } : {}), ...(parsed.data.query ? { query: parsed.data.query } : {}) }),
          readEmailSync(pool, session.workspace, session.username)
        ]);
        return json(200, { ...result, canModify: sync.canModify });
      } catch (error) {
        if (error instanceof GmailHttpError && error.status === 403) return json(403, { error: 'Gmail permission is missing. Reconnect Gmail to grant it.', code: 'insufficient_scope' });
        return json(400, { error: error instanceof Error ? error.message : 'Unable to load mail cards' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/email-sync/message-action') {
      const parsed = emailMessageActionSchema.safeParse(await body(req, 1_024).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Send one message id and one action' });
      try {
        const accessToken = await gmailAccessTokenForUser(pool, session.workspace, session.username);
        await applyGmailMessageAction(accessToken, parsed.data.id, parsed.data.action);
        return json(200, { ok: true, id: parsed.data.id, action: parsed.data.action });
      } catch (error) {
        if (error instanceof GmailHttpError && error.status === 403) return json(403, { error: 'Gmail permission is missing. Reconnect Gmail to grant it.', code: 'insufficient_scope' });
        return json(400, { error: error instanceof Error ? error.message : 'Unable to change that message' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/drive-vault') {
      return json(200, { ...(await readDriveVault(pool, session.workspace, session.username)), oauthConfigured: isDriveOAuthConfigured() });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/drive-vault/oauth/start') {
      const configured = isDriveOAuthConfigured();
      const current = await readDriveVault(pool, session.workspace, session.username);
      if (!configured) return json(200, { configured: false, authUrl: null, rootFolder: current.rootFolder });
      const state = createOAuthState({ workspaceId: session.workspace, owner: session.username, exp: Date.now() + OAUTH_STATE_TTL_MS });
      const authUrl = buildDriveAuthUrl({ state, redirectUri: driveRedirectUri(oauthOrigin), ...(current.googleEmail ? { loginHint: current.googleEmail } : {}) });
      if (url.searchParams.get('redirect') === '1') {
        res.writeHead(302, { location: authUrl }).end();
        return;
      }
      return json(200, { configured: true, authUrl, rootFolder: current.rootFolder });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/drive-vault/backup-now') {
      try {
        return json(200, await runDriveBackupForUser(pool, { workspaceId: session.workspace, owner: session.username }));
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to back up to Drive' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/drive-vault/auto-index') {
      try {
        return json(200, await autoIndexDriveFilesForUser(pool, session.workspace, session.username, { pageSize: 100 }));
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to index Drive files' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/drive-vault/cleanup-suggestions') {
      try {
        const files = url.searchParams.get('live') === '1'
          ? await listLiveDriveFilesForUser(pool, session.workspace, session.username)
          : (await listIndexedDocuments(pool, session.workspace, session.username)).filter(doc => doc.driveFileId).map(doc => ({
            id: doc.driveFileId, archiveId: doc.archiveId, name: doc.name, mimeType: doc.mimeType, webViewLink: doc.webViewLink,
            ...(doc.size !== undefined ? { size: doc.size } : {}), ...(doc.modifiedTime ? { modifiedTime: doc.modifiedTime } : {}),
            ...(doc.md5Checksum ? { md5Checksum: doc.md5Checksum } : {}), ...(doc.documentDate ? { documentDate: doc.documentDate } : {}),
            ...(typeof (doc as Record<string, unknown>).expiryDate === 'string' ? { expiryDate: (doc as Record<string, unknown>).expiryDate as string } : {})
          }));
        return json(200, analyzeDriveCleanupSuggestions(files));
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to analyse Drive files' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/drive-vault/disconnect') {
      return json(200, { ...(await disconnectDriveOAuth(pool, session.workspace, session.username)), oauthConfigured: isDriveOAuthConfigured() });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/drive-vault') {
      const parsed = z.strictObject({
        enabled: z.boolean().optional(),
        rcloneRemote: z.string().trim().max(41).optional(),
        rootFolder: z.string().trim().max(200).optional()
      }).safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid Drive vault settings' });
      try {
        return json(200, await saveDriveVault(pool, session.workspace, session.username, parsed.data));
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to save Drive vault settings' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/personal/media/archive') {
      const parsed = z.strictObject({
        fileName: z.string().trim().min(1).max(200),
        mimeType: z.string().trim().max(120).optional(),
        base64: z.string().min(1).max(25_000_000),
        kind: z.enum(['scan', 'report']).optional(),
        trackerId: z.string().trim().min(1).max(120).optional(),
        entryId: z.string().trim().min(1).max(120).optional(),
        timeZone: z.string().trim().max(80).optional()
      }).safeParse(await body(req, 26_000_000).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid media archive request' });
      const buffer = Buffer.from(parsed.data.base64.replace(/^data:[^;]+;base64,/, ''), 'base64');
      if (buffer.length === 0) return json(400, { error: 'Uploaded file is empty' });
      try {
        const stored = await archiveToDrive({
          pool,
          workspace: session.workspace,
          owner: session.username,
          kind: parsed.data.kind ?? 'scan',
          fileName: parsed.data.fileName,
          buffer
        });
        await upsertDocumentArchives(pool, session.workspace, session.username, [{
          name: parsed.data.fileName, mimeType: parsed.data.mimeType, folderPath: stored.remotePath.split('/').slice(0, -1).join('/'),
          remotePath: stored.remotePath, provider: stored.provider, hasLocalCopy: stored.provider === 'local',
          webViewLink: stored.provider === 'gdrive' && /^https?:/.test(stored.fileUrl) ? stored.fileUrl : '',
              driveFileId: stored.driveFileId,
          category: parsed.data.kind ?? 'scan',
          documentDate: dateInZone(new Date().toISOString(), parsed.data.timeZone || 'UTC')
        }]).catch(() => []);
        let linked: { trackerId: string; entryId: string } | null = null;
        if (parsed.data.trackerId) {
          const trackers = await listTrackers(pool, session.workspace, session.username);
          const tr = trackers.find(t => t.id === parsed.data.trackerId);
          const linkField = tr?.fields.find(f => f.name === 'file_url' && f.type === 'text');
          if (tr && linkField) {
            if (parsed.data.entryId) {
              await correctEntry(pool, session.workspace, session.username, parsed.data.entryId, { file_url: stored.fileUrl });
              linked = { trackerId: tr.id, entryId: parsed.data.entryId };
            } else {
              const tz = parsed.data.timeZone || 'UTC';
              const saved = await saveEntry(
                pool, session.workspace, session.username, session.username, tr.id,
                { [tr.timeField]: dateInZone(new Date().toISOString(), tz), file_url: stored.fileUrl },
                new Date().toISOString(), tz, `media-${randomBytes(12).toString('hex')}`
              );
              linked = { trackerId: tr.id, entryId: saved.id };
            }
          }
        }
        return json(200, { ok: true, ...stored, linked });
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to archive file' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/personal/documents/vault') {
      const rules = await listPdfUnlockRules(pool, session.workspace, session.username);
      return json(200, { rules });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/personal/documents/vault') {
      const parsed = z.strictObject({
        label: z.string().trim().min(1).max(80),
        matchPattern: z.string().trim().max(80).optional(),
        secret: z.string().min(1).max(200)
      }).safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid PDF unlock rule request' });
      try {
        const rule = await savePdfUnlockRule(pool, session.workspace, session.username, {
          label: parsed.data.label,
          ...(parsed.data.matchPattern !== undefined ? { matchPattern: parsed.data.matchPattern } : {}),
          secret: parsed.data.secret
        });
        const rules = await listPdfUnlockRules(pool, session.workspace, session.username);
        return json(200, { rule, rules });
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to save PDF unlock key' });
      }
    }
    if (mode === 'personal' && req.method === 'DELETE' && url.pathname === '/api/v1/personal/documents/vault') {
      const parsed = z.strictObject({
        id: z.string().trim().min(1).max(120)
      }).safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid PDF unlock delete request' });
      try {
        const rules = await deletePdfUnlockRule(pool, session.workspace, session.username, parsed.data.id);
        return json(200, { ok: true, rules });
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to remove PDF unlock key' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/personal/routines') {
      return json(200, { routines: await listRoutines(pool, session.workspace, session.username) });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/personal/routines') {
      try {
        const routines = await saveRoutine(pool, session.workspace, session.username, await body(req, 64_000).catch(() => null));
        return json(200, { routines });
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to save the routine' });
      }
    }
    if (mode === 'personal' && req.method === 'DELETE' && url.pathname === '/api/v1/personal/routines') {
      const id = (url.searchParams.get('id') ?? '').trim();
      if (!id || id.length > 80) return json(400, { error: 'Send the routine id' });
      return json(200, { ok: true, routines: await deleteRoutine(pool, session.workspace, session.username, id) });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/personal/routines/next') {
      const id = (url.searchParams.get('id') ?? '').trim();
      const slot = (url.searchParams.get('slot') ?? '').trim();
      if (!id || id.length > 80 || slot.length > 120) return json(400, { error: 'Send the routine id, and optionally the slot title' });
      const result = await routineNext({ pool, workspace: session.workspace, owner: session.username, routineId: id, ...(slot ? { slotOverride: slot } : {}) });
      return json(result.found ? 200 : 404, result);
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/alexa/status') {
      return json(200, await readAlexaStatus(pool, session.workspace, session.username));
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/alexa/outbound') {
      const parsed = alexaOutboundPatchSchema.safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid Alexa outbound settings' });
      try {
        const outbound = await saveAlexaOutboundSettings(pool, session.workspace, session.username, parsed.data);
        return json(200, { outbound });
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to save Alexa settings' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/alexa/outbound/devices') {
      try {
        return json(200, await listAlexaOutboundDevices(pool, session.workspace, session.username));
      } catch (error) {
        return json(400, { error: error instanceof Error ? error.message : 'Unable to load Echo devices' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/alexa/outbound/speak') {
      const parsed = z.strictObject({
        text: z.string().trim().min(1).max(600),
        device: z.string().trim().max(120).optional(),
        announce: z.boolean().optional()
      }).safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Provide text (1-600 chars) to speak on Echo' });
      try {
        return json(200, await sendAlexaOutboundSpeech(pool, session.workspace, session.username, parsed.data));
      } catch (error) {
        return json(502, { error: error instanceof Error ? error.message : 'Unable to reach Echo speaker' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/alexa/briefing') {
      return json(200, await readEchoBriefingStatus(pool, session.workspace, session.username));
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/alexa/briefing') {
      const parsed = echoBriefingPatchSchema.safeParse(await body(req, 4_096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid Echo briefing settings' });
      return json(200, await saveEchoBriefingSettings(pool, session.workspace, session.username, parsed.data));
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/alexa/briefing/test') {
      const parsed = z.strictObject({
        kind: z.enum(['morning', 'evening']).default('morning'),
        timeZone: z.string().trim().min(1).max(64).default('Asia/Kolkata')
      }).safeParse(await body(req, 4_096).catch(() => ({})));
      const kind = parsed.success ? parsed.data.kind : 'morning';
      const timeZone = parsed.success ? parsed.data.timeZone : 'Asia/Kolkata';
      try {
        const text = await buildDeterministicEchoBriefing(pool, session.workspace, session.username, kind, timeZone);
        const spoken = await sendAlexaOutboundSpeech(pool, session.workspace, session.username, { text });
        return json(200, spoken);
      } catch (error) {
        return json(502, { error: error instanceof Error ? error.message : 'Unable to speak briefing on Echo' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/siri/token') {
      const token = randomBytes(32).toString('hex');
      const digest = tokenDigest(token);
      await pool.query(
        'INSERT INTO device_logins(token_hash, username, workspace) VALUES ($1,$2,$3)',
        [digest, session.username, session.workspace]
      );
      const reqHost = req.headers.host || process.env.LIFE_OS_PUBLIC_HOST?.trim() || 'localhost';
      const origin = `${proto}://${reqHost}`;
      const icloudUrl = process.env.VANTAGE_SIRI_ICLOUD_URL?.trim() || '';
      return json(200, {
        token,
        endpoint: `${origin}/api/v1/siri`,
        voiceEndpoint: `${origin}/api/v1/siri/voice`,
        shortcutUrl: icloudUrl.startsWith('https://www.icloud.com/shortcuts/')
          ? icloudUrl
          : `${origin}/Vantage.shortcut`,
        healthSyncEndpoint: `${origin}/api/v1/connectors/sync`,
        expiresDays: 30
      });
    }
    if (mode === 'personal' && (req.method === 'POST' || req.method === 'GET') && url.pathname === '/api/v1/siri/voice') {
      const siriStartedAt = Date.now();
      allowWorkspace(session.workspace);
      await handleSiriVoiceHttpRequest({
        req,
        res,
        url,
        readBody: body,
        checkRateLimit: () => takeLimit(key, 'chat'),
        hasPendingProposal: async () => (await loadPendingRows(pool, session.workspace).catch(() => [])).length > 0,
        runTurn: async (message: string, timeZone: string) => {
          let day: { localDate: string; timeZone: string };
          try {
            day = { localDate: dateInZone(new Date().toISOString(), timeZone), timeZone };
          } catch {
            day = { localDate: dateInZone(new Date().toISOString(), 'UTC'), timeZone: 'UTC' };
          }
          const activeThreads = await listConversationThreads(pool, session.workspace, session.username, false);
          const resolvedThread =
            activeThreads[0]?.id ?? (await createConversationThread(pool, session.workspace, session.username)).id;
          const registered = await privateLegoAllowed(pool, session.workspace, session.username);
          const control = await readAdaptiveControl(pool);
          const generate = adaptiveChat?.generate
            ? async (messages: readonly Message[], seed: number, onPartial?: (text: string) => void) => {
                const generation = await adaptiveChat.generate!(messages, seed, onPartial);
                return { text: generation.text, model: generation.model };
              }
            : undefined;
          const siriContext = issued.issue(session.workspace, session.username);
          const turn = await conversationTurn({
            pool,
            workspace: session.workspace,
            owner: session.username,
            sessionKey: key,
            message,
            day,
            router,
            context: siriContext,
            composer: adaptiveComposer,
            generate,
            registered,
            allowUi: control.enabled,
            interrupted: false,
            voice: true,
            threadId: resolvedThread
          });
          return {
            spoken: turn.spoken,
            reply: turn.reply,
            saved: Boolean((turn as { undo?: unknown }).undo)
          };
        }
      });
      console.log('[siri]', JSON.stringify({ path: url.pathname, method: req.method, user: session.username, ms: Date.now() - siriStartedAt }));
      return;
    }
    if (mode === 'personal' && (req.method === 'POST' || req.method === 'GET') && (url.pathname === '/api/v1/siri' || url.pathname === '/api/v1/siri/run')) {
      const siriStartedAt = Date.now();
      const isPlainRun = url.pathname === '/api/v1/siri/run';
      const replyPlain = (status: number, text: string) =>
        res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }).end(text);
      const limit = takeLimit(key, 'chat');
      if (!limit.allowed) {
        return isPlainRun ? replyPlain(429, limit.refusal) : json(429, { error: limit.refusal, spoken: limit.refusal });
      }
      let utterance = '';
      let timeZone = 'Asia/Kolkata';
      if (req.method === 'GET') {
        utterance = (url.searchParams.get('q') ?? url.searchParams.get('text') ?? '').trim().slice(0, 2000);
        timeZone = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      } else {
        const rawBody = await body(req, 8_192).catch(() => null);
        const parsed = z.strictObject({
          text: z.string().trim().min(1).max(2000).optional(),
          message: z.string().trim().min(1).max(2000).optional(),
          timeZone: z.string().trim().min(1).max(64).default('Asia/Kolkata')
        }).safeParse(rawBody);
        utterance = (parsed.success ? (parsed.data.text ?? parsed.data.message ?? '') : '').trim();
        timeZone = parsed.success ? parsed.data.timeZone : 'Asia/Kolkata';
      }
      if (!utterance) {
        return isPlainRun
          ? replyPlain(400, 'I did not catch that. Please try again.')
          : json(400, { error: 'Provide text to send to Vantage.', spoken: 'I did not catch that. Please try again.' });
      }
      let day: { localDate: string; timeZone: string };
      try {
        day = { localDate: dateInZone(new Date().toISOString(), timeZone), timeZone };
      } catch {
        day = { localDate: dateInZone(new Date().toISOString(), 'UTC'), timeZone: 'UTC' };
      }
      const activeThreads = await listConversationThreads(pool, session.workspace, session.username, false);
      const resolvedThread = activeThreads[0]?.id ?? (await createConversationThread(pool, session.workspace, session.username)).id;
      const registered = await privateLegoAllowed(pool, session.workspace, session.username);
      const control = await readAdaptiveControl(pool);
      const generate = adaptiveChat?.generate
        ? async (messages: readonly Message[], seed: number, onPartial?: (text: string) => void) => {
            const generation = await adaptiveChat.generate!(messages, seed, onPartial);
            return { text: generation.text, model: generation.model };
          }
        : undefined;
      allowWorkspace(session.workspace);
      const siriContext = issued.issue(session.workspace, session.username);
      const turn = await conversationTurn({
        pool,
        workspace: session.workspace,
        owner: session.username,
        sessionKey: key,
        message: utterance,
        day,
        router,
        context: siriContext,
        composer: adaptiveComposer,
        generate,
        registered,
        allowUi: control.enabled,
        interrupted: false,
        voice: true,
        threadId: resolvedThread
      });
      const spoken = cleanSpeechText((turn.spoken && turn.spoken.trim()) || turn.reply || 'Done.');
      console.log('[siri]', JSON.stringify({ path: url.pathname, method: req.method, user: session.username, ms: Date.now() - siriStartedAt }));
      if (isPlainRun) return replyPlain(200, spoken);
      const hasPending = (await loadPendingRows(pool, session.workspace).catch(() => [])).length > 0;
      return json(200, {
        spoken,
        reply: turn.reply || spoken,
        saved: Boolean((turn as { undo?: unknown }).undo),
        hasPending,
        username: session.username,
        workspace: session.workspace
      });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/devices/pair-code') {
      return json(200, createDevicePairCode(session.workspace, session.username));
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/devices/launch-ticket') {
      const parsed = z.strictObject({ revision: z.number().int().nonnegative().optional() }).safeParse(
        await body(req, 1024).catch(() => ({}))
      );
      const rev = parsed.success ? parsed.data.revision : undefined;
      return json(200, createDeviceLaunchTicket(session.workspace, session.username, rev));
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/devices/snapshot') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const requestedDate = (url.searchParams.get('date') ?? '').trim();
      let localDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) ? requestedDate : '';
      if (!localDate) {
        try {
          localDate = dateInZone(new Date().toISOString(), tz);
        } catch {
          localDate = dateInZone(new Date().toISOString(), 'UTC');
        }
      }
      return json(200, await readGenericWorkspaceSnapshot(pool, session.workspace, session.username, localDate));
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/devices/table-page') {
      const tableName = (url.searchParams.get('name') ?? '').trim();
      if (!tableName) return json(400, { error: 'Missing table name' });
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const requestedDate = (url.searchParams.get('date') ?? '').trim();
      let localDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) ? requestedDate : '';
      if (!localDate) {
        try {
          localDate = dateInZone(new Date().toISOString(), tz);
        } catch {
          localDate = dateInZone(new Date().toISOString(), 'UTC');
        }
      }
      const autoPage = await readGenericTableAutoPage(pool, session.workspace, session.username, tableName, localDate);
      if (!autoPage) return json(404, { error: 'Table not found' });
      return json(200, { ...autoPage, localDate });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/devices/notifications') {
      const items = await pullPendingOutbox(pool, session.workspace, session.username, 'messaging', 20);
      return json(200, { items });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/devices/notifications/ack') {
      const parsed = z.strictObject({ ids: z.array(z.string().trim().min(1).max(64)).max(50) }).safeParse(
        await body(req, 8_192).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Invalid ack payload' });
      const acked = await ackOutboxItems(pool, session.workspace, session.username, parsed.data.ids);
      return json(200, { ok: true, acked });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/devices/notifications/action') {
      const parsed = z.strictObject({
        id: z.string().trim().min(1).max(64),
        action: z.enum(['done', 'dismiss', 'snooze']),
        minutes: z.number().int().min(5).max(240).optional()
      }).safeParse(await body(req, 4_096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid notification action payload' });
      const res = await actOnOutboxItem(
        pool,
        session.workspace,
        session.username,
        parsed.data.id,
        parsed.data.action,
        parsed.data.minutes ?? 30
      );
      return json(200, res);
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/location/status') {
      const status = await listLocationRelationships(pool, session.workspace, session.username);
      return json(200, status);
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/location/route') {
      const zone = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const date = (url.searchParams.get('date') ?? '').trim();
      const timeline = await getDailyRouteTimeline(pool, session.workspace, session.username, date, zone);
      return json(200, timeline);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/location/update') {
      const parsed = z.strictObject({
        latitude: z.number().finite().min(-90).max(90),
        longitude: z.number().finite().min(-180).max(180),
        accuracyMeters: z.number().finite().min(0).max(100_000).nullable().optional(),
        source: z.string().trim().min(1).max(32).optional(),
        timeZone: z.string().trim().min(1).max(64).optional(),
        syncReminderTimeZone: z.boolean().optional()
      }).safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid location payload' });
      try {
        const updated = await recordUserLocation(pool, session.workspace, session.username, parsed.data);
        return json(200, { ok: true, ...updated });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to record location' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/location/preferences') {
      const parsed = z.strictObject({ autoShareMiniapp: z.boolean() }).safeParse(
        await body(req, 2_048).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Invalid location preference payload' });
      await saveLocationAutoSharePreference(pool, session.workspace, session.username, parsed.data.autoShareMiniapp);
      return json(200, { ok: true, autoShareMiniapp: parsed.data.autoShareMiniapp });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/location/relationships') {
      const parsed = z.strictObject({
        contactIdentifier: z.string().trim().min(1).max(160),
        relationLabel: z.string().trim().min(1).max(60),
        ownerDisplayName: z.string().trim().max(80).optional(),
        ownerAlias: z.string().trim().max(60).optional(),
        canViewLocation: z.boolean().optional()
      }).safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid relationship payload' });
      const res = await upsertLocationRelationship(pool, session.workspace, session.username, parsed.data);
      if ('problem' in res) return json(400, { error: res.problem });
      return json(200, { ok: true, relationship: res.relationship });
    }
    if (mode === 'personal' && req.method === 'DELETE' && url.pathname === '/api/v1/location/relationships') {
      const parsed = z.strictObject({ id: z.string().trim().min(1).max(160) }).safeParse(
        await body(req, 4_096).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Missing relationship id' });
      const deleted = await deleteLocationRelationship(pool, session.workspace, session.username, parsed.data.id);
      if (!deleted) return json(404, { error: 'Relationship not found' });
      return json(200, { ok: true });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/location/query') {
      const person = (url.searchParams.get('person') ?? '').trim() || undefined;
      const res = await querySharedLocation(pool, session.workspace, session.username, person);
      return json(200, res);
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/forecasts') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const requestedDate = (url.searchParams.get('date') ?? '').trim();
      const anchorDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate)
        ? requestedDate
        : dateInZone(new Date().toISOString(), tz);
      return json(200, await computeWorkspaceGoalForecasts(pool, session.workspace, session.username, anchorDate));
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/insights/correlations') {
      const limit = Math.max(1, Math.min(20, Number(url.searchParams.get('limit') ?? 8) || 8));
      const correlations = await discoverWorkspaceCorrelations(pool, session.workspace, session.username, limit);
      return json(200, { correlations });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/insights/upcoming-dates') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const anchorDate = dateInZone(new Date().toISOString(), tz);
      const horizon = Math.max(1, Math.min(365, Number(url.searchParams.get('days') ?? 45) || 45));
      const items = await scanUpcomingDateColumns(pool, session.workspace, session.username, anchorDate, horizon);
      return json(200, { anchorDate, items });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/digests/eod') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const anchorDate = dateInZone(new Date().toISOString(), tz);
      const res = await buildAndSendEodSummary(pool, session.workspace, session.username, anchorDate, { force: true });
      return json(200, { ok: true, ...res });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/digests/weekly') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const anchorDate = dateInZone(new Date().toISOString(), tz);
      const res = await buildAndSendWeeklyDigest(pool, session.workspace, session.username, anchorDate, { force: true });
      return json(200, { ok: true, ...res });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/quick-presets') {
      const tableName = (url.searchParams.get('table') ?? '').trim() || undefined;
      const presets = await listQuickPresets(pool, session.workspace, session.username, { tableName, limit: 18 });
      return json(200, { presets });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/quick-presets') {
      const parsed = z.strictObject({
        tableName: z.string().trim().min(1).max(80),
        label: z.string().trim().max(80).optional(),
        rowsPayload: z.array(z.record(z.string(), z.unknown())).min(1).max(15)
      }).safeParse(await body(req, 32_768).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid quick preset payload' });
      try {
        const preset = await saveQuickPreset(pool, session.workspace, session.username, parsed.data);
        return json(200, { ok: true, preset });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to save preset' });
      }
    }
    if (mode === 'personal' && req.method === 'DELETE' && url.pathname === '/api/v1/quick-presets') {
      const parsed = z.strictObject({ id: z.string().trim().min(1).max(80) }).safeParse(
        await body(req, 2_048).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Missing preset id' });
      const deleted = await deleteQuickPreset(pool, session.workspace, session.username, parsed.data.id);
      if (!deleted) return json(404, { error: 'Preset not found' });
      return json(200, { ok: true });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/quick-presets/execute') {
      const parsed = z.strictObject({
        id: z.string().trim().min(1).max(80),
        timeZone: z.string().trim().min(1).max(64).optional()
      }).safeParse(await body(req, 4_096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Missing preset id' });
      try {
        const result = await executeQuickPreset(pool, session.workspace, session.username, parsed.data.id, {
          timeZone: parsed.data.timeZone
        });
        return json(200, result);
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to execute preset' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/session-runner') {
      const table = (url.searchParams.get('table') ?? '').trim() || undefined;
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const localDate = dateInZone(new Date().toISOString(), tz);
      const state = await buildSessionRunnerState(pool, session.workspace, session.username, table, localDate);
      return json(200, state);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/session-runner/log') {
      const parsed = z.strictObject({
        tableName: z.string().trim().min(1).max(80),
        groupValue: z.string().trim().min(1).max(120),
        values: z.record(z.string(), z.unknown()),
        timeZone: z.string().trim().min(1).max(64).optional()
      }).safeParse(await body(req, 16_384).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid session runner row payload' });
      try {
        const logged = await logSessionRunnerRow(pool, session.workspace, session.username, parsed.data);
        return json(200, logged);
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to log session row' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/valuations') {
      const bindings = await listValuationBindings(pool, session.workspace, session.username);
      return json(200, { bindings });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/valuations') {
      const parsed = z.strictObject({
        id: z.string().trim().max(64).optional(),
        tableName: z.string().trim().min(1).max(80),
        label: z.string().trim().min(1).max(80),
        mode: z.enum(['amfi_nav', 'public_ticker', 'metal_gram_inr', 'compound_accrual']),
        instrumentCode: z.string().trim().max(32).optional(),
        quantity: z.number().finite().positive().max(1_000_000_000).optional(),
        principal: z.number().finite().nonnegative().nullable().optional(),
        annualRatePct: z.number().finite().min(0).max(100).nullable().optional(),
        compoundingPerYear: z.number().int().min(1).max(365).optional(),
        startDate: z.string().trim().max(20).nullable().optional(),
        targetValueField: z.string().trim().max(60).optional(),
        targetUnitPriceField: z.string().trim().max(60).nullable().optional(),
        keyMatchValue: z.string().trim().max(80).nullable().optional()
      }).safeParse(await body(req, 16_384).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid valuation binding payload' });
      try {
        const res = await upsertValuationBinding(pool, session.workspace, session.username, parsed.data);
        return json(200, { ok: true, ...res });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to resolve valuation' });
      }
    }
    if (mode === 'personal' && req.method === 'DELETE' && url.pathname === '/api/v1/valuations') {
      const parsed = z.strictObject({ id: z.string().trim().min(1).max(64) }).safeParse(
        await body(req, 2_048).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Missing valuation binding id' });
      const deleted = await deleteValuationBinding(pool, session.workspace, session.username, parsed.data.id);
      if (!deleted) return json(404, { error: 'Valuation binding not found' });
      return json(200, { ok: true });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/valuations/refresh') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const localDate = dateInZone(new Date().toISOString(), tz);
      const res = await refreshOwnerValuations(pool, session.workspace, session.username, localDate);
      return json(200, { ok: true, localDate, ...res });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/family-care') {
      const status = await listFamilyCareStatus(pool, session.workspace, session.username);
      return json(200, status);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/family-care') {
      const parsed = z.strictObject({
        viewerUsername: z.string().trim().min(1).max(160),
        relationLabel: z.string().trim().max(40).optional(),
        ownerDisplayName: z.string().trim().max(60).optional(),
        sharedTables: z.array(z.string().trim().min(1).max(80)).max(25),
        alertOnGoalBreach: z.boolean().optional(),
        inactivityHours: z.number().int().min(4).max(336).nullable().optional(),
        thresholds: z
          .array(
            z.strictObject({
              tableName: z.string().trim().min(1).max(80),
              field: z.string().trim().min(1).max(60),
              min: z.number().finite().nullable().optional(),
              max: z.number().finite().nullable().optional(),
              label: z.string().trim().max(60).optional()
            })
          )
          .max(30)
          .optional(),
        enabled: z.boolean().optional()
      }).safeParse(await body(req, 16_384).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid family care share payload' });
      try {
        const share = await upsertFamilyCareShare(pool, session.workspace, session.username, parsed.data);
        return json(200, { ok: true, share });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to save family care share' });
      }
    }
    if (mode === 'personal' && req.method === 'DELETE' && url.pathname === '/api/v1/family-care') {
      const parsed = z.strictObject({ id: z.string().trim().min(1).max(160) }).safeParse(
        await body(req, 2_048).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Missing family share id' });
      const removed = await revokeFamilyCareShare(pool, session.workspace, session.username, parsed.data.id);
      if (!removed) return json(404, { error: 'Family share not found' });
      return json(200, { ok: true });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/auth/qr/approve') {
      const parsed = z.strictObject({ challengeId: z.string().trim().min(8).max(80) }).safeParse(
        await body(req, 2048).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Invalid QR challenge id' });
      const resApprove = approveQrLoginChallenge(parsed.data.challengeId, {
        username: session.username,
        workspace: session.workspace
      });
      if (!resApprove.ok) return json(400, { error: resApprove.error || 'Unable to approve QR sign-in' });
      return json(200, {
        ok: true,
        nextPath: resApprove.challenge?.nextPath || '/personal-dashboard',
        userAgentHint: resApprove.challenge?.userAgentHint || 'Browser'
      });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/auth/qr/deny') {
      const parsed = z.strictObject({ challengeId: z.string().trim().min(8).max(80) }).safeParse(
        await body(req, 2048).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Invalid QR challenge id' });
      const ok = denyQrLoginChallenge(parsed.data.challengeId);
      return json(200, { ok });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/connectors/quick-structured') {
      const parsed = z.strictObject({
        tableName: z.string().trim().min(1).max(80),
        values: z.record(z.string(), z.unknown()).optional(),
        rows: z.array(z.record(z.string(), z.unknown())).max(30).optional(),
        timeZone: z.string().trim().max(64).optional()
      }).safeParse(await body(req, 65_536).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid structured row payload' });
      const tz = parsed.data.timeZone || 'Asia/Kolkata';
      const localDate = dateInZone(new Date().toISOString(), tz);
      const trackers = await listTrackers(pool, session.workspace, session.username);
      const tr = trackers.find(t => t.name.toLowerCase() === parsed.data.tableName.toLowerCase());
      if (!tr) return json(404, { error: `Table "${parsed.data.tableName}" not found` });
      const batch = parsed.data.rows?.length ? parsed.data.rows : parsed.data.values ? [parsed.data.values] : [];
      if (!batch.length) return json(400, { error: 'Provide values or rows to save' });
      const savedIds: string[] = [];
      for (const item of batch) {
        const merged: Record<string, unknown> = { [tr.timeField]: localDate, ...item };
        const saved = await saveEntry(
          pool,
          session.workspace,
          session.username,
          session.username,
          tr.id,
          merged,
          new Date().toISOString(),
          tz,
          `quick-structured:${randomBytes(12).toString('hex')}`
        );
        savedIds.push(saved.id);
      }
      return json(200, { ok: true, tableName: tr.name, insertedCount: savedIds.length, entryIds: savedIds });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/followups') {
      const items = await listOpenTurnFollowups(pool, session.workspace, session.username);
      return json(200, { items });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/followups/resolve') {
      const parsed = z.strictObject({
        id: z.string().trim().min(1).max(80),
        action: z.enum(['resolved', 'dismissed']).default('resolved')
      }).safeParse(await body(req, 2048).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid follow-up resolution payload' });
      const item = await resolveTurnFollowupById(pool, session.workspace, session.username, parsed.data.id, parsed.data.action);
      return json(200, { ok: Boolean(item), item });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/solver') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const tableName = (url.searchParams.get('table') ?? '').trim() || undefined;
      const localDate = (url.searchParams.get('date') ?? '').trim() || dateInZone(new Date().toISOString(), tz);
      const report = await solveRemainingDailyTargets(pool, session.workspace, session.username, {
        localDate,
        tableName
      });
      return json(200, report);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/solver/execute') {
      const parsed = z.strictObject({
        optionId: z.string().trim().min(1).max(80),
        tableName: z.string().trim().max(80).optional(),
        timeZone: z.string().trim().max(64).optional()
      }).safeParse(await body(req, 4096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid solver option payload' });
      try {
        const out = await executeSolvedOption(pool, session.workspace, session.username, parsed.data);
        return json(200, out);
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to log solved option' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/sprints') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const localDate = dateInZone(new Date().toISOString(), tz);
      const overview = await getMicroSprintOverview(pool, session.workspace, session.username, localDate);
      return json(200, overview);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/sprints/start') {
      const parsed = z.strictObject({
        sprintTitle: z.string().trim().min(1).max(200),
        goalTitle: z.string().trim().max(120).optional(),
        sourceTable: z.string().trim().max(80).optional(),
        sourceEntryId: z.string().trim().max(80).nullable().optional(),
        plannedMinutes: z.number().int().min(5).max(120).optional()
      }).safeParse(await body(req, 4096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid micro-sprint payload' });
      const sprint = await startMicroSprint(pool, session.workspace, session.username, parsed.data);
      return json(200, { ok: true, sprint });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/sprints/complete') {
      const parsed = z.strictObject({
        sprintId: z.string().trim().max(80).optional(),
        sourceEntryId: z.string().trim().max(80).optional(),
        sourceTable: z.string().trim().max(80).optional(),
        sprintTitle: z.string().trim().max(200).optional(),
        completedMinutes: z.number().int().min(1).max(180).optional(),
        markSourceDone: z.boolean().optional()
      }).safeParse(await body(req, 4096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid sprint completion payload' });
      const done = await completeMicroSprint(pool, session.workspace, session.username, parsed.data);
      return json(200, { ok: true, ...done });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/sprints/split') {
      const parsed = z.strictObject({
        tableName: z.string().trim().min(1).max(80),
        originalTitle: z.string().trim().min(1).max(200),
        parentGoal: z.string().trim().max(120).optional(),
        timeZone: z.string().trim().max(64).optional()
      }).safeParse(await body(req, 4096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid starter split payload' });
      const sprint = await splitIntoStarterSprint(pool, session.workspace, session.username, parsed.data);
      return json(200, { ok: true, sprint });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/sinking-fund') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const localDate = dateInZone(new Date().toISOString(), tz);
      const report = await computeSinkingFundAndNetWorth(pool, session.workspace, session.username, localDate);
      return json(200, report);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/connectors/quick-capture') {
      const parsed = z.strictObject({
        text: z.string().trim().min(2).max(1000),
        tableName: z.string().trim().max(80).optional(),
        category: z.string().trim().max(80).optional(),
        timeZone: z.string().trim().max(64).optional()
      }).safeParse(await body(req, 8192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid quick-capture payload' });
      try {
        const resCap = await recordQuickTransactionCapture(pool, session.workspace, session.username, parsed.data);
        return json(200, resCap);
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to capture transaction' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/journeys') {
      const data = await listJourneysAndWatchdogs(pool, session.workspace, session.username);
      return json(200, data);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/journeys') {
      const parsed = z.strictObject({
        id: z.string().trim().max(80).optional(),
        title: z.string().trim().min(1).max(160),
        assetName: z.string().trim().max(100).optional(),
        startOdometerKm: z.number().finite().nonnegative().nullable().optional(),
        endOdometerKm: z.number().finite().nonnegative().nullable().optional(),
        googlePhotosAlbumUrl: z.string().trim().max(600).nullable().optional(),
        status: z.enum(['active', 'completed']).optional(),
        notes: z.string().trim().max(1000).optional()
      }).safeParse(await body(req, 16_384).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid journey payload' });
      try {
        const journey = await startOrUpdateJourney(pool, session.workspace, session.username, parsed.data);
        return json(200, { ok: true, journey });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to save journey' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/journeys/stop') {
      const parsed = z.strictObject({
        journeyId: z.string().trim().min(1).max(80),
        title: z.string().trim().max(140).optional(),
        notes: z.string().trim().max(1000).optional(),
        shotTags: z.array(z.string().trim().max(40)).max(20).optional(),
        latitude: z.number().finite().min(-90).max(90).nullable().optional(),
        longitude: z.number().finite().min(-180).max(180).nullable().optional(),
        placeText: z.string().trim().max(200).optional(),
        odometerKm: z.number().finite().nonnegative().nullable().optional(),
        expenseAmount: z.number().finite().nonnegative().nullable().optional(),
        photoBase64: z.string().max(5_000_000).optional()
      }).safeParse(await body(req, 5_500_000).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid journey stop payload' });
      try {
        const photoBuffer = parsed.data.photoBase64
          ? Buffer.from(parsed.data.photoBase64.replace(/^data:[^;]+;base64,/i, ''), 'base64')
          : undefined;
        const stop = await addJourneyStop(pool, session.workspace, session.username, {
          ...parsed.data,
          ...(photoBuffer ? { photoBuffer } : {})
        });
        return json(200, { ok: true, stop });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to add journey stop' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/journeys/odometer') {
      const parsed = z.strictObject({
        id: z.string().trim().max(80).optional(),
        assetName: z.string().trim().min(1).max(100),
        serviceLabel: z.string().trim().max(100).optional(),
        intervalKm: z.number().finite().positive().optional(),
        lastServiceKm: z.number().finite().nonnegative().optional(),
        currentKm: z.number().finite().nonnegative(),
        warnWithinKm: z.number().finite().positive().optional()
      }).safeParse(await body(req, 4096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid odometer payload' });
      if (parsed.data.serviceLabel && parsed.data.intervalKm) {
        const watchdog = await upsertOdometerWatchdog(pool, session.workspace, session.username, {
          id: parsed.data.id,
          assetName: parsed.data.assetName,
          serviceLabel: parsed.data.serviceLabel,
          intervalKm: parsed.data.intervalKm,
          lastServiceKm: parsed.data.lastServiceKm ?? 0,
          currentKm: parsed.data.currentKm,
          warnWithinKm: parsed.data.warnWithinKm
        });
        return json(200, { ok: true, watchdog });
      }
      const alertsSent = await updateOdometerReading(
        pool,
        session.workspace,
        session.username,
        parsed.data.assetName,
        parsed.data.currentKm
      );
      return json(200, { ok: true, alertsSent });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/journeys/google-photos-picker') {
      const parsed = z.strictObject({ accessToken: z.string().trim().min(10).max(4096) }).safeParse(
        await body(req, 8192).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Provide a Google Photos Picker OAuth access token' });
      try {
        const pickerSession = await createGooglePhotosPickerSession(parsed.data.accessToken);
        return json(200, { ok: true, ...pickerSession });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to start Google Photos Picker session' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/wisdom') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const localDate = (url.searchParams.get('date') ?? '').trim() || dateInZone(new Date().toISOString(), tz);
      const genFn = adaptiveChat?.generate
        ? async (promptText: string) => {
            const out = await adaptiveChat.generate!([{ role: 'user', content: promptText }], 42);
            return out.text;
          }
        : undefined;
      const [today, history] = await Promise.all([
        generateOrReadDailyWisdom(pool, session.workspace, session.username, localDate, { generateFn: genFn }),
        listRecentWisdomReflections(pool, session.workspace, session.username, 10)
      ]);
      return json(200, { today, history });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/wisdom/refresh') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const localDate = dateInZone(new Date().toISOString(), tz);
      const genFn = adaptiveChat?.generate
        ? async (promptText: string) => {
            const out = await adaptiveChat.generate!([{ role: 'user', content: promptText }], Date.now() % 10000);
            return out.text;
          }
        : undefined;
      const today = await generateOrReadDailyWisdom(pool, session.workspace, session.username, localDate, {
        forceRefresh: true,
        generateFn: genFn
      });
      return json(200, { ok: true, today });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/wisdom/feedback') {
      const parsed = z.strictObject({
        id: z.string().trim().min(1).max(80),
        feedback: z.string().trim().max(40).optional(),
        userReflection: z.string().trim().max(1000).optional()
      }).safeParse(await body(req, 4096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid wisdom feedback payload' });
      const updated = await recordWisdomFeedback(pool, session.workspace, session.username, parsed.data);
      if (!updated) return json(404, { error: 'Wisdom entry not found' });
      return json(200, { ok: true, reflection: updated });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/wisdom/send') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const localDate = dateInZone(new Date().toISOString(), tz);
      const genFn = adaptiveChat?.generate
        ? async (promptText: string) => {
            const out = await adaptiveChat.generate!([{ role: 'user', content: promptText }], 42);
            return out.text;
          }
        : undefined;
      const reflection = await sendDailyWisdomNotification(pool, session.workspace, session.username, localDate, {
        generateFn: genFn
      });
      return json(200, { ok: true, reflection });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/pulse') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const tableName = (url.searchParams.get('table') ?? '').trim() || undefined;
      const daysRaw = Number.parseInt(url.searchParams.get('days') ?? '30', 10);
      const picture = await buildStateCorrelationPicture(pool, session.workspace, session.username, {
        tableName,
        windowDays: Number.isFinite(daysRaw) ? daysRaw : 30,
        timeZone: tz
      });
      return json(200, picture);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/pulse/schedule') {
      const parsed = z.strictObject({
        tableName: z.string().trim().max(80).optional(),
        timesPerDay: z.number().int().min(3).max(6).optional(),
        timesOfDay: z.array(z.string().trim().regex(/^\d{1,2}:\d{2}$/)).min(2).max(8).optional(),
        enabled: z.boolean().optional(),
        timeZone: z.string().trim().max(64).optional()
      }).safeParse(await body(req, 4096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid pulse schedule payload' });
      try {
        const schedule = await configureDailyPulseSchedule(pool, session.workspace, session.username, parsed.data);
        return json(200, { ok: true, schedule });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to configure pulse check-in schedule' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/pulse/log') {
      const parsed = z.strictObject({
        tableName: z.string().trim().max(80).optional(),
        stateLabel: z.string().trim().min(1).max(120),
        intensity: z.number().finite().min(1).max(10).nullable().optional(),
        contextText: z.string().trim().max(240).optional(),
        notesText: z.string().trim().max(400).optional(),
        timeZone: z.string().trim().max(64).optional()
      }).safeParse(await body(req, 8192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid pulse entry payload' });
      try {
        const logged = await recordPulseEntry(pool, session.workspace, session.username, parsed.data);
        return json(200, { ok: true, ...logged });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to record pulse entry' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/pulse/context') {
      const parsed = z.strictObject({
        entryId: z.string().trim().min(1).max(80),
        tableName: z.string().trim().max(80).optional(),
        contextText: z.string().trim().min(1).max(240),
        notesText: z.string().trim().max(400).optional()
      }).safeParse(await body(req, 4096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid pulse context payload' });
      const ok = await appendPulseContext(pool, session.workspace, session.username, parsed.data);
      return json(200, { ok });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/devices/reminders') {
      const [preferences, reminders, trackers] = await Promise.all([
        readNotificationPreferences(pool, session.workspace, session.username),
        listReminders(pool, session.workspace, session.username),
        listTrackers(pool, session.workspace, session.username)
      ]);
      return json(200, { preferences, reminders, availableTables: trackers.map(t => t.name) });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/devices/reminders/toggle') {
      const parsed = z.strictObject({
        id: z.string().trim().min(1).max(64),
        enabled: z.boolean().optional(),
        test: z.boolean().optional()
      }).safeParse(await body(req, 4_096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid reminder toggle payload' });
      if (parsed.data.test) {
        const fired = await fireReminderNow(pool, session.workspace, session.username, parsed.data.id);
        if (!fired) return json(404, { error: 'Reminder not found' });
        return json(200, { ok: true, fired });
      }
      if (parsed.data.enabled !== undefined) {
        const updated = await updateReminder(pool, session.workspace, session.username, parsed.data.id, {
          enabled: parsed.data.enabled
        });
        if (!updated) return json(404, { error: 'Reminder not found' });
        return json(200, { ok: true, reminder: updated });
      }
      return json(400, { error: 'Pass enabled or test' });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/notifications/settings') {
      const [preferences, reminders, pendingWebOutbox, trackers] = await Promise.all([
        readNotificationPreferences(pool, session.workspace, session.username),
        listReminders(pool, session.workspace, session.username),
        pullPendingOutbox(pool, session.workspace, session.username, 'web', 10),
        listTrackers(pool, session.workspace, session.username)
      ]);
      return json(200, { preferences, reminders, pendingWebOutbox, availableTables: trackers.map(t => t.name) });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/notifications/preferences') {
      const parsed = notificationPreferencesPatchSchema.safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid notification preferences payload' });
      const saved = await saveNotificationPreferences(pool, session.workspace, session.username, {
        ...(parsed.data.preferredChannels ? { preferredChannels: normalizeChannelList(parsed.data.preferredChannels) } : {}),
        ...(parsed.data.checkinEnabled !== undefined ? { checkinEnabled: parsed.data.checkinEnabled } : {}),
        ...(parsed.data.morningTime !== undefined ? { morningTime: parsed.data.morningTime } : {}),
        ...(parsed.data.eveningTime !== undefined ? { eveningTime: parsed.data.eveningTime } : {}),
        ...(parsed.data.timeZone !== undefined ? { timeZone: parsed.data.timeZone } : {}),
        ...(parsed.data.notifyEvents !== undefined ? { notifyEvents: parsed.data.notifyEvents } : {}),
        ...(parsed.data.syncTables !== undefined ? { syncTables: parsed.data.syncTables } : {})
      });
      return json(200, { ok: true, preferences: saved });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/notifications/sync-preview') {
      const parsed = z.strictObject({ table: z.string().trim().max(80).optional() }).safeParse(
        await body(req, 4_096).catch(() => ({}))
      );
      const tableName = parsed.success ? parsed.data.table : undefined;
      const sent = await notifySyncedTableEntry(pool, session.workspace, session.username, {
        tableName,
        sourceKind: 'system_sync',
        sourceLabel: 'Auto-Synced',
        forcePreview: true
      });
      if (!sent.sent) return json(404, { error: 'No recorded rows found to preview for that table.' });
      return json(200, { ok: true, ...sent });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/notifications/reminders') {
      const parsed = z.strictObject({
        id: z.string().trim().min(1).max(64).optional(),
        title: z.string().trim().min(1).max(200),
        timeOfDay: z.string().trim().min(1).max(24),
        timesOfDay: z.union([z.array(z.string().trim().min(1).max(24)).max(24), z.string().trim().max(240)]).optional(),
        repeatEveryMinutes: z.number().int().min(5).max(720).nullable().optional(),
        windowEndTime: z.string().trim().max(24).nullable().optional(),
        recurrenceKind: z.string().trim().max(24).optional(),
        intervalCount: z.number().int().min(1).max(365).optional(),
        anchorDate: z.string().trim().max(16).nullable().optional(),
        daysOfWeek: z.unknown().optional(),
        monthDays: z.unknown().optional(),
        yearlyMonthDay: z.string().trim().max(24).nullable().optional(),
        leadDays: z.unknown().optional(),
        onceDate: z.string().trim().max(16).nullable().optional(),
        untilDate: z.string().trim().max(16).nullable().optional(),
        maxOccurrences: z.number().int().min(1).max(10_000).nullable().optional(),
        nagEveryMinutes: z.number().int().min(5).max(240).nullable().optional(),
        nagMaxRetries: z.number().int().min(0).max(12).optional(),
        timeZone: z.string().trim().max(64).optional(),
        channels: z.array(z.string().trim().min(1).max(24)).max(4).nullable().optional(),
        logPrompt: z.string().trim().max(240).nullable().optional(),
        enabled: z.boolean().optional()
      }).safeParse(await body(req, 16_384).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid reminder payload' });
      try {
        const d = parsed.data;
        const channels = d.channels ? normalizeChannelList(d.channels) : null;
        const days = d.daysOfWeek !== undefined ? normalizeDaysOfWeek(d.daysOfWeek) : undefined;
        const commonFields = {
          title: d.title,
          timeOfDay: d.timeOfDay,
          ...(d.timesOfDay !== undefined ? { timesOfDay: d.timesOfDay } : {}),
          ...(d.repeatEveryMinutes !== undefined ? { repeatEveryMinutes: d.repeatEveryMinutes } : {}),
          ...(d.windowEndTime !== undefined ? { windowEndTime: d.windowEndTime } : {}),
          ...(d.recurrenceKind !== undefined ? { recurrenceKind: d.recurrenceKind } : {}),
          ...(d.intervalCount !== undefined ? { intervalCount: d.intervalCount } : {}),
          ...(d.anchorDate !== undefined ? { anchorDate: d.anchorDate } : {}),
          ...(days ? { daysOfWeek: days } : {}),
          ...(d.monthDays !== undefined ? { monthDays: d.monthDays as number[] | string } : {}),
          ...(d.yearlyMonthDay !== undefined ? { yearlyMonthDay: d.yearlyMonthDay } : {}),
          ...(d.leadDays !== undefined ? { leadDays: d.leadDays as number[] | string } : {}),
          ...(d.onceDate !== undefined ? { onceDate: d.onceDate } : {}),
          ...(d.untilDate !== undefined ? { untilDate: d.untilDate } : {}),
          ...(d.maxOccurrences !== undefined ? { maxOccurrences: d.maxOccurrences } : {}),
          ...(d.nagEveryMinutes !== undefined ? { nagEveryMinutes: d.nagEveryMinutes } : {}),
          ...(d.nagMaxRetries !== undefined ? { nagMaxRetries: d.nagMaxRetries } : {}),
          ...(d.timeZone ? { timeZone: d.timeZone } : {}),
          ...(d.logPrompt !== undefined ? { logPrompt: d.logPrompt } : {}),
          ...(d.enabled !== undefined ? { enabled: d.enabled } : {})
        };
        const reminder = d.id
          ? await updateReminder(pool, session.workspace, session.username, d.id, {
              ...commonFields,
              ...(d.channels !== undefined ? { channels } : {})
            })
          : await createReminder(pool, session.workspace, session.username, {
              ...commonFields,
              channels
            });
        if (!reminder) return json(404, { error: 'Reminder not found' });
        return json(200, { ok: true, reminder });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to save reminder' });
      }
    }
    if (mode === 'personal' && req.method === 'DELETE' && url.pathname === '/api/v1/notifications/reminders') {
      const parsed = z.strictObject({ id: z.string().trim().min(1).max(64) }).safeParse(
        await body(req, 4_096).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Missing reminder id' });
      const deleted = await deleteReminder(pool, session.workspace, session.username, parsed.data.id);
      if (!deleted) return json(404, { error: 'Reminder not found' });
      return json(200, { ok: true });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/notifications/reminders/test') {
      const parsed = z.strictObject({ id: z.string().trim().min(1).max(64) }).safeParse(
        await body(req, 4_096).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Missing reminder id' });
      const fired = await fireReminderNow(pool, session.workspace, session.username, parsed.data.id);
      if (!fired) return json(404, { error: 'Reminder not found' });
      return json(200, { ok: true, ...fired });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/notifications/outbox/action') {
      const parsed = z.strictObject({
        id: z.string().trim().min(1).max(64),
        action: z.enum(['done', 'dismiss', 'snooze']),
        minutes: z.number().int().min(5).max(240).optional()
      }).safeParse(await body(req, 4_096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid outbox action' });
      const res = await actOnOutboxItem(
        pool,
        session.workspace,
        session.username,
        parsed.data.id,
        parsed.data.action,
        parsed.data.minutes ?? 30
      );
      return json(200, res);
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/location/status') {
      const status = await listLocationRelationships(pool, session.workspace, session.username);
      return json(200, status);
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/location/route') {
      const zone = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const date = (url.searchParams.get('date') ?? '').trim();
      const timeline = await getDailyRouteTimeline(pool, session.workspace, session.username, date, zone);
      return json(200, timeline);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/location/update') {
      const parsed = z.strictObject({
        latitude: z.number().finite().min(-90).max(90),
        longitude: z.number().finite().min(-180).max(180),
        accuracyMeters: z.number().finite().min(0).max(100_000).nullable().optional(),
        source: z.string().trim().min(1).max(32).optional(),
        timeZone: z.string().trim().min(1).max(64).optional(),
        syncReminderTimeZone: z.boolean().optional()
      }).safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid location payload' });
      try {
        const updated = await recordUserLocation(pool, session.workspace, session.username, parsed.data);
        return json(200, { ok: true, ...updated });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to record location' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/location/preferences') {
      const parsed = z.strictObject({ autoShareMiniapp: z.boolean() }).safeParse(
        await body(req, 2_048).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Invalid location preference payload' });
      await saveLocationAutoSharePreference(pool, session.workspace, session.username, parsed.data.autoShareMiniapp);
      return json(200, { ok: true, autoShareMiniapp: parsed.data.autoShareMiniapp });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/location/relationships') {
      const parsed = z.strictObject({
        contactIdentifier: z.string().trim().min(1).max(160),
        relationLabel: z.string().trim().min(1).max(60),
        ownerDisplayName: z.string().trim().max(80).optional(),
        ownerAlias: z.string().trim().max(60).optional(),
        canViewLocation: z.boolean().optional()
      }).safeParse(await body(req, 8_192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid relationship payload' });
      const res = await upsertLocationRelationship(pool, session.workspace, session.username, parsed.data);
      if ('problem' in res) return json(400, { error: res.problem });
      return json(200, { ok: true, relationship: res.relationship });
    }
    if (mode === 'personal' && req.method === 'DELETE' && url.pathname === '/api/v1/location/relationships') {
      const parsed = z.strictObject({ id: z.string().trim().min(1).max(160) }).safeParse(
        await body(req, 4_096).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Missing relationship id' });
      const deleted = await deleteLocationRelationship(pool, session.workspace, session.username, parsed.data.id);
      if (!deleted) return json(404, { error: 'Relationship not found' });
      return json(200, { ok: true });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/location/query') {
      const person = (url.searchParams.get('person') ?? '').trim() || undefined;
      const res = await querySharedLocation(pool, session.workspace, session.username, person);
      return json(200, res);
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/forecasts') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const requestedDate = (url.searchParams.get('date') ?? '').trim();
      const anchorDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate)
        ? requestedDate
        : dateInZone(new Date().toISOString(), tz);
      return json(200, await computeWorkspaceGoalForecasts(pool, session.workspace, session.username, anchorDate));
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/insights/correlations') {
      const limit = Math.max(1, Math.min(20, Number(url.searchParams.get('limit') ?? 8) || 8));
      const correlations = await discoverWorkspaceCorrelations(pool, session.workspace, session.username, limit);
      return json(200, { correlations });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/insights/upcoming-dates') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const anchorDate = dateInZone(new Date().toISOString(), tz);
      const horizon = Math.max(1, Math.min(365, Number(url.searchParams.get('days') ?? 45) || 45));
      const items = await scanUpcomingDateColumns(pool, session.workspace, session.username, anchorDate, horizon);
      return json(200, { anchorDate, items });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/digests/eod') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const anchorDate = dateInZone(new Date().toISOString(), tz);
      const res = await buildAndSendEodSummary(pool, session.workspace, session.username, anchorDate, { force: true });
      return json(200, { ok: true, ...res });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/digests/weekly') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const anchorDate = dateInZone(new Date().toISOString(), tz);
      const res = await buildAndSendWeeklyDigest(pool, session.workspace, session.username, anchorDate, { force: true });
      return json(200, { ok: true, ...res });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/quick-presets') {
      const tableName = (url.searchParams.get('table') ?? '').trim() || undefined;
      const presets = await listQuickPresets(pool, session.workspace, session.username, { tableName, limit: 18 });
      return json(200, { presets });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/quick-presets') {
      const parsed = z.strictObject({
        tableName: z.string().trim().min(1).max(80),
        label: z.string().trim().max(80).optional(),
        rowsPayload: z.array(z.record(z.string(), z.unknown())).min(1).max(15)
      }).safeParse(await body(req, 32_768).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid quick preset payload' });
      try {
        const preset = await saveQuickPreset(pool, session.workspace, session.username, parsed.data);
        return json(200, { ok: true, preset });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to save preset' });
      }
    }
    if (mode === 'personal' && req.method === 'DELETE' && url.pathname === '/api/v1/quick-presets') {
      const parsed = z.strictObject({ id: z.string().trim().min(1).max(80) }).safeParse(
        await body(req, 2_048).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Missing preset id' });
      const deleted = await deleteQuickPreset(pool, session.workspace, session.username, parsed.data.id);
      if (!deleted) return json(404, { error: 'Preset not found' });
      return json(200, { ok: true });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/quick-presets/execute') {
      const parsed = z.strictObject({
        id: z.string().trim().min(1).max(80),
        timeZone: z.string().trim().min(1).max(64).optional()
      }).safeParse(await body(req, 4_096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Missing preset id' });
      try {
        const result = await executeQuickPreset(pool, session.workspace, session.username, parsed.data.id, {
          timeZone: parsed.data.timeZone
        });
        return json(200, result);
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to execute preset' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/session-runner') {
      const table = (url.searchParams.get('table') ?? '').trim() || undefined;
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const localDate = dateInZone(new Date().toISOString(), tz);
      const state = await buildSessionRunnerState(pool, session.workspace, session.username, table, localDate);
      return json(200, state);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/session-runner/log') {
      const parsed = z.strictObject({
        tableName: z.string().trim().min(1).max(80),
        groupValue: z.string().trim().min(1).max(120),
        values: z.record(z.string(), z.unknown()),
        timeZone: z.string().trim().min(1).max(64).optional()
      }).safeParse(await body(req, 16_384).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid session runner row payload' });
      try {
        const logged = await logSessionRunnerRow(pool, session.workspace, session.username, parsed.data);
        return json(200, logged);
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to log session row' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/valuations') {
      const bindings = await listValuationBindings(pool, session.workspace, session.username);
      return json(200, { bindings });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/valuations') {
      const parsed = z.strictObject({
        id: z.string().trim().max(64).optional(),
        tableName: z.string().trim().min(1).max(80),
        label: z.string().trim().min(1).max(80),
        mode: z.enum(['amfi_nav', 'public_ticker', 'metal_gram_inr', 'compound_accrual']),
        instrumentCode: z.string().trim().max(32).optional(),
        quantity: z.number().finite().positive().max(1_000_000_000).optional(),
        principal: z.number().finite().nonnegative().nullable().optional(),
        annualRatePct: z.number().finite().min(0).max(100).nullable().optional(),
        compoundingPerYear: z.number().int().min(1).max(365).optional(),
        startDate: z.string().trim().max(20).nullable().optional(),
        targetValueField: z.string().trim().max(60).optional(),
        targetUnitPriceField: z.string().trim().max(60).nullable().optional(),
        keyMatchValue: z.string().trim().max(80).nullable().optional()
      }).safeParse(await body(req, 16_384).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid valuation binding payload' });
      try {
        const res = await upsertValuationBinding(pool, session.workspace, session.username, parsed.data);
        return json(200, { ok: true, ...res });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to resolve valuation' });
      }
    }
    if (mode === 'personal' && req.method === 'DELETE' && url.pathname === '/api/v1/valuations') {
      const parsed = z.strictObject({ id: z.string().trim().min(1).max(64) }).safeParse(
        await body(req, 2_048).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Missing valuation binding id' });
      const deleted = await deleteValuationBinding(pool, session.workspace, session.username, parsed.data.id);
      if (!deleted) return json(404, { error: 'Valuation binding not found' });
      return json(200, { ok: true });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/valuations/refresh') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const localDate = dateInZone(new Date().toISOString(), tz);
      const res = await refreshOwnerValuations(pool, session.workspace, session.username, localDate);
      return json(200, { ok: true, localDate, ...res });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/family-care') {
      const status = await listFamilyCareStatus(pool, session.workspace, session.username);
      return json(200, status);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/family-care') {
      const parsed = z.strictObject({
        viewerUsername: z.string().trim().min(1).max(160),
        relationLabel: z.string().trim().max(40).optional(),
        ownerDisplayName: z.string().trim().max(60).optional(),
        sharedTables: z.array(z.string().trim().min(1).max(80)).max(25),
        alertOnGoalBreach: z.boolean().optional(),
        inactivityHours: z.number().int().min(4).max(336).nullable().optional(),
        thresholds: z
          .array(
            z.strictObject({
              tableName: z.string().trim().min(1).max(80),
              field: z.string().trim().min(1).max(60),
              min: z.number().finite().nullable().optional(),
              max: z.number().finite().nullable().optional(),
              label: z.string().trim().max(60).optional()
            })
          )
          .max(30)
          .optional(),
        enabled: z.boolean().optional()
      }).safeParse(await body(req, 16_384).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid family care share payload' });
      try {
        const share = await upsertFamilyCareShare(pool, session.workspace, session.username, parsed.data);
        return json(200, { ok: true, share });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to save family care share' });
      }
    }
    if (mode === 'personal' && req.method === 'DELETE' && url.pathname === '/api/v1/family-care') {
      const parsed = z.strictObject({ id: z.string().trim().min(1).max(160) }).safeParse(
        await body(req, 2_048).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Missing family share id' });
      const removed = await revokeFamilyCareShare(pool, session.workspace, session.username, parsed.data.id);
      if (!removed) return json(404, { error: 'Family share not found' });
      return json(200, { ok: true });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/auth/qr/approve') {
      const parsed = z.strictObject({ challengeId: z.string().trim().min(8).max(80) }).safeParse(
        await body(req, 2048).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Invalid QR challenge id' });
      const resApprove = approveQrLoginChallenge(parsed.data.challengeId, {
        username: session.username,
        workspace: session.workspace
      });
      if (!resApprove.ok) return json(400, { error: resApprove.error || 'Unable to approve QR sign-in' });
      return json(200, {
        ok: true,
        nextPath: resApprove.challenge?.nextPath || '/personal-dashboard',
        userAgentHint: resApprove.challenge?.userAgentHint || 'Browser'
      });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/auth/qr/deny') {
      const parsed = z.strictObject({ challengeId: z.string().trim().min(8).max(80) }).safeParse(
        await body(req, 2048).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Invalid QR challenge id' });
      const ok = denyQrLoginChallenge(parsed.data.challengeId);
      return json(200, { ok });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/connectors/quick-structured') {
      const parsed = z.strictObject({
        tableName: z.string().trim().min(1).max(80),
        values: z.record(z.string(), z.unknown()).optional(),
        rows: z.array(z.record(z.string(), z.unknown())).max(30).optional(),
        timeZone: z.string().trim().max(64).optional()
      }).safeParse(await body(req, 65_536).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid structured row payload' });
      const tz = parsed.data.timeZone || 'Asia/Kolkata';
      const localDate = dateInZone(new Date().toISOString(), tz);
      const trackers = await listTrackers(pool, session.workspace, session.username);
      const tr = trackers.find(t => t.name.toLowerCase() === parsed.data.tableName.toLowerCase());
      if (!tr) return json(404, { error: `Table "${parsed.data.tableName}" not found` });
      const batch = parsed.data.rows?.length ? parsed.data.rows : parsed.data.values ? [parsed.data.values] : [];
      if (!batch.length) return json(400, { error: 'Provide values or rows to save' });
      const savedIds: string[] = [];
      for (const item of batch) {
        const merged: Record<string, unknown> = { [tr.timeField]: localDate, ...item };
        const saved = await saveEntry(
          pool,
          session.workspace,
          session.username,
          session.username,
          tr.id,
          merged,
          new Date().toISOString(),
          tz,
          `quick-structured:${randomBytes(12).toString('hex')}`
        );
        savedIds.push(saved.id);
      }
      return json(200, { ok: true, tableName: tr.name, insertedCount: savedIds.length, entryIds: savedIds });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/followups') {
      const items = await listOpenTurnFollowups(pool, session.workspace, session.username);
      return json(200, { items });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/followups/resolve') {
      const parsed = z.strictObject({
        id: z.string().trim().min(1).max(80),
        action: z.enum(['resolved', 'dismissed']).default('resolved')
      }).safeParse(await body(req, 2048).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid follow-up resolution payload' });
      const item = await resolveTurnFollowupById(pool, session.workspace, session.username, parsed.data.id, parsed.data.action);
      return json(200, { ok: Boolean(item), item });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/solver') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const tableName = (url.searchParams.get('table') ?? '').trim() || undefined;
      const localDate = (url.searchParams.get('date') ?? '').trim() || dateInZone(new Date().toISOString(), tz);
      const report = await solveRemainingDailyTargets(pool, session.workspace, session.username, {
        localDate,
        tableName
      });
      return json(200, report);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/solver/execute') {
      const parsed = z.strictObject({
        optionId: z.string().trim().min(1).max(80),
        tableName: z.string().trim().max(80).optional(),
        timeZone: z.string().trim().max(64).optional()
      }).safeParse(await body(req, 4096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid solver option payload' });
      try {
        const out = await executeSolvedOption(pool, session.workspace, session.username, parsed.data);
        return json(200, out);
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to log solved option' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/sprints') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const localDate = dateInZone(new Date().toISOString(), tz);
      const overview = await getMicroSprintOverview(pool, session.workspace, session.username, localDate);
      return json(200, overview);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/sprints/start') {
      const parsed = z.strictObject({
        sprintTitle: z.string().trim().min(1).max(200),
        goalTitle: z.string().trim().max(120).optional(),
        sourceTable: z.string().trim().max(80).optional(),
        sourceEntryId: z.string().trim().max(80).nullable().optional(),
        plannedMinutes: z.number().int().min(5).max(120).optional()
      }).safeParse(await body(req, 4096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid micro-sprint payload' });
      const sprint = await startMicroSprint(pool, session.workspace, session.username, parsed.data);
      return json(200, { ok: true, sprint });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/sprints/complete') {
      const parsed = z.strictObject({
        sprintId: z.string().trim().max(80).optional(),
        sourceEntryId: z.string().trim().max(80).optional(),
        sourceTable: z.string().trim().max(80).optional(),
        sprintTitle: z.string().trim().max(200).optional(),
        completedMinutes: z.number().int().min(1).max(180).optional(),
        markSourceDone: z.boolean().optional()
      }).safeParse(await body(req, 4096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid sprint completion payload' });
      const done = await completeMicroSprint(pool, session.workspace, session.username, parsed.data);
      return json(200, { ok: true, ...done });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/sprints/split') {
      const parsed = z.strictObject({
        tableName: z.string().trim().min(1).max(80),
        originalTitle: z.string().trim().min(1).max(200),
        parentGoal: z.string().trim().max(120).optional(),
        timeZone: z.string().trim().max(64).optional()
      }).safeParse(await body(req, 4096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid starter split payload' });
      const sprint = await splitIntoStarterSprint(pool, session.workspace, session.username, parsed.data);
      return json(200, { ok: true, sprint });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/sinking-fund') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const localDate = dateInZone(new Date().toISOString(), tz);
      const report = await computeSinkingFundAndNetWorth(pool, session.workspace, session.username, localDate);
      return json(200, report);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/connectors/quick-capture') {
      const parsed = z.strictObject({
        text: z.string().trim().min(2).max(1000),
        tableName: z.string().trim().max(80).optional(),
        category: z.string().trim().max(80).optional(),
        timeZone: z.string().trim().max(64).optional()
      }).safeParse(await body(req, 8192).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid quick-capture payload' });
      try {
        const resCap = await recordQuickTransactionCapture(pool, session.workspace, session.username, parsed.data);
        return json(200, resCap);
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to capture transaction' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/journeys') {
      const data = await listJourneysAndWatchdogs(pool, session.workspace, session.username);
      return json(200, data);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/journeys') {
      const parsed = z.strictObject({
        id: z.string().trim().max(80).optional(),
        title: z.string().trim().min(1).max(160),
        assetName: z.string().trim().max(100).optional(),
        startOdometerKm: z.number().finite().nonnegative().nullable().optional(),
        endOdometerKm: z.number().finite().nonnegative().nullable().optional(),
        googlePhotosAlbumUrl: z.string().trim().max(600).nullable().optional(),
        status: z.enum(['active', 'completed']).optional(),
        notes: z.string().trim().max(1000).optional()
      }).safeParse(await body(req, 16_384).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid journey payload' });
      try {
        const journey = await startOrUpdateJourney(pool, session.workspace, session.username, parsed.data);
        return json(200, { ok: true, journey });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to save journey' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/journeys/stop') {
      const parsed = z.strictObject({
        journeyId: z.string().trim().min(1).max(80),
        title: z.string().trim().max(140).optional(),
        notes: z.string().trim().max(1000).optional(),
        shotTags: z.array(z.string().trim().max(40)).max(20).optional(),
        latitude: z.number().finite().min(-90).max(90).nullable().optional(),
        longitude: z.number().finite().min(-180).max(180).nullable().optional(),
        placeText: z.string().trim().max(200).optional(),
        odometerKm: z.number().finite().nonnegative().nullable().optional(),
        expenseAmount: z.number().finite().nonnegative().nullable().optional(),
        photoBase64: z.string().max(5_000_000).optional()
      }).safeParse(await body(req, 5_500_000).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid journey stop payload' });
      try {
        const photoBuffer = parsed.data.photoBase64
          ? Buffer.from(parsed.data.photoBase64.replace(/^data:[^;]+;base64,/i, ''), 'base64')
          : undefined;
        const stop = await addJourneyStop(pool, session.workspace, session.username, {
          ...parsed.data,
          ...(photoBuffer ? { photoBuffer } : {})
        });
        return json(200, { ok: true, stop });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to add journey stop' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/journeys/odometer') {
      const parsed = z.strictObject({
        id: z.string().trim().max(80).optional(),
        assetName: z.string().trim().min(1).max(100),
        serviceLabel: z.string().trim().max(100).optional(),
        intervalKm: z.number().finite().positive().optional(),
        lastServiceKm: z.number().finite().nonnegative().optional(),
        currentKm: z.number().finite().nonnegative(),
        warnWithinKm: z.number().finite().positive().optional()
      }).safeParse(await body(req, 4096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid odometer payload' });
      if (parsed.data.serviceLabel && parsed.data.intervalKm) {
        const watchdog = await upsertOdometerWatchdog(pool, session.workspace, session.username, {
          id: parsed.data.id,
          assetName: parsed.data.assetName,
          serviceLabel: parsed.data.serviceLabel,
          intervalKm: parsed.data.intervalKm,
          lastServiceKm: parsed.data.lastServiceKm ?? 0,
          currentKm: parsed.data.currentKm,
          warnWithinKm: parsed.data.warnWithinKm
        });
        return json(200, { ok: true, watchdog });
      }
      const alertsSent = await updateOdometerReading(
        pool,
        session.workspace,
        session.username,
        parsed.data.assetName,
        parsed.data.currentKm
      );
      return json(200, { ok: true, alertsSent });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/journeys/google-photos-picker') {
      const parsed = z.strictObject({ accessToken: z.string().trim().min(10).max(4096) }).safeParse(
        await body(req, 8192).catch(() => null)
      );
      if (!parsed.success) return json(400, { error: 'Provide a Google Photos Picker OAuth access token' });
      try {
        const pickerSession = await createGooglePhotosPickerSession(parsed.data.accessToken);
        return json(200, { ok: true, ...pickerSession });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Unable to start Google Photos Picker session' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/wisdom') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const localDate = (url.searchParams.get('date') ?? '').trim() || dateInZone(new Date().toISOString(), tz);
      const genFn = adaptiveChat?.generate
        ? async (promptText: string) => {
            const out = await adaptiveChat.generate!([{ role: 'user', content: promptText }], 42);
            return out.text;
          }
        : undefined;
      const [today, history] = await Promise.all([
        generateOrReadDailyWisdom(pool, session.workspace, session.username, localDate, { generateFn: genFn }),
        listRecentWisdomReflections(pool, session.workspace, session.username, 10)
      ]);
      return json(200, { today, history });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/wisdom/refresh') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const localDate = dateInZone(new Date().toISOString(), tz);
      const genFn = adaptiveChat?.generate
        ? async (promptText: string) => {
            const out = await adaptiveChat.generate!([{ role: 'user', content: promptText }], Date.now() % 10000);
            return out.text;
          }
        : undefined;
      const today = await generateOrReadDailyWisdom(pool, session.workspace, session.username, localDate, {
        forceRefresh: true,
        generateFn: genFn
      });
      return json(200, { ok: true, today });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/wisdom/feedback') {
      const parsed = z.strictObject({
        id: z.string().trim().min(1).max(80),
        feedback: z.string().trim().max(40).optional(),
        userReflection: z.string().trim().max(1000).optional()
      }).safeParse(await body(req, 4096).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Invalid wisdom feedback payload' });
      const updated = await recordWisdomFeedback(pool, session.workspace, session.username, parsed.data);
      if (!updated) return json(404, { error: 'Wisdom entry not found' });
      return json(200, { ok: true, reflection: updated });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/wisdom/send') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const localDate = dateInZone(new Date().toISOString(), tz);
      const genFn = adaptiveChat?.generate
        ? async (promptText: string) => {
            const out = await adaptiveChat.generate!([{ role: 'user', content: promptText }], 42);
            return out.text;
          }
        : undefined;
      const reflection = await sendDailyWisdomNotification(pool, session.workspace, session.username, localDate, {
        generateFn: genFn
      });
      return json(200, { ok: true, reflection });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/v1/targets/status') {
      const tz = (url.searchParams.get('zone') ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      const scopeTable = (url.searchParams.get('table') ?? '').trim() || undefined;
      let localDate: string;
      try {
        localDate = dateInZone(new Date().toISOString(), tz);
      } catch {
        localDate = dateInZone(new Date().toISOString(), 'UTC');
      }
      return json(200, await collectWorkspaceTargetStatus(pool, session.workspace, session.username, localDate, scopeTable));
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/targets/evaluate') {
      if (!adaptiveChat?.generate) {
        return json(503, { error: 'Model reasoning is not configured on this server.' });
      }
      let payload: unknown;
      try { payload = await body(req, 16_384); }
      catch { return json(400, { error: 'Invalid request body' }); }
      const parsedInput = z.object({
        objective: z.string().max(400).optional(),
        scopeTable: z.string().max(80).optional(),
        zone: z.string().max(64).optional()
      }).safeParse(payload ?? {});
      if (!parsedInput.success) return json(400, { error: 'Invalid evaluation parameters' });
      const tz = (parsedInput.data.zone ?? 'Asia/Kolkata').trim() || 'Asia/Kolkata';
      let localDate: string;
      try {
        localDate = dateInZone(new Date().toISOString(), tz);
      } catch {
        localDate = dateInZone(new Date().toISOString(), 'UTC');
      }
      try {
        const proposal = await evaluateWorkspaceTargets({
          pool,
          workspace: session.workspace,
          owner: session.username,
          localDate,
          ...(parsedInput.data.objective ? { objective: parsedInput.data.objective } : {}),
          ...(parsedInput.data.scopeTable ? { scopeTable: parsedInput.data.scopeTable } : {}),
          generate: async (messages, seed) => {
            const out = await adaptiveChat.generate!(messages, seed);
            return { text: out.text, model: out.model };
          }
        });
        void recordTelemetry(session.workspace, session.username, 'target_alignment_evaluated', {
          changeCount: proposal.changes.length,
          model: proposal.model
        });
        return json(200, { proposal });
      } catch (err) {
        return json(500, { error: err instanceof Error ? err.message : 'Evaluation failed' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/targets/apply') {
      let payload: unknown;
      try { payload = await body(req, 16_384); }
      catch { return json(400, { error: 'Invalid request body' }); }
      const parsedInput = z.object({
        proposalId: z.string().min(8).max(80),
        selectedIds: z.array(z.string().max(40)).max(30).optional(),
        applyProfileChanges: z.boolean().optional()
      }).safeParse(payload ?? {});
      if (!parsedInput.success) return json(400, { error: 'Invalid apply parameters' });
      try {
        const result = await applyTargetAlignmentProposal({
          pool,
          workspace: session.workspace,
          owner: session.username,
          proposalId: parsedInput.data.proposalId,
          ...(parsedInput.data.selectedIds ? { selectedIds: parsedInput.data.selectedIds } : {}),
          ...(parsedInput.data.applyProfileChanges !== undefined ? { applyProfileChanges: parsedInput.data.applyProfileChanges } : {})
        });
        void recordTelemetry(session.workspace, session.username, 'target_alignment_applied', {
          appliedCount: result.appliedCount,
          profileUpdated: result.profileUpdated,
          loggedDecisionRow: result.loggedDecisionRow
        });
        return json(200, { ok: true, ...result });
      } catch (err) {
        return json(400, { error: err instanceof Error ? err.message : 'Could not apply proposal' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/alexa/pair-code') {
      return json(200, createAlexaPairCode(session.workspace, session.username));
    }
    if (mode === 'personal' && req.method === 'DELETE' && url.pathname === '/api/v1/alexa/link') {
      await unlinkAlexaDevices(pool, session.workspace, session.username);
      return json(200, { connected: false });
    }
    if (req.method === 'DELETE' && url.pathname === '/api/v1/account') {
      let payload: unknown;
      try { payload = await body(req, 1024); }
      catch { return json(400, { error: 'Confirm account deletion with {"confirm":"DELETE"}.' }); }
      const confirmed = z.strictObject({ confirm: z.literal('DELETE') }).safeParse(payload);
      if (!confirmed.success) return json(400, { error: 'Confirm account deletion with {"confirm":"DELETE"}.' });
      const exclusiveWorkspace = accounts.filter(item => item.workspace === session.workspace).length === 1;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const ownerParams = [session.workspace, session.username];
        await eraseAccountRowSet(client, 'DELETE FROM tracker_entries WHERE workspace=$1 AND owner=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM table_goals WHERE workspace=$1 AND owner=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM table_settings WHERE workspace=$1 AND owner=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM table_undo WHERE workspace=$1 AND owner=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM tracker_contracts WHERE workspace=$1 AND owner=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM conversation_pending WHERE workspace=$1 AND owner=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM conversation_signals WHERE workspace=$1 AND owner=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM conversation_turns WHERE workspace=$1 AND owner=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM conversation_exchanges WHERE workspace=$1 AND owner=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM conversation_threads WHERE workspace=$1 AND owner=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM conversation_notes WHERE workspace=$1 AND owner=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM conversation_blocks WHERE workspace=$1 AND owner=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM user_memory WHERE workspace=$1 AND owner=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM user_memory_settings WHERE workspace=$1 AND owner=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM personal_layouts WHERE workspace=$1 AND username=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM adaptive_pages WHERE workspace=$1 AND username=$2', ownerParams);
        await eraseAccountRowSet(
          client,
          'DELETE FROM chat_presets WHERE workspace=$1 AND username=$2',
          ownerParams,
          "UPDATE chat_presets SET preset='bright' WHERE workspace=$1 AND username=$2"
        );
        await eraseAccountRowSet(client, 'DELETE FROM appearance_preferences WHERE workspace=$1 AND username=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM health_views WHERE workspace=$1 AND username=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM health_feature_choices WHERE workspace=$1 AND username=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM food_templates WHERE workspace=$1 AND username=$2', ownerParams);
        await eraseAccountRowSet(client, 'DELETE FROM evolution_acks WHERE workspace=$1 AND username=$2', ownerParams);
        await eraseAccountRowSet(
          client,
          'DELETE FROM evolution_events WHERE request_id IN (SELECT id FROM evolution_requests WHERE workspace=$1 AND username=$2)',
          ownerParams
        );
        await eraseAccountRowSet(client, 'DELETE FROM evolution_requests WHERE workspace=$1 AND username=$2', ownerParams);
        if (exclusiveWorkspace) {
          const workspaceParams = [session.workspace];
          await eraseAccountRowSet(client, 'DELETE FROM weight_measurements WHERE workspace=$1', workspaceParams);
          await eraseAccountRowSet(client, 'DELETE FROM personal_profile WHERE workspace=$1', workspaceParams);
          await eraseAccountRowSet(
            client,
            'DELETE FROM personal_journals WHERE workspace=$1',
            workspaceParams,
            "UPDATE personal_journals SET value = CASE WHEN domain='finance' THEN '{\"transactions\":[],\"budgets\":[],\"holdings\":[]}'::jsonb ELSE '{\"records\":[]}'::jsonb END WHERE workspace=$1"
          );
          await eraseAccountRowSet(client, 'DELETE FROM food_revisions WHERE workspace=$1', workspaceParams);
          await eraseAccountRowSet(client, 'DELETE FROM food_receipts WHERE workspace=$1', workspaceParams);
          await eraseAccountRowSet(client, 'DELETE FROM food_entries WHERE workspace=$1', workspaceParams);
          await eraseAccountRowSet(client, 'DELETE FROM daily_context WHERE workspace=$1', workspaceParams);
          await eraseAccountRowSet(client, 'DELETE FROM health_goals WHERE workspace=$1', workspaceParams);
          await eraseAccountRowSet(client, 'DELETE FROM owner_foods WHERE workspace=$1', workspaceParams);
          await eraseAccountRowSet(client, 'DELETE FROM item_measures WHERE workspace=$1', workspaceParams);
          await eraseAccountRowSet(client, 'DELETE FROM item_values WHERE workspace=$1', workspaceParams);
        } else {
          await eraseAccountRowSet(client, 'DELETE FROM weight_measurements WHERE workspace=$1 AND owner=$2', ownerParams);
        }
        await eraseAccountRowSet(client, 'DELETE FROM device_logins WHERE workspace=$1 AND username=$2', ownerParams);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
      const purgedKeys = new Set<string>();
      if (key) purgedKeys.add(key);
      if (device?.digest) purgedKeys.add(device.digest);
      for (const [sessionId, record] of sessions) {
        if (record.workspace === session.workspace && record.username === session.username) {
          sessions.delete(sessionId);
          purgedKeys.add(sessionId);
        }
      }
      for (const sessionId of purgedKeys) {
        clearConversationMemory(sessionId);
        for (const [id, challenge] of adaptiveChallenges) if (challenge.sessionKey === sessionId) adaptiveChallenges.delete(id);
        for (const [id, challenge] of adaptiveBuildChallenges) if (challenge.sessionKey === sessionId) adaptiveBuildChallenges.delete(id);
      }
      if (cookieToken) {
        res.setHeader('set-cookie', 'health_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      }
      return json(200, { deleted: true });
    }
    if (req.method === 'GET' && (url.pathname === '/api/catalog' || url.pathname === '/api/v1/catalog')) {
      const { fieldTypes } = await import('./field-types.js');
      const { measureList } = await import('./measures.js');
      const { dataCatalog } = await import('./page-spec.js');
      const { blockConfigs } = await import('./blocks.js');
      return json(200, { fieldTypes, measures: measureList(), sources: Object.values(dataCatalog).map(item => ({ id: item.id, fields: item.fields })), blocks: blockConfigs.map(item => ({ id: item.id, draw: item.draw, slots: item.slots })) });
    }
    if (req.method === 'POST' && url.pathname === '/api/logout') {
      const toRevoke = new Set<string>([key]);
      if (cookieLive) toRevoke.add(cookieLive);
      if (cookieToken) toRevoke.add(tokenDigest(cookieToken));
      for (const digestId of toRevoke) {
        sessions.delete(digestId);
        await revokeDevice(digestId);
        clearConversationMemory(digestId);
        for (const [id, challenge] of adaptiveChallenges) if (challenge.sessionKey === digestId) adaptiveChallenges.delete(id);
      }
      const secureFlag = proto === 'https' ? '; Secure' : '';
      res.setHeader('set-cookie', `health_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureFlag}`);
      return json(200, {});
    }
    if (req.method === 'GET' && url.pathname === '/api/session') return json(200, { username: session.username, mode });
    if (mode === 'personal' && url.pathname === '/api/v1/preset' && (req.method === 'GET' || req.method === 'POST')) {
      if (req.method === 'GET') {
        const { rows } = await pool.query('SELECT preset FROM chat_presets WHERE workspace=$1 AND username=$2', [session.workspace, session.username]);
        return json(200, { preset: presetSchema.safeParse(rows[0]?.preset).data ?? 'bright' });
      }
      const input = z.strictObject({ preset: presetSchema }).parse(await body(req));
      await pool.query('INSERT INTO chat_presets(workspace, username, preset) VALUES ($1,$2,$3) ON CONFLICT (workspace, username) DO UPDATE SET preset=EXCLUDED.preset', [session.workspace, session.username, input.preset]);
      return json(200, { preset: input.preset });
    }
    if (mode === 'personal' && url.pathname.startsWith('/api/personal/journals/')) {
      const domain = personalDomain.parse(url.pathname.split('/').at(-1));
      if (req.method === 'GET') return json(200, await readPersonalJournal(pool, session.workspace, domain));
      if (req.method === 'POST') {
        const saved = await savePersonalJournal(pool, session.workspace, domain, await body(req, 5 * 1024 * 1024));
        if (saved && domain === 'finance') await financeRepository?.refresh();
        if (saved) await syncJournalIntoExistingTables(pool, session.workspace, session.username);
        return saved ? json(200, saved) : json(409, { error: 'Another tab saved changes. Reload the journal before trying again.' });
      }
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/personal/weight-history') {
      const day = contracts['food.list'].input.parse({ localDate: url.searchParams.get('date'), timeZone: url.searchParams.get('zone') });
      const start = shiftDate(day.localDate, -6);
      const entries = await listWeightWindow(pool, session.workspace, null, start, day.localDate, day.timeZone);
      return json(200, { entries });
    }
    if (mode === 'personal' && url.pathname === '/api/profile') {
      if (req.method === 'GET') {
        const { rows } = await pool.query('SELECT value FROM personal_profile WHERE workspace=$1', [session.workspace]);
        return json(200, rows[0] ? readStoredProfile(rows[0].value) : null);
      }
      if (req.method === 'POST') {
        const profile = await saveProfile(pool, session.workspace, await body(req));
        return json(200, profile);
      }
    }
    if (mode === 'personal' && url.pathname === '/api/setup/export' && req.method === 'GET') {
      return json(200, await exportSetup(pool, session.workspace, session.username));
    }
    if (mode === 'personal' && url.pathname === '/api/setup/import' && req.method === 'POST') {
      try {
        return json(200, await importSetup(pool, session.workspace, session.username, await body(req, 2_000_000)));
      } catch (error) {
        const message = error instanceof z.ZodError
          ? error.issues.map(issue => issue.message).join('; ')
          : error instanceof Error ? error.message : 'Import failed';
        return json(400, { error: message });
      }
    }
    if (mode === 'personal' && url.pathname === '/api/personal/adaptive-control') {
      if (req.method === 'GET') return json(200, await readAdaptiveControl(pool));
      if (req.method === 'POST') {
        const input = z.strictObject({ enabled: z.boolean(), reason: z.string().trim().min(1).max(200) }).parse(await body(req));
        return json(200, await setAdaptiveControl(pool, { ...input, updatedBy: session.username }));
      }
    }
    if (mode === 'personal' && url.pathname === '/api/personal/adaptive-policy') {
      if (req.method === 'GET') {
        const policy = await loadActivePolicy(pool, session.workspace, session.username);
        return json(200, policy ? { active: true, policy } : { active: false });
      }
      if (req.method === 'POST') {
        const input = z.strictObject({
          allowedRecipes: z.array(z.literal('raw-weight')).length(1),
          ttlMinutes: z.number().int().min(1).max(43200).optional()
        }).parse(await body(req));
        const policy = await grantPolicy(pool, {
          workspace: session.workspace, owner: session.username,
          allowedRecipes: input.allowedRecipes,
          ...(input.ttlMinutes === undefined ? {} : { maxTtlMinutes: input.ttlMinutes })
        });
        return json(200, policy);
      }
    }
    if (mode === 'personal' && url.pathname === '/api/personal/adaptive-policy/revoke' && req.method === 'POST') {
      const input = z.strictObject({ policyId: z.string().uuid(), reason: z.string().trim().min(1).max(200) }).parse(await body(req));
      const found = await pool.query(
        'SELECT id FROM adaptive_owner_policies WHERE id=$1 AND workspace=$2 AND owner=$3',
        [input.policyId, session.workspace, session.username]
      );
      if (!found.rowCount) return json(404, { error: 'Policy not found' });
      await revokePolicy(pool, input.policyId, input.reason);
      return json(200, { ok: true });
    }
    if (mode === 'personal' && url.pathname.startsWith('/api/adaptive/')) {
      const control = await readAdaptiveControl(pool);
      if (!control.enabled) return json(503, { error: 'Adaptive requests are paused by the operator.', reason: control.reason });
    }
    allowWorkspace(session.workspace);
    const context = issued.issue(session.workspace,session.username);
    if (mode === 'personal' && url.pathname === '/api/memory' && req.method === 'GET') {
      const [learn, items] = await Promise.all([
        learnEnabled(pool, session.workspace, session.username),
        listMemory(pool, session.workspace, session.username)
      ]);
      return json(200, {
        learn,
        items: items.map(item => ({
          id: item.id, kind: item.kind, body: item.body, why: item.why, strength: item.strength
        }))
      });
    }
    if (mode === 'personal' && url.pathname === '/api/memory/learn' && req.method === 'PATCH') {
      const parsed = z.strictObject({ learn: z.boolean() }).safeParse(await body(req));
      if (!parsed.success) return json(400, { error: 'Invalid memory setting.' });
      await setLearnEnabled(pool, session.workspace, session.username, parsed.data.learn);
      return json(200, { learn: parsed.data.learn });
    }
    if (mode === 'personal' && url.pathname === '/api/memory/forget-all' && req.method === 'POST') {
      await forgetAll(pool, session.workspace, session.username);
      return json(200, { ok: true });
    }
    const memoryItemPath = /^\/api\/memory\/([^/]+)$/.exec(url.pathname);
    if (mode === 'personal' && memoryItemPath && (req.method === 'PATCH' || req.method === 'DELETE')) {
      const memoryId = memoryItemPath[1] ?? '';
      if (!z.uuid().safeParse(memoryId).success) return json(400, { error: 'Invalid memory.' });
      if (req.method === 'DELETE') {
        const removed = await forgetItem(pool, session.workspace, session.username, memoryId);
        return removed.archived > 0 ? json(200, { ok: true }) : json(404, { error: 'That memory is not here.' });
      }
      const parsed = z.strictObject({ body: z.string().trim().min(1).max(200) }).safeParse(await body(req));
      if (!parsed.success) return json(400, { error: 'Invalid memory.' });
      const updated = await updateItem(pool, session.workspace, session.username, memoryId, parsed.data.body);
      return updated ? json(200, { ok: true }) : json(404, { error: 'That memory is not here.' });
    }
    if (mode === 'personal' && url.pathname === '/api/chat/threads' && req.method === 'GET') {
      const archived = url.searchParams.get('archived');
      if (archived !== null && archived !== '0' && archived !== '1') return json(400, { error: 'Invalid chat list.' });
      const threads = await listConversationThreads(pool, session.workspace, session.username, archived === '1');
      const pending = new Set<string>();
      if (threads.length) {
        const { rows } = await pool.query(
          'SELECT thread_id FROM conversation_pending WHERE workspace=$1 AND owner=$2 AND thread_id = ANY($3::uuid[])',
          [session.workspace, session.username, threads.map(thread => thread.id)]
        );
        for (const row of rows) if (row.thread_id) pending.add(String(row.thread_id));
      }
      return json(200, { threads: threads.map(thread => ({ ...thread, hasPending: pending.has(thread.id) })) });
    }
    if (mode === 'personal' && url.pathname === '/api/chat/threads' && req.method === 'POST') {
      return json(200, await createConversationThread(pool, session.workspace, session.username));
    }
    const threadPath = /^\/api\/chat\/threads\/([^/]+)$/.exec(url.pathname);
    if (mode === 'personal' && threadPath && (req.method === 'PATCH' || req.method === 'DELETE')) {
      const threadId = threadPath[1] ?? '';
      if (!z.uuid().safeParse(threadId).success) return json(400, { error: 'Invalid chat.' });
      if (req.method === 'DELETE') {
        const removed = await deleteConversationThread(pool, session.workspace, session.username, threadId);
        return removed ? json(200, { ok: true }) : json(404, { error: 'That chat is not here.' });
      }
      const parsed = z.strictObject({
        title: z.string().trim().min(1).max(60).optional(),
        pinned: z.boolean().optional(),
        archived: z.boolean().optional()
      }).safeParse(await body(req));
      if (!parsed.success) {
        const titleIssue = parsed.error.issues.some(issue => issue.path[0] === 'title');
        return json(400, { error: titleIssue ? 'Invalid chat title.' : 'Invalid chat.' });
      }
      const patch: { title?: string; pinned?: boolean; archived?: boolean } = {};
      if (parsed.data.title !== undefined) patch.title = parsed.data.title;
      if (parsed.data.pinned !== undefined) patch.pinned = parsed.data.pinned;
      if (parsed.data.archived !== undefined) patch.archived = parsed.data.archived;
      const row = await patchConversationThread(pool, session.workspace, session.username, threadId, patch);
      return row ? json(200, row) : json(404, { error: 'That chat is not here.' });
    }
    if (mode === 'personal' && req.method === 'GET' && url.pathname === '/api/chat/turns') {
      const limitText = url.searchParams.get('limit');
      const beforeText = url.searchParams.get('before');
      const threadText = url.searchParams.get('thread');
      const limit = limitText === null || limitText === '' ? 30 : Number(limitText);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return json(400, { error: 'Invalid turn page.' });
      let before: number | null = null;
      if (beforeText !== null && beforeText !== '') {
        if (!/^\d{1,18}$/.test(beforeText)) return json(400, { error: 'Invalid turn page.' });
        before = Number(beforeText);
        if (!Number.isSafeInteger(before)) return json(400, { error: 'Invalid turn page.' });
      }
      let threadId: string | undefined;
      if (threadText) {
        if (!z.uuid().safeParse(threadText).success) return json(400, { error: 'Invalid chat.' });
        if (!await conversationThreadOwned(pool, session.workspace, session.username, threadText)) return json(404, { error: 'That chat is not here.' });
        threadId = threadText;
      }
      return json(200, { turns: await listConversationTurnPage(pool, session.workspace, session.username, limit, before, threadId) });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/v1/transcribe-audio') {
      const limit = takeLimit(key, 'chat');
      if (!limit.allowed) return json(429, { error: limit.refusal });
      const parsed = z.strictObject({
        audioBase64: z.string().min(16),
        mimeType: z.string().trim().min(5).max(80).default('audio/webm')
      }).safeParse(await body(req, 9_000_000).catch(() => null));
      if (!parsed.success) return json(400, { error: 'Provide audioBase64 and mimeType' });
      try {
        const result = await transcribeAudioClip(parsed.data.audioBase64, parsed.data.mimeType);
        return json(200, result);
      } catch (error) {
        return json(502, { error: error instanceof Error ? error.message : 'Unable to transcribe audio' });
      }
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/speech') {
      const input = z.strictObject({
        text: z.string().trim().min(1).max(600),
        voice: z.string().trim().max(80).optional(),
        rate: z.number().min(0.75).max(1.35).optional()
      }).parse(await body(req, 4096));
      if (speechActive >= 4) return json(429, { error: 'Voice playback is busy.' });
      const cloudTtsEnabled =
        process.env.VANTAGE_CLOUD_TTS_ENABLED === '1' ||
        (!process.env.VITEST && process.env.NODE_ENV !== 'test');
      if (cloudTtsEnabled) {
        speechActive += 1;
        try {
          const synthesized = await synthesizeCloudSpeech(input.text, {
            voice: input.voice,
            speakingRate: input.rate
          });
          res.writeHead(200, {
            'content-type': synthesized.mimeType,
            'content-length': String(synthesized.audio.length),
            'x-vantage-voice': synthesized.voice,
            'cache-control': 'no-store'
          });
          res.end(synthesized.audio);
          return;
        } catch {
          // Fall through to local macOS `say` or browser speech fallback.
        } finally {
          speechActive -= 1;
        }
      }
      if (process.platform !== 'darwin') return json(200, { supported: false, fallback: 'browser-speech' });
      speechActive += 1;
      let dir = '';
      try {
        dir = await mkdtemp(join(tmpdir(), 'life-os-say-'));
        const file = join(dir, 'speech.aiff');
        const source = join(dir, 'speech.txt');
        await writeFile(source, input.text, 'utf8');
        await new Promise<void>((resolve, reject) => {
          execFile('say', ['-o', file, '-f', source], { timeout: 30_000 }, error => error ? reject(error) : resolve());
        });
        res.writeHead(200, { 'content-type': 'audio/aiff', 'cache-control': 'no-store' });
        await pipeline(createReadStream(file), res);
      } catch {
        if (!res.headersSent) json(501, { error: 'Voice playback is unavailable.' });
      } finally {
        speechActive -= 1;
        if (dir) await rm(dir, { recursive: true, force: true });
      }
      return;
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/chat') {
      const rawChat = await body(req, 65536);
      // Opt-in seam: only when VOYAGE_ASSISTANT_URL is set. Any failure falls through to the local chat below.
      const voyageUrl = voyageAssistantUrl();
      if (voyageUrl) {
        const payload = voyageChatPayload(rawChat, session.username);
        const delegated = payload ? await delegateToVoyage(voyageUrl, payload) : null;
        if (delegated) return json(200, { reply: delegated.reply, pending: null, meta: { source: 'voyage', kind: delegated.kind } });
      }
      const input = z.strictObject({
        message: z.string().trim().min(1).max(4000),
        current: z.unknown().nullable().optional(),
        zone: z.string().trim().max(64).optional(),
        interrupted: z.boolean().optional(),
        voice: z.boolean().default(false),
        model: z.enum(['auto', 'local']).default('auto'),
        stream: z.boolean().optional(),
        thread: z.uuid().optional()
      }).parse(rawChat);
      if (input.thread && !await conversationThreadOwned(pool, session.workspace, session.username, input.thread)) {
        return json(404, { error: 'That chat is not here.' });
      }
      let resolvedThread = input.thread;
      if (!resolvedThread) {
        const activeThreads = await listConversationThreads(pool, session.workspace, session.username, false);
        resolvedThread = activeThreads[0]?.id ?? (await createConversationThread(pool, session.workspace, session.username)).id;
      }
      const limit = takeLimit(key, 'chat');
      if (!limit.allowed) return json(429, { error: limit.refusal });
      void recordTelemetry(session.workspace, session.username, 'chat_turn', {
        message: input.message,
        voice: input.voice,
        model: input.model,
        thread: resolvedThread ?? null
      });
      const zoneInput = input.zone ?? 'UTC';
      let day: { localDate: string; timeZone: string };
      try { day = { localDate: dateInZone(new Date().toISOString(), zoneInput), timeZone: zoneInput }; }
      catch { day = { localDate: dateInZone(new Date().toISOString(), 'UTC'), timeZone: 'UTC' }; }
      const registered = await privateLegoAllowed(pool, session.workspace, session.username);
      let current: ReturnType<typeof validatePageSpec> | undefined;
      if (input.current != null) {
        try { current = validatePageSpec(input.current, { registered }); } catch { current = undefined; }
      }
      const control = await readAdaptiveControl(pool);
      const useLocal = input.model === 'local';
      const generate = !useLocal && adaptiveChat?.generate
        ? async (messages: readonly Message[], seed: number, onPartial?: (text: string) => void) => {
          const generation = await adaptiveChat.generate!(messages, seed, onPartial);
          return { text: generation.text, model: generation.model };
        }
        : undefined;
      const turnInput = {
        pool, workspace: session.workspace, owner: session.username, sessionKey: key,
        message: input.message, day, current, router, context,
        composer: useLocal ? createComposerAgent(null) : adaptiveComposer,
        generate, registered, allowUi: control.enabled, interrupted: input.interrupted === true,
        voice: input.voice,
        ...(await chatServiceContext(pool, session.workspace, session.username)),
        ...(resolvedThread ? { threadId: resolvedThread } : {})
      };
      if (input.stream || input.voice) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no'
        });
        res.flushHeaders?.();
        let closed = false;
        const markClosed = () => { closed = true; };
        req.once('close', markClosed);
        res.once('close', markClosed);
        const send = (event: unknown) => {
          if (closed || res.writableEnded || res.destroyed) return;
          try { res.write(`data: ${JSON.stringify(event)}\n\n`); }
          catch { closed = true; }
        };
        try {
          const turn = await conversationTurn({ ...turnInput, onProgress: send });
          void syncTurnFollowupAfterChat(pool, {
            workspace: session.workspace,
            owner: session.username,
            threadId: resolvedThread,
            userMessage: input.message,
            assistantReply: turn.reply,
            hasPending: Boolean(turn.pending),
            pendingSummary: turn.pending?.summary ?? null,
            hadSavedRows: Boolean(turn.undo || turn.meta?.tools?.some(t => /record|save|correct/i.test(t)))
          }).catch(() => null);
          send({ type: 'done', turn });
        } finally {
          req.off('close', markClosed);
          res.off('close', markClosed);
          if (!res.writableEnded && !res.destroyed) res.end();
        }
        return;
      }
      const turn = await conversationTurn(turnInput);
      void syncTurnFollowupAfterChat(pool, {
        workspace: session.workspace,
        owner: session.username,
        threadId: resolvedThread,
        userMessage: input.message,
        assistantReply: turn.reply,
        hasPending: Boolean(turn.pending),
        pendingSummary: turn.pending?.summary ?? null,
        hadSavedRows: Boolean(turn.undo || turn.meta?.tools?.some(t => /record|save|correct/i.test(t)))
      }).catch(() => null);
      return json(200, turn);
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/chat/signal') {
      const input = z.strictObject({
        exchangeId: z.string().uuid(),
        kind: z.enum(['thumb-up', 'thumb-down', 'retry', 'copy', 'saved', 'cancelled', 'chart-opened', 'stopped']),
        note: z.string().max(500).optional()
      }).parse(await body(req));
      const saved = await insertConversationSignal(
        pool, session.workspace, session.username, input.exchangeId, input.kind,
        ...(input.note === undefined ? [] : [input.note])
      );
      if (!saved) return json(404, { error: 'Exchange not found' });
      return json(200, { ok: true });
    }
    if (mode === 'personal' && url.pathname === '/api/trackers/propose' && req.method === 'POST') {
      const input = z.strictObject({ request: z.string().trim().min(1).max(500) }).parse(await body(req));
      if (!createIntent(input.request) && !/\btrack/i.test(input.request)) {
        return json(400, { error: 'Ask to track something, for example “I want to track my badminton”.' });
      }
      return json(200, proposeTracker(input.request));
    }
    if (mode === 'personal' && url.pathname === '/api/trackers' && req.method === 'GET') {
      const trackers = await listTrackers(pool, session.workspace, session.username);
      const { rows: stored } = await pool.query<{ table_name: string; record: { section?: string } }>(
        'SELECT table_name, record FROM table_settings WHERE workspace=$1 AND owner=$2',
        [session.workspace, session.username]
      );
      const sectionOf = new Map(stored.map(row => [row.table_name.toLowerCase(), row.record?.section]));
      return json(200, {
        trackers: trackers.map(tracker => ({
          ...tracker,
          ...(sectionOf.get(tracker.name.toLowerCase()) ? { section: sectionOf.get(tracker.name.toLowerCase()) } : {})
        }))
      });
    }
    if (mode === 'personal' && url.pathname === '/api/trackers' && req.method === 'POST') {
      const input = z.strictObject({ contract: trackerContract }).parse(await body(req));
      return json(200, await saveTracker(pool, session.workspace, session.username, input.contract));
    }
    if (mode === 'personal' && url.pathname === '/api/trackers/deleted' && req.method === 'GET') {
      return json(200, { deleted: await listDeletedTrackers(pool, session.workspace, session.username) });
    }
    if (mode === 'personal' && url.pathname === '/api/trackers/delete' && req.method === 'POST') {
      const input = z.strictObject({ trackerId: z.string().uuid() }).parse(await body(req));
      return json(200, { deleted: await softDeleteTracker(pool, session.workspace, session.username, input.trackerId) });
    }
    if (mode === 'personal' && url.pathname === '/api/trackers/recover' && req.method === 'POST') {
      const input = z.strictObject({ trackerId: z.string().uuid() }).parse(await body(req));
      return json(200, { recovered: await recoverDeletedTracker(pool, session.workspace, session.username, input.trackerId) });
    }
    if (mode === 'personal' && url.pathname === '/api/trackers/purge' && req.method === 'POST') {
      const input = z.strictObject({ trackerId: z.string().uuid() }).parse(await body(req));
      return json(200, { purged: await purgeDeletedTracker(pool, session.workspace, session.username, input.trackerId) });
    }
    if (mode === 'personal' && url.pathname === '/api/trackers/revise' && req.method === 'POST') {
      const input = z.strictObject({
        contract: trackerContract,
        add: trackerField.optional(),
        remove: z.string().trim().min(1).max(32).optional()
      }).parse(await body(req));
      let next = input.contract;
      if (input.add) next = addField(next, input.add);
      if (input.remove) next = removeField(next, input.remove);
      return json(200, { contract: next, sample: proposeTracker(next.name).sample });
    }
    const trackerRows = /^\/api\/trackers\/([0-9a-f-]{36})\/rows$/.exec(url.pathname);
    if (mode === 'personal' && trackerRows && req.method === 'GET') {
      const trackers = await listTrackers(pool, session.workspace, session.username);
      const tracker = trackers.find(item => item.id === trackerRows[1]);
      if (!tracker) return json(404, { error: 'That table is not here.' });
      const entries = await listEntries(pool, session.workspace, session.username, tracker.name, '1970-01-01T00:00:00.000Z', 200);
      return json(200, {
        id: tracker.id, name: tracker.name, fields: tracker.fields,
        rows: entries.map(entry => ({
          id: entry.id,
          at: entry.occurredAt instanceof Date ? entry.occurredAt.toISOString() : String(entry.occurredAt),
          timeZone: entry.timeZone,
          values: entry.values
        }))
      });
    }
    if (mode === 'personal' && url.pathname === '/api/trackers/rows' && req.method === 'POST') {
      const input = z.strictObject({
        trackerId: z.string().uuid(),
        entryId: z.string().uuid().optional(),
        remove: z.boolean().optional(),
        values: z.record(z.string(), z.unknown()).optional(),
        retryKey: z.string().min(8).max(100).optional(),
        idempotencyKey: z.string().min(8).max(100).optional()
      }).parse(await body(req));
      try {
        if (input.remove) {
          if (!input.entryId) return json(400, { error: 'Say which row to remove.' });
          const existingEntry = await inspectEntryBeforeSheetMutation(pool, session.workspace, session.username, input.entryId);
          const removed = await removeEntry(pool, session.workspace, session.username, input.entryId);
          if (existingEntry) {
            void recordImplicitRowCorrection(pool, session.workspace, session.username, {
              entryId: input.entryId,
              trackerId: existingEntry.trackerId,
              action: 'removed',
              beforeValues: existingEntry.values,
              afterValues: null,
              existingEntry
            });
          }
          return json(200, removed);
        }
        if (input.entryId) {
          const existingEntry = await inspectEntryBeforeSheetMutation(pool, session.workspace, session.username, input.entryId);
          const corrected = await correctEntry(pool, session.workspace, session.username, input.entryId, input.values ?? {});
          if (existingEntry) {
            void recordImplicitRowCorrection(pool, session.workspace, session.username, {
              entryId: input.entryId,
              trackerId: existingEntry.trackerId,
              action: 'edited',
              beforeValues: existingEntry.values,
              afterValues: corrected.values,
              existingEntry
            });
          }
          return json(200, corrected);
        }
        const now = new Date().toISOString();
        const keyForEntry = input.retryKey ?? input.idempotencyKey ?? `sheet-${now}-${Math.random().toString(16).slice(2)}`;
        const saved = await saveEntry(
          pool, session.workspace, session.username, session.username,
          input.trackerId, input.values ?? {}, now, 'UTC', keyForEntry
        );
        const isManualSheet = keyForEntry.startsWith('sheet-') && !bearerToken;
        void notifySyncedTableEntry(pool, session.workspace, session.username, {
          trackerId: input.trackerId,
          entryId: saved.id,
          values: saved.values,
          sourceKind: isManualSheet ? 'web_entry' : 'system_sync',
          sourceLabel: isManualSheet ? 'Web Sheet' : 'Auto-Synced'
        }).catch(() => null);
        return json(200, saved);
      } catch (error) {
        if (error instanceof Error && error.message === 'idempotency conflict') throw error;
        return json(400, { error: error instanceof Error ? error.message : 'The row was not saved.' });
      }
    }
    const trackerEntry = /^\/api\/trackers\/([0-9a-f-]{36})\/entries$/.exec(url.pathname);
    if (mode === 'personal' && trackerEntry && req.method === 'POST') {
      const input = z.strictObject({
        values: z.record(z.string(), z.unknown()),
        occurredAt: z.string().min(10).max(40),
        timeZone: z.string().min(1).max(64),
        idempotencyKey: z.string().min(8).max(100).optional(),
        retryKey: z.string().min(8).max(100).optional()
      }).parse(await body(req));
      const keyForEntry = input.idempotencyKey ?? input.retryKey;
      if (!keyForEntry) return json(400, { error: 'idempotencyKey or retryKey is required.' });
      const saved = await saveEntry(
        pool, session.workspace, session.username, session.username,
        trackerEntry[1]!, input.values, input.occurredAt, input.timeZone, keyForEntry
      );
      const isManualSheet = keyForEntry.startsWith('sheet-') && !bearerToken;
      void notifySyncedTableEntry(pool, session.workspace, session.username, {
        trackerId: trackerEntry[1]!,
        entryId: saved.id,
        values: saved.values,
        sourceKind: isManualSheet ? 'web_entry' : 'system_sync',
        sourceLabel: isManualSheet ? 'Web Sheet' : 'Auto-Synced'
      }).catch(() => null);
      return json(200, saved);
    }
    if (mode === 'personal' && url.pathname === '/api/trackers/extract' && req.method === 'POST') {
      const input = z.strictObject({ trackerId: z.string().uuid(), text: z.string().trim().min(1).max(500), today: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(await body(req));
      const trackers = await listTrackers(pool, session.workspace, session.username);
      const tracker = trackers.find(item => item.id === input.trackerId);
      if (!tracker) return json(404, { error: 'Tracker not found' });
      const values = extractEntry({ name: tracker.name, timeField: tracker.timeField, fields: tracker.fields }, input.text, input.today);
      return json(200, { values });
    }
    if (mode === 'personal' && req.method === 'POST' && url.pathname === '/api/table/undo') {
      z.strictObject({}).parse(await body(req, 1024));
      const found = await pool.query(
        `SELECT u.tracker_id, u.before, c.name
         FROM table_undo u
         LEFT JOIN tracker_contracts c ON c.id = u.tracker_id
         WHERE u.workspace=$1 AND u.owner=$2
         ORDER BY u.created_at DESC
         LIMIT 1`,
        [session.workspace, session.username]
      );
      const row = found.rows[0] as { tracker_id: string; before: unknown; name: string | null } | undefined;
      if (!row) return json(200, { reply: 'Nothing to undo.' });
      const before = row.before;
      const column = Boolean(before && typeof before === 'object' && !Array.isArray(before) && 'contractVersionBefore' in before);
      try {
        if (column) {
          if (!row.name) return json(200, { reply: 'Nothing to undo.' });
          await undoFieldChange(pool, session.workspace, session.username, row.name);
          return json(200, { reply: 'Undid the column change.' });
        }
        await undoLastChange(pool, session.workspace, session.username, row.tracker_id);
        return json(200, { reply: 'Undid the last change.' });
      } catch (error) {
        const reply = error instanceof Error ? error.message : 'Nothing to undo.';
        return json(200, { reply });
      }
    }
    if (mode === 'personal' && url.pathname.startsWith('/api/adaptive/')) {
      if (req.method === 'POST' && url.pathname === '/api/adaptive/chat') {
        const input = z.strictObject({ request: z.string().trim().min(1).max(500), model: z.enum(['auto', 'local']).default('auto') }).parse(await body(req, 2048));
        try { return json(200, await personalChat(input.model === 'local' ? undefined : adaptiveChat, input.request)); }
        catch { return json(502, { error: 'The conversation model did not answer. Try sending the request again.' }); }
      }
      if (req.method === 'POST' && url.pathname === '/api/adaptive/plan') {
        const command = z.strictObject({ request: z.string().trim().min(3).max(500), current: z.unknown().nullable().optional(), model: z.enum(['auto', 'local']).default('auto') })
          .parse(await body(req, 65536));
        const registered = await privateLegoAllowed(pool, session.workspace, session.username);
        const planInput = { request: command.request, current: command.current };
        const plan = await personalPlan(command.model === 'local' ? createComposerAgent(null) : adaptiveComposer,
          !registered && needsRegisteredCatalog(command.current) ? { ...planInput, current: null } : planInput, registered);
        if (plan.status === 'clarify') return json(200, { ...plan, classification: 'clarification' });
        const planId = rememberPersonalPlan(key, plan.pageSpec);
        const classification = plan.gaps.some(gap => gap.buildRecipeId === 'raw-weight')
          ? 'executable_recipe'
          : plan.gaps.length ? 'unsupported_gap' : 'existing_composition';
        return json(200, { ...plan, planId, classification });
      }
      if (req.method === 'POST' && url.pathname === '/api/adaptive/replan') {
        const command = z.strictObject({ pageSpec: z.unknown() }).parse(await body(req, 65536));
        const registered = needsRegisteredCatalog(command.pageSpec);
        if (registered && !(await privateLegoAllowed(pool, session.workspace, session.username)))
          return json(403, { error: 'This private LEGO is unavailable or has not been enabled for your account.' });
        let pageSpec: ReturnType<typeof validatePageSpec>;
        try { pageSpec = validatePageSpec(command.pageSpec, { registered }); }
        catch { return json(400, { error: 'PageSpec rejected by the trusted catalog and layout rules.' }); }
        return json(200, { pageSpec, planId: rememberPersonalPlan(key, pageSpec) });
      }
      if (req.method === 'POST' && url.pathname === '/api/adaptive/data') {
        const command = z.strictObject({ pageSpec: z.unknown(), day: contracts['food.list'].input }).parse(await body(req, 65536));
        const registered = needsRegisteredCatalog(command.pageSpec);
        if (registered && !(await privateLegoAllowed(pool, session.workspace, session.username)))
          return json(403, { error: 'This private LEGO is unavailable or has not been enabled for your account.' });
        try { validatePageSpec(command.pageSpec, { registered }); }
        catch { return json(400, { error: 'PageSpec rejected by the trusted catalog and layout rules.' }); }
        return json(200, await executePageSpec(command.pageSpec, command.day, router, context, { registered, pool, workspace: session.workspace, owner: session.username }));
      }
      if (req.method === 'GET' && url.pathname === '/api/adaptive/views') {
        const includePageSpec = url.searchParams.get('detail') === 'pageSpec';
        try {
          return json(200, { views: await personalList(pool, session.workspace, session.username, { includePageSpec }) });
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Saved views could not be listed.';
          return json(400, { error: includePageSpec ? message : 'Saved views could not be listed.' });
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/adaptive/active') {
        return json(200, { view: await personalActive(pool, session.workspace, session.username) });
      }
      if (req.method === 'POST' && url.pathname === '/api/adaptive/activate') {
        const command = z.strictObject({ revision: z.number().int().nonnegative() }).parse(await body(req, 2048));
        if (command.revision !== 0) {
          const proposed = await pool.query('SELECT description FROM personal_layouts WHERE revision=$1 AND workspace=$2 AND username=$3',
            [command.revision, session.workspace, session.username]);
          if (proposed.rows[0] && needsRegisteredCatalog(proposed.rows[0].description) &&
              !(await privateLegoAllowed(pool, session.workspace, session.username)))
            return json(403, { error: 'Enable the private LEGO before activating this view.' });
        }
        try { return json(200, await personalActivate(pool, session.workspace, session.username, command.revision)); }
        catch (error) { return json(409, { error: error instanceof Error ? error.message : 'View activation failed.' }); }
      }
      if (req.method === 'GET' && url.pathname === '/api/adaptive/registered') {
        return json(200, { data: registeredDataCatalog, components: registeredComponentCatalog });
      }
      if (req.method === 'GET' && url.pathname === '/api/adaptive/private-builds') {
        return json(200, { builds: await listPrivateBuilds(pool, session.workspace, session.username),
          notifications: await listPrivateNotifications(pool, session.workspace, session.username),
          allowed: await privateLegoAllowed(pool, session.workspace, session.username),
          policy: await loadActivePolicy(pool, session.workspace, session.username) });
      }
      if (req.method === 'POST' && url.pathname === '/api/adaptive/private-builds') {
        const command = z.strictObject({ recipe: z.literal('raw-weight'), request: z.string().trim().min(3).max(500) }).parse(await body(req, 2048));
        const policy = await loadActivePolicy(pool, session.workspace, session.username);
        if (!policy?.allowedRecipes.includes(command.recipe)) return json(403, { error: 'Grant the private read-only build recipe in Compose first.' });
        const reusable = await findReusablePrivateLego(pool, session.workspace, session.username);
        if (reusable) return json(202, reusable);
        try { return json(202, await requestPrivateLego(pool, session.workspace, session.username, command.request)); }
        catch (error) {
          const raced = await findReusablePrivateLego(pool, session.workspace, session.username);
          if (raced) return json(202, raced);
          return json(409, { error: error instanceof Error ? error.message : 'Build request was refused.' });
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/adaptive/private-builds/cancel') {
        const command = z.strictObject({ id: z.string().uuid() }).parse(await body(req, 1024));
        const result = await pool.query('SELECT personal_cancel_lego_build($1,$2) AS cancelled', [session.username, command.id]);
        return result.rows[0]?.cancelled ? json(200, { status: 'CANCELLED' }) : json(409, { error: 'Only your queued request can be cancelled.' });
      }
      if (req.method === 'POST' && url.pathname === '/api/adaptive/private-optin') {
        const command = z.strictObject({ enabled: z.boolean() }).parse(await body(req, 1024));
        const ok = await setPrivateOptIn(pool, session.username, command.enabled);
        if (!ok) return json(409, { error: 'Both verified private LEGOs must be available before opt-in.' });
        return json(200, { enabled: command.enabled });
      }
      if (req.method === 'POST' && url.pathname === '/api/adaptive/private-preview') {
        if (!(await privateLegoAllowed(pool, session.workspace, session.username)))
          return json(403, { error: 'Enable the private LEGO for your account first.' });
        const pageSpec = rawWeightPage();
        return json(200, { pageSpec, planId: rememberPersonalPlan(key, pageSpec) });
      }
      if (req.method === 'POST' && url.pathname === '/api/adaptive/save') {
        const command = z.strictObject({
          planId: z.string().regex(/^[a-f0-9]{48}$/),
          name: z.string().trim().min(1).max(80),
          expectedRevision: z.number().int().nonnegative()
        }).parse(await body(req, 4096));
        const pageSpec = takePersonalPlan(key, command.planId);
        if (!pageSpec) return json(409, { error: 'The preview expired or belongs to another session. Compose again.' });
        if (needsRegisteredCatalog(pageSpec) && !(await privateLegoAllowed(pool, session.workspace, session.username)))
          return json(403, { error: 'The private LEGO is not enabled for your account.' });
        const saved = await personalSave(pool, {
          workspace: session.workspace, username: session.username,
          name: command.name, pageSpec, expectedRevision: command.expectedRevision
        });
        if (!saved.ok) return json(409, { error: 'The view changed since you opened it. Reopen and compose again.', revision: saved.revision });
        return json(200, { revision: saved.revision, pageSpec: saved.pageSpec });
      }
      if (req.method === 'POST' && url.pathname === '/api/adaptive/undo') {
        const command = z.strictObject({ name: z.string().trim().min(1).max(80) }).parse(await body(req, 2048));
        const undone = await personalUndo(pool, { workspace: session.workspace, username: session.username, name: command.name });
        if (!undone.ok) return json(409, { error: undone.reason });
        return json(200, { revision: undone.revision, pageSpec: undone.pageSpec, status: undone.status });
      }
      if (req.method === 'POST' && url.pathname === '/api/adaptive/views/delete') {
        const command = z.strictObject({ name: z.string().trim().min(1).max(80) }).parse(await body(req, 2048));
        const deleted = await personalDeleteView(pool, {
          workspace: session.workspace,
          username: session.username,
          name: command.name
        });
        return json(200, deleted);
      }
      if (req.method === 'POST' && url.pathname === '/api/adaptive/views/layout') {
        const command = z.strictObject({
          revision: z.number().int().nonnegative(),
          components: z.array(z.strictObject({
            id: z.string().min(1).max(80),
            title: z.string().max(80).optional(),
            text: z.string().max(200).optional(),
            row: z.number().int().optional(),
            x: z.number().min(0).max(100).optional(),
            y: z.number().min(0).max(400).optional(),
            w: z.number().min(20).max(100).optional()
          })).max(24),
          add: z.array(z.strictObject({
            lego: z.string().min(1).max(40),
            title: z.string().trim().min(1).max(80),
            table: z.string().trim().min(1).max(40),
            line: z.string().trim().min(1).max(60)
          })).max(4).optional(),
          remove: z.array(z.string().min(1).max(80)).max(24).optional()
        }).parse(await body(req, 16384));
        try {
          return json(200, await personalReviseLayout(pool, {
            workspace: session.workspace, username: session.username,
            revision: command.revision,
            components: command.components.map(item => ({
              id: item.id,
              ...(item.title !== undefined ? { title: item.title } : {}),
              ...(item.text !== undefined ? { text: item.text } : {}),
              ...(item.row !== undefined ? { row: item.row } : {}),
              ...(item.x !== undefined ? { x: item.x } : {}),
              ...(item.y !== undefined ? { y: item.y } : {}),
              ...(item.w !== undefined ? { w: item.w } : {})
            })),
            ...(command.add ? { add: command.add } : {}),
            ...(command.remove ? { remove: command.remove } : {})
          }));
        } catch (error) {
          return json(400, { error: error instanceof Error ? error.message : 'The saved view was not updated.' });
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/adaptive/calculations') {
        const table = url.searchParams.get('table')?.trim() ?? '';
        const name = url.searchParams.get('name')?.trim() ?? '';
        if (!table || !name) return json(400, { error: 'table and name are required.' });
        try {
          return json(200, await personalReadCalculation(pool, {
            workspace: session.workspace, username: session.username, table, name
          }));
        } catch (error) {
          return json(400, { error: error instanceof Error ? error.message : 'That calculation could not be loaded.' });
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/adaptive/calculations') {
        const command = z.strictObject({
          table: z.string().trim().min(1).max(40),
          name: z.string().trim().min(1).max(60),
          expression: z.string().min(1).max(1200)
        }).parse(await body(req, 4096));
        try {
          return json(200, await personalReviseFormula(pool, {
            workspace: session.workspace, username: session.username,
            table: command.table, name: command.name, expression: command.expression
          }));
        } catch (error) {
          return json(400, { error: error instanceof Error ? error.message : 'The calculation was not updated.' });
        }
      }
      return json(404, { error: 'Page not found' });
    }
    if(url.pathname==='/api/appearance') {
      const enabled=(await userFeatures(pool,session.workspace,session.username)).some(f=>f.id==='dark-mode@1'&&f.enabled);
      if(req.method==='POST') {
        if(!enabled)return json(403,{error:'Enable Dark mode in Optional features first.'});
        return json(200,{...await router.call('appearance.set',await body(req) as never,context),enabled:true});
      }
      if(req.method==='GET') {
        const preference=await router.call('appearance.get',{},context);
        return json(200,{...preference,enabled,effectiveMode:enabled?preference.mode:'light'});
      }
    }
    if(url.pathname.startsWith('/api/evolution')) {
      if(!(await userFeatures(pool,session.workspace,session.username)).some(f=>f.id==='feature-lab@1'&&f.enabled))return json(403,{error:'Enable Feature lab in Optional features first.'});
      if(req.method==='POST'&&url.pathname==='/api/evolution/plan') {
        const input=z.strictObject({request:z.string().trim().min(3).max(500)}).parse(await body(req));
        const proposed=planResultSchema.parse(await (featurePlanner??catalogPlanner)(input.request));
        const feature=proposed.feature?await router.call('composition.validate-plan',proposed.feature.plan,context):null;
        return json(200,{...proposed,feature});
      }
      if(req.method==='POST'&&url.pathname==='/api/evolution')return json(202,await router.call('evolution.request',await body(req) as never,context));
      if(req.method==='GET'&&url.pathname==='/api/evolution')return json(200,await router.call('evolution.list',{},context));
      const match=/^\/api\/evolution\/([a-f0-9-]{36})(\/ack)?$/.exec(url.pathname);
      if(match && req.method==='POST'&&match[2]){z.strictObject({}).parse(await body(req));return json(200,await router.call('evolution.ack',{id:match[1]!},context));}
      if(match && req.method==='GET'&&!match[2]){
        const job=await router.call('evolution.get',{id:match[1]!},context);
        return json(job?200:404,job??{error:'Request unavailable'});
      }
      return json(404,{error:'Request unavailable'});
    }
    const operations = {
      '/api/food/revise':'food.revise','/api/food/history':'food.history',
      '/api/templates/save':'food.save-template','/api/templates/log':'food.log-template',
      '/api/context':'context.set','/api/goals':'goals.set'
    } as const;
    const capability=operations[url.pathname as keyof typeof operations];
    if((req.method==='POST' && capability) || (req.method==='GET' && ['/api/templates','/api/food/catalog'].includes(url.pathname))) {
      if(!(await userFeatures(pool,session.workspace,session.username)).some(f=>f.id==='health-journal@1'&&f.enabled))return json(403,{error:'Enable Tracking and visualisation in Optional features first.'});
    }
    if(req.method==='POST' && capability) return json(200,await router.call(capability,await body(req) as never,context));
    if(req.method==='GET' && url.pathname==='/api/food/catalog')return json(200,await router.call('food.catalog',{},context));
    if(req.method==='GET' && url.pathname==='/api/templates') return json(200,await router.call('food.list-templates',{},context));
    const features = () => userFeatures(pool, session.workspace, session.username);
    async function denied(view: z.infer<typeof viewSchema>) {
      const unavailable = unavailableFeatures(view, (await features()).filter(f => f.enabled).map(f => f.id));
      if (!unavailable.length) return false;
      json(403, { error: 'Enable the required component in Optional features before adding or saving it.' });
      return true;
    }
    if (url.pathname === '/api/features' && req.method === 'GET') return json(200, {features:await features()});
    if (url.pathname === '/api/adaptive/catalog' && req.method === 'GET') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      const inventory = descriptorInventory(Object.keys(contracts));
      return json(200, { ...publicComposerCatalog(), descriptors: inventory.descriptors, descriptorErrors: inventory.errors });
    }
    if (url.pathname === '/api/features' && req.method === 'POST') {
      const choice = z.strictObject({ id:featureId, enabled:z.boolean() }).parse(await body(req));
      await pool.query('INSERT INTO health_feature_choices (workspace,username,feature_id,enabled) VALUES ($1,$2,$3,$4)',
        [session.workspace,session.username,choice.id,choice.enabled]);
      return json(200, {features:await features()});
    }
    if (url.pathname === '/api/layouts' && req.method === 'GET') {
      const selected = url.searchParams.get('name');
      const params = [session.workspace, session.username];
      if (selected) params.push(z.string().trim().min(1).max(40).parse(selected));
      const { rows } = mode === 'personal' ? await pool.query(selected
        ? "SELECT revision, layout_name AS name, description AS view FROM personal_layouts WHERE workspace=$1 AND username=$2 AND layout_name=$3 AND status IN ('draft','preview','active') ORDER BY revision DESC LIMIT 20"
        : "SELECT DISTINCT ON (layout_name) revision, layout_name AS name, description AS view FROM personal_layouts WHERE workspace=$1 AND username=$2 AND status IN ('draft','preview','active') ORDER BY layout_name, revision DESC", params) : await pool.query(selected
        ? 'SELECT revision, layout_name AS name, description AS view FROM health_views WHERE workspace=$1 AND username=$2 AND layout_name=$3 ORDER BY revision DESC LIMIT 20'
        : 'SELECT DISTINCT ON (layout_name) revision, layout_name AS name, description AS view FROM health_views WHERE workspace=$1 AND username=$2 ORDER BY layout_name, revision DESC', params);
      const { rows: defaults } = mode === 'personal' ? await pool.query("SELECT layout_name FROM personal_layouts WHERE workspace=$1 AND username=$2 AND status='active' ORDER BY revision DESC LIMIT 1", params.slice(0,2)) : await pool.query('SELECT layout_name FROM health_views WHERE workspace=$1 AND username=$2 AND is_default ORDER BY revision DESC LIMIT 1', params.slice(0,2));
      return json(200, { layouts: rows.map(row => ({ ...row, view: viewSchema.parse(row.view) })), defaultName: defaults[0]?.layout_name ?? 'Primary' });
    }
    if (url.pathname === '/api/layouts' && req.method === 'POST') {
      const command = z.strictObject({
        name: z.string().trim().min(1).max(40), view: viewSchema, makeDefault: z.boolean(),
        expectedRevision: z.number().int().nonnegative().optional()
      }).parse(await body(req, 32768));
      if (await denied(command.view)) return;
      const client = await pool.connect();
      let rows: Array<{ revision: number }>;
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [JSON.stringify([session.workspace, session.username, command.name])]);
        if (command.expectedRevision !== undefined) {
          const latest = await client.query(mode === 'personal'
            ? 'SELECT COALESCE(MAX(revision),0)::int AS revision FROM personal_layouts WHERE workspace=$1 AND username=$2 AND layout_name=$3'
            : 'SELECT COALESCE(MAX(revision),0)::int AS revision FROM health_views WHERE workspace=$1 AND username=$2 AND layout_name=$3', [session.workspace, session.username, command.name]);
          if (latest.rows[0]?.revision !== command.expectedRevision) {
            await client.query('ROLLBACK');
            return json(409, { error: 'Another tab saved this layout. Reload it before saving your draft.' });
          }
        }
        ({ rows } = mode === 'personal'
          ? await client.query("INSERT INTO personal_layouts (workspace,username,description,layout_name,status,release_id) VALUES ($1,$2,$3,$4,'draft',(SELECT id FROM personal_release WHERE workspace=$1 AND status='active' LIMIT 1)) RETURNING revision", [session.workspace, session.username, JSON.stringify(command.view), command.name])
          : await client.query('INSERT INTO health_views (workspace,username,description,layout_name,is_default) VALUES ($1,$2,$3,$4,$5) RETURNING revision', [session.workspace, session.username, JSON.stringify(command.view), command.name, command.makeDefault]));
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally { client.release(); }
      const revision = rows[0]?.revision;
      if (revision === undefined) throw new Error('layout save did not return a revision');
      return json(200, { revision });
    }
    if (url.pathname === '/api/view') {
      if (req.method === 'GET') {
        const { rows } = mode === 'personal' ? await pool.query("SELECT description FROM personal_layouts WHERE workspace=$1 AND username=$2 AND status='active' ORDER BY revision DESC LIMIT 1", [session.workspace, session.username]) : await pool.query("SELECT description FROM health_views WHERE workspace=$1 AND username=$2 AND layout_name=COALESCE((SELECT layout_name FROM health_views WHERE workspace=$1 AND username=$2 AND is_default ORDER BY revision DESC LIMIT 1),'Primary') ORDER BY revision DESC LIMIT 1", [session.workspace, session.username]);
        return json(200, { view: rows[0] ? viewSchema.parse(rows[0].description) : null });
      }
      if (req.method === 'POST') {
        const view = viewSchema.parse(await body(req, 32768));
        if (await denied(view)) return;
        if (mode === 'personal') return json(409, { error: 'Personal active view is release-pinned; save a draft layout instead.' });
        await pool.query('INSERT INTO health_views (workspace, username, description) VALUES ($1,$2,$3)', [session.workspace, session.username, JSON.stringify(view)]);
        return json(200, { view });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/view/plan') {
      const input = requestSchema.parse(await body(req,32768));
      if (await denied(input.current)) return;
      const planned = await planner(input);
      if (planned && typeof planned === 'object' && 'view' in planned && await denied(viewSchema.parse(planned.view))) return;
      return json(200,planned);
    }
    if (req.method === 'POST' && url.pathname === '/api/adaptive/chat') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      if (!adaptiveChat) return json(503, { error: 'Conversational model is not configured.' });
      const input = z.strictObject({ request: z.string().trim().min(1).max(500) }).parse(await body(req, 2048));
      return json(200, await adaptiveChat(input.request));
    }
    if (req.method === 'POST' && url.pathname === '/api/adaptive/plan') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      const plan = await adaptiveComposer(await body(req, 65536));
      if (plan.status === 'clarify') return json(200, plan);
      for (const [id, challenge] of adaptiveChallenges) if (challenge.sessionKey === key || challenge.expiresAt <= Date.now()) adaptiveChallenges.delete(id);
      const challenge = randomBytes(24).toString('hex');
      adaptiveChallenges.set(tokenDigest(challenge), { sessionKey: key, pageSpec: plan.pageSpec, expiresAt: Date.now() + 120_000 });
      return json(200, { ...plan, challenge });
    }
    if (req.method === 'POST' && url.pathname === '/api/adaptive/confirm') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      const input = z.strictObject({
        challenge: z.string().regex(/^[a-f0-9]{48}$/),
        name: z.string().trim().min(1).max(40).optional(),
        request: z.string().trim().min(1).max(500).optional()
      }).parse(await body(req));
      const digest = tokenDigest(input.challenge);
      const pending = adaptiveChallenges.get(digest);
      if (!pending || pending.sessionKey !== key || pending.expiresAt <= Date.now()) return json(409, { error: 'Plan expired or belongs to a different session. Review it again.' });
      adaptiveChallenges.delete(digest);
      if (!input.name) return json(200, { pageSpec: pending.pageSpec });
      // The approved preview becomes a durable, owner-scoped proposal. The
      // server holds the exact PageSpec; the browser only references its id.
      const latest = await pool.query(
        'SELECT COALESCE(MAX(revision),0)::int AS revision FROM adaptive_pages WHERE workspace=$1 AND username=$2 AND page_name=$3',
        [session.workspace, session.username, input.name]
      );
      const proposal = await createProposal(pool, {
        workspace: session.workspace, owner: session.username, sessionKey: key,
        pageName: input.name, baseRevision: Number(latest.rows[0]?.revision ?? 0),
        requestText: input.request ?? 'adaptive preview', pageSpec: pending.pageSpec
      });
      return json(200, {
        pageSpec: pending.pageSpec, proposalId: proposal.id,
        proposalDigest: proposal.page_spec_digest, expiresAt: proposal.expires_at,
        baseRevision: Number(proposal.base_revision)
      });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/adaptive/proposals/')) {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      const id = z.string().uuid().parse(url.pathname.slice('/api/adaptive/proposals/'.length));
      const proposal = await getProposal(pool, session.workspace, session.username, id);
      if (!proposal) return json(404, { error: 'Proposal not found' });
      return json(200, {
        id: proposal.id, pageName: proposal.page_name, baseRevision: Number(proposal.base_revision),
        requestText: proposal.request_text, pageSpec: proposal.page_spec,
        pageSpecDigest: proposal.page_spec_digest, status: proposal.status,
        savedRevision: proposal.saved_revision === null ? null : Number(proposal.saved_revision),
        expiresAt: proposal.expires_at, createdAt: proposal.created_at
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/adaptive/views/save') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      const command = z.strictObject({
        proposalId: z.string().uuid(),
        name: z.string().trim().min(1).max(40),
        expectedRevision: z.number().int().nonnegative()
      }).parse(await body(req, 4096));
      try {
        const saved = await saveProposal(pool, {
          workspace: session.workspace, owner: session.username, sessionKey: key,
          proposalId: command.proposalId, pageName: command.name,
          expectedRevision: command.expectedRevision,
          allowed: spec => registeredPageAllowed(session.workspace, session.username, spec, false)
        });
        return json(200, saved);
      } catch (error) {
        if (error instanceof ProposalConflictError) {
          const latest = await pool.query(
            'SELECT revision, page_spec FROM adaptive_pages WHERE workspace=$1 AND username=$2 AND page_name=$3 ORDER BY revision DESC LIMIT 1',
            [session.workspace, session.username, command.name]
          );
          return json(409, {
            error: error.message, currentRevision: error.currentRevision,
            pageSpec: latest.rows[0]?.page_spec ?? null
          });
        }
        return json(409, { error: String((error as Error).message) });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/adaptive/views/dismiss') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      const command = z.strictObject({ proposalId: z.string().uuid() }).parse(await body(req, 2048));
      try {
        const dismissed = await dismissProposal(pool, session.workspace, session.username, command.proposalId);
        return json(200, { ok: true, status: dismissed.status });
      } catch (error) {
        return json(409, { error: String((error as Error).message) });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/adaptive/views') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      return json(200, { views: await listSavedViews(pool, session.workspace, session.username) });
    }
    if (req.method === 'POST' && url.pathname === '/api/adaptive/data') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      const command = z.strictObject({ pageSpec: z.unknown(), day: contracts['food.list'].input }).parse(await body(req, 65536));
      const registered = typeof command.pageSpec === 'object' && command.pageSpec !== null &&
        Array.isArray((command.pageSpec as { queries?: unknown }).queries) &&
        ((command.pageSpec as { queries: Array<{ source?: string }> }).queries).some(
          query => query && typeof query.source === 'string' && query.source in registeredDataCatalog
        );
      try { validatePageSpec(command.pageSpec, { registered }); }
      catch { return json(400, { error: 'PageSpec rejected by the trusted catalog and layout rules.' }); }
      if (registered && !(await registeredPageAllowed(session.workspace, session.username, command.pageSpec, true)))
        return json(403, { error: 'Registered LEGO preview is not available to this account.' });
      return json(200, await executePageSpec(command.pageSpec, command.day, router, context, { registered }));
    }
    if (req.method === 'POST' && url.pathname === '/api/adaptive/build/plan') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      const command = z.strictObject({
        pageName: z.string().trim().min(1).max(40),
        pageRevision: z.number().int().nonnegative(),
        requestText: z.string().trim().min(1).max(500)
      }).parse(await body(req, 4096));
      let buildPlan: ReturnType<typeof inferBuildPlan>;
      try { buildPlan = inferBuildPlan(command.requestText); }
      catch (error) {
        if (error instanceof UnsupportedBuildRecipe) return json(422, {
          error: error.message,
          supportedRecipes: Object.values(buildRecipes).map(item => ({ id: item.recipeId, summary: item.summary }))
        });
        throw error;
      }
      const latest = await pool.query('SELECT COALESCE(MAX(revision),0)::int AS revision FROM adaptive_pages WHERE workspace=$1 AND username=$2 AND page_name=$3',
        [session.workspace, session.username, command.pageName]);
      if (latest.rows[0]?.revision !== command.pageRevision) return json(409, { error: 'Page revision changed. Review this build request again.' });
      for (const [id, pending] of adaptiveBuildChallenges)
        if (pending.sessionKey === key || pending.expiresAt <= Date.now()) adaptiveBuildChallenges.delete(id);
      const challenge = randomBytes(24).toString('hex');
      adaptiveBuildChallenges.set(tokenDigest(challenge), {
        sessionKey: key, pageName: command.pageName, pageRevision: command.pageRevision,
        requestText: command.requestText, plan: buildPlan, expiresAt: Date.now() + 120_000
      });
      return json(200, { plan: buildPlan, challenge });
    }
    if (req.method === 'POST' && url.pathname === '/api/adaptive/build') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      const command = z.strictObject({
        pageName: z.string().trim().min(1).max(40),
        pageRevision: z.number().int().nonnegative(),
        requestText: z.string().trim().min(1).max(500),
        challenge: z.string().regex(/^[a-f0-9]{48}$/)
      }).parse(await body(req, 4096));
      const digest = tokenDigest(command.challenge);
      const pending = adaptiveBuildChallenges.get(digest);
      if (!pending || pending.sessionKey !== key || pending.expiresAt <= Date.now() ||
          pending.pageName !== command.pageName || pending.pageRevision !== command.pageRevision ||
          pending.requestText !== command.requestText) return json(409, { error: 'Build plan changed, expired or belongs to another session. Review it again.' });
      const latest = await pool.query('SELECT COALESCE(MAX(revision),0)::int AS revision FROM adaptive_pages WHERE workspace=$1 AND username=$2 AND page_name=$3',
        [session.workspace, session.username, command.pageName]);
      if (latest.rows[0]?.revision !== command.pageRevision) return json(409, { error: 'Page revision changed. Review this build request again.' });
      adaptiveBuildChallenges.delete(digest);
      const request = await createBuildRequest(pool, {
        workspace: session.workspace, owner: session.username,
        pageName: command.pageName, pageRevision: command.pageRevision, requestText: command.requestText,
        plan: pending.plan
      });
      return json(200, request);
    }
    if (req.method === 'GET' && url.pathname === '/api/adaptive/build') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      const id = z.string().uuid().parse(url.searchParams.get('id'));
      const request = await getBuildRequest(pool, session.workspace, session.username, id);
      if (!request) return json(404, { error: 'Build request not found' });
      return json(200, request);
    }
    if (req.method === 'GET' && url.pathname === '/api/adaptive/builds') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      return json(200, { requests: await listBuildRequests(pool, session.workspace, session.username) });
    }
    if (req.method === 'POST' && url.pathname === '/api/adaptive/build/cancel') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      const id = z.strictObject({ id: z.string().uuid() }).parse(await body(req, 2048)).id;
      try {
        const cancelled = await cancelBuildRequest(pool, session.workspace, session.username, id);
        if (cancelled.job_id) {
          await requestCancellation(pool, session.workspace, session.username, cancelled.job_id, 'requester cancelled the adaptive build');
        }
        return json(200, cancelled);
      } catch (error) {
        return json(409, { error: String((error as Error).message) });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/adaptive/notifications') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      return json(200, { notifications: await listNotifications(pool, session.workspace, session.username) });
    }
    if (req.method === 'POST' && url.pathname === '/api/adaptive/notifications/read') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      const id = z.strictObject({ id: z.string().uuid() }).parse(await body(req, 2048)).id;
      await markNotificationRead(pool, session.workspace, session.username, id);
      return json(200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/adaptive/registered') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      const optins = await listOptIns(pool, session.workspace, session.username);
      return json(200, {
        registered: { data: registeredDataCatalog, components: registeredComponentCatalog },
        optins
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/adaptive/registered/select') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      const command = z.strictObject({ registryId: z.string().uuid() }).parse(await body(req, 2048));
      try {
        await selectRegisteredLego(pool, { workspace: session.workspace, owner: session.username, registryId: command.registryId });
        return json(200, { ok: true });
      } catch (error) {
        return json(409, { error: String((error as Error).message) });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/adaptive/optin') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      const command = z.strictObject({ registryId: z.string().uuid(), enabled: z.boolean() }).parse(await body(req, 2048));
      try {
        await setOptIn(pool, { workspace: session.workspace, owner: session.username, registryId: command.registryId, enabled: command.enabled });
        return json(200, { ok: true });
      } catch (error) {
        return json(409, { error: String((error as Error).message) });
      }
    }
    if (url.pathname === '/api/adaptive/pages' && req.method === 'GET') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      const name = z.string().trim().min(1).max(40).parse(url.searchParams.get('name') ?? 'Adaptive review');
      const { rows } = await pool.query('SELECT revision, page_spec FROM adaptive_pages WHERE workspace=$1 AND username=$2 AND page_name=$3 ORDER BY revision DESC',
        [session.workspace, session.username, name]);
      if (!rows[0]) return json(200, { revision: 0, pageSpec: null });
      for (const row of rows) {
        if (!(await registeredPageAllowed(session.workspace, session.username, row.page_spec, false))) continue;
        let pageSpec: ReturnType<typeof validatePageSpec>;
        try { pageSpec = validatePageSpec(row.page_spec, { registered: needsRegisteredCatalog(row.page_spec) }); }
        catch { continue; }
        const recovered = row !== rows[0];
        return json(200, {
          revision: Number(rows[0].revision), displayedRevision: Number(row.revision), pageSpec,
          recovery: recovered ? 'The latest saved view uses a LEGO that is unavailable. Showing your last usable revision.' : null
        });
      }
      return json(403, { error: 'No saved revision is available while its registered LEGO is unavailable.' });
    }
    if (url.pathname === '/api/adaptive/pages' && req.method === 'POST') {
      if (mode !== 'demo') return json(404, { error: 'Page not found' });
      // Synthetic demos may save a page directly to keep older evidence runs
      // reproducible. The chat app must save through an approved proposal.
      if (process.env.LIFE_OS_ALLOW_DIRECT_PAGE_SAVE !== '1') return json(404, { error: 'Page not found' });
      const command = z.strictObject({ name: z.string().trim().min(1).max(40), pageSpec: z.unknown(), expectedRevision: z.number().int().nonnegative() }).parse(await body(req, 65536));
      let pageSpec: ReturnType<typeof validatePageSpec>;
      try { pageSpec = validatePageSpec(command.pageSpec, { registered: needsRegisteredCatalog(command.pageSpec) }); }
      catch { return json(400, { error: 'PageSpec rejected by the trusted catalog and layout rules.' }); }
      if (!(await registeredPageAllowed(session.workspace, session.username, pageSpec, false)))
        return json(403, { error: 'Enable this registered LEGO before saving it.' });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [JSON.stringify([session.workspace, session.username, command.name, 'adaptive'])]);
        const latest = await client.query('SELECT COALESCE(MAX(revision),0)::int AS revision FROM adaptive_pages WHERE workspace=$1 AND username=$2 AND page_name=$3', [session.workspace, session.username, command.name]);
        if (latest.rows[0]?.revision !== command.expectedRevision) { await client.query('ROLLBACK'); return json(409, { error: 'Another tab saved this page. Reload before saving.' }); }
        const saved = await client.query('INSERT INTO adaptive_pages(workspace,username,page_name,page_spec) VALUES($1,$2,$3,$4) RETURNING revision',
          [session.workspace, session.username, command.name, JSON.stringify(pageSpec)]);
        await client.query('COMMIT');
        return json(200, { revision: Number(saved.rows[0]!.revision) });
      } catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
    }
    if (req.method === 'POST' && url.pathname === '/api/view/data') {
      const payload = await body(req, 32768);
      const checked = viewSchema.safeParse(payload && typeof payload === 'object' && 'view' in payload ? payload.view : null);
      if (!checked.success) {
        const issue = checked.error.issues[0];
        return json(400, { error: issue?.code === 'custom' ? issue.message : 'Choose supported components, labels, design tokens and bindings.' });
      }
      const command = z.strictObject({ view: viewSchema, day: contracts['food.list'].input }).parse(payload);
      const disabledFeatures = unavailableFeatures(command.view,(await features()).filter(f => f.enabled).map(f => f.id));
      const effectiveView=command.view.schemaVersion===2 && disabledFeatures.includes('trend-chart@1')
        ? {...command.view,nodes:command.view.nodes.filter(node=>node.type!=='trend')} : command.view;
      return json(200, { ...await resolveView(effectiveView, command.day, router, context, session.username), disabledFeatures });
    }
    if (req.method === 'POST' && url.pathname === '/api/food') return json(200, await router.call('food.create', contracts['food.create'].input.parse(await body(req)), context));
    if (req.method === 'POST' && url.pathname === '/api/weight') return json(200, await router.call('weight.add', contracts['weight.add'].input.parse(await body(req)), context));
    if (req.method === 'GET' && url.pathname === '/api/weight' && mode === 'demo') {
      const day = contracts['food.list'].input.parse({ localDate: url.searchParams.get('date') ?? '2026-11-21', timeZone: url.searchParams.get('zone') ?? 'Asia/Kolkata' });
      const days = Math.max(2, Math.min(31, Number(url.searchParams.get('days') ?? 7)));
      const start = shiftDate(day.localDate, 1 - days);
      const entries = await listWeightWindow(pool, session.workspace, session.username, start, day.localDate, day.timeZone);
      return json(200, { entries });
    }
    if (req.method === 'GET' && ['/api/day', '/api/export'].includes(url.pathname)) {
      const timeZone = url.searchParams.get('zone') ?? 'UTC';
      const query = contracts['food.list'].input.parse({ timeZone, localDate: url.searchParams.get('date') ?? dateInZone(new Date().toISOString(), timeZone) });
      const requestedDays = Number(url.searchParams.get('days') ?? (url.pathname === '/api/export' ? 7 : 1));
      const days = url.pathname === '/api/export' ? Math.max(1, Math.min(186, Number.isInteger(requestedDays) ? requestedDays : 7)) : 1;
      const records = [];
      for (let offset = 0; offset < days; offset++) {
        const selected = { ...query, localDate: shiftDate(query.localDate, -offset) };
        const [summary, meals] = await Promise.all([
          router.call('dashboard.current-summary', selected, context),
          router.call('food.current-list', selected, context)
        ]);
        records.push({ summary, meals });
      }
      if (days === 1 && url.pathname === '/api/day') return json(200, records[0]);
      const startIso = `${shiftDate(query.localDate, -(days - 1))}T00:00:00.000Z`;
      const trackerDefs = await listTrackers(pool, session.workspace, session.username).catch(() => []);
      const tables = await Promise.all(
        trackerDefs.map(async def => ({
          name: def.name,
          timeField: def.timeField,
          fields: def.fields,
          entries: await listEntries(pool, session.workspace, session.username, def.name, startIso, 2000).catch(() => [])
        }))
      );
      if (days === 1) return json(200, { ...records[0], tables });
      res.setHeader('content-disposition', `attachment; filename="vantage-${days}-days.json"`);
      return json(200, { days: records, tables });
    }
    return json(404, { error: 'Page not found' });
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(error => {
      const message = error instanceof Error ? error.message : '';
      const expected = /^(unsupported food|unit\/preparation mismatch|unknown reference|invalid body|request too large|invalid revision action|entry unavailable|feature queue full|Missing |The date field stays)/.test(message);
      const conflict = ['idempotency conflict','revision conflict','context conflicts with recorded food'].includes(message);
      const busy = message === 'composer is busy';
      const invalid = error instanceof z.ZodError || error instanceof SyntaxError || expected;
      const denied = message === 'feature disabled';
      const status = denied ? 403 : busy ? 429 : conflict ? 409 : invalid ? 400 : 500;
      if (status === 500) console.error('Health request failed', req.method, (req.url ?? '').split('?')[0], message.slice(0, 200));

      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', connection: 'close' });
      res.end(JSON.stringify({ error: status === 500 ? 'Health is temporarily unavailable' : denied ? 'Enable this feature in Optional features first.' : busy ? 'The page composer is busy. Try again after the current preview finishes.' : conflict ? 'This change conflicts with a saved entry or day status. Reload and review before retrying' : 'Check the date, units and values and try again' }));
    });
  });
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, bindHost, resolve); });
  } catch (error) { await pool.end(); throw error; }
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP address');
  host = `${bindHost.includes(':') ? `[${bindHost}]` : bindHost}:${address.port}`;
  let limitNoticesStarted = false;
  let stopEmailSyncPoller: (() => void) | null = null;
  if (mode === 'personal') {
    for (const owner of accounts) {
      void syncJournalIntoExistingTables(pool, owner.workspace, owner.username).catch(error => {
        console.error('Existing tables were not brought up to date', error instanceof Error ? error.message : '');
      });
      void adoptExistingFills(pool, owner.workspace, owner.username).catch(error => console.error('Fill rules were not adopted', error instanceof Error ? error.message : ''));
    }
    registerAssetValuationFillSource();
    startLimitNotices(pool);
    startDailyDriveBackupScheduler(pool);
    startEchoBriefings(pool);
    // Background mail sync only archives files. Reading a file with the model happens on an explicit /run.
    stopEmailSyncPoller = startEmailSyncPoller({ pool, depsFor: () => ({}), onError: () => undefined });
    startReminderNotifications(pool);
    const digestTimer = setInterval(() => {
      void runScheduledDigestsAndWatchdog(pool).catch(() => null);
      void runUnresolvedFollowupWatchdog(pool).catch(() => null);
    }, 60 * 1000);
    digestTimer.unref();
    const valuationTimer = setInterval(() => {
      const today = dateInZone(new Date().toISOString(), 'Asia/Kolkata');
      for (const owner of accounts) {
        void refreshOwnerValuations(pool, owner.workspace, owner.username, today).catch(() => null);
      }
    }, 6 * 60 * 60 * 1000);
    valuationTimer.unref();
    const primaryAuditGen = auditChat?.generate ?? adaptiveChat?.generate;
    const fallbackAuditGen = adaptiveChat?.generate;
    startDailyAudits(
      pool,
      primaryAuditGen ? (msgs, seed) => primaryAuditGen(msgs, seed) : undefined,
      fallbackAuditGen ? (msgs, seed) => fallbackAuditGen(msgs, seed) : undefined
    );
    limitNoticesStarted = true;
  }
  return {
    url: `http://${host}`,
    async close() {
      if (limitNoticesStarted) {
        stopLimitNotices();
        stopEchoBriefings();
        stopReminderNotifications();
        stopEmailSyncPoller?.();
        stopDailyAudits();
      }
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await pool.end();
    }
  };
}
