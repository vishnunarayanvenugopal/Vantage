/**
 * Plain, subject-free helpers that shape what the chat model is told about the person's connected services,
 * who is speaking, recent deliveries and recent mail. Nothing here reads a table or names a subject.
 */

export type ConnectedIntegrations = { driveConnected: boolean; gmailConnected: boolean; calendarCount: number };

/** Keeps two booleans and one small count. Anything else on the input, such as a token, is dropped. */
export function sanitizeConnectedIntegrations(raw: unknown): ConnectedIntegrations {
  const source = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const count = Number(source.calendarCount);
  return {
    driveConnected: source.driveConnected === true,
    gmailConnected: source.gmailConnected === true,
    calendarCount: Number.isFinite(count) ? Math.max(0, Math.min(50, Math.floor(count))) : 0
  };
}

export function integrationsPromptBlock(raw: unknown): string {
  const status = sanitizeConnectedIntegrations(raw);
  return [
    `Connected integrations: ${JSON.stringify(status)}.`,
    'When the person asks about their email, calendar or drive and that integration is not connected, say so and point them to /email connect, /cal connect or /drive connect.',
    'Never treat a question about email, calendar or drive as a notification preference.',
    status.gmailConnected
      ? 'Gmail is connected: for a question about the inbox or recent mail, call email.recent and answer only from what it returns.'
      : ''
  ].filter(Boolean).join(' ');
}

/** One generic line when the person has stored rolling schedules. Empty otherwise. */
export function routinesPromptBlock(hasRoutines: boolean): string {
  return hasRoutines ? 'Stored rolling schedules exist: when the person asks what is planned for today, what is next, what else is left, or whether they are done, call routine.next.' : '';
}

/** Pins the active speaker so another person named in a stored message is never used as the speaker's name. */
export function speakerPinLine(workspace: string, owner: string): string {
  return `Active speaker: the signed-in account "${owner}" in workspace "${workspace}". Address only this person. A name that appears in a stored location, family or note message belongs to someone else and is never the name of the person you are talking to.`;
}

export type MailSummary = { id: string; from: string; subject: string; date: string; snippet: string };

export function mailSummaryText(items: readonly MailSummary[]): string {
  if (!items.length) return 'No recent messages were found.';
  return items.map((item, index) => `${index + 1}. From: ${item.from || '(unknown)'} | Subject: ${item.subject || '(no subject)'} | Date: ${item.date} | ${item.snippet}`).join('\n');
}

export function deliveriesPromptBlock(rows: ReadonlyArray<{ at: string; title: string; summary: string; status: string }>): string {
  if (!rows.length) return '';
  const lines = rows.slice(0, 5).map(row => `${row.at} | ${row.title}${row.summary ? ` — ${row.summary}` : ''} | ${row.status}`);
  return `Recent delivery history (newest first; answer whether a reminder fired from this, not from the schedule):\n${lines.join('\n')}`;
}

/** A bare acknowledgement carries no request. It gets a short reply and no save claim. */
export function bareAcknowledgement(text: string): 'thanks' | 'ack' | null {
  const clean = text.trim().toLowerCase().replace(/[.!\s]+$/g, '');
  if (/^(?:thanks|thank you|thx|ty)(?: a lot| so much)?$/.test(clean)) return 'thanks';
  if (/^(?:done|ok|okay|got it|alright|cool|noted)$/.test(clean)) return 'ack';
  return null;
}

export type PendingDocumentSummary = { previewId: string; fileName: string; tableName: string; totalParsed: number; flaggedCount: number };

/** Tells the model which uploaded files wait to be saved, or that none do. Shapes only; no subject words. */
export function pendingDocumentsPromptBlock(docs: ReadonlyArray<PendingDocumentSummary>): string {
  if (!docs.length) {
    return 'pendingDocuments: []. No uploaded file or pending preview is attached. When the person asks to save, archive or parse a document, do NOT say "Nothing was saved" with no explanation — tell the person no uploaded file or pending preview is attached yet, and invite them to upload or attach the file directly.';
  }
  return `pendingDocuments: ${JSON.stringify(docs.slice(0, 5))}. Each is an uploaded file parsed and waiting to be saved. When the person agrees to save it, call document.commit_pending (previewId is optional and defaults to the newest). Never say it was saved unless that tool result shows ok.`;
}

export const nothingPendingReply = 'Nothing is waiting for confirmation right now. Let me know what you\'d like to log or check!';

/** True for a bare agreement word (and nothing else) while nothing is waiting for it. Words come from stored config. */
export function isStrayConfirmation(text: string, agree: (text: string) => { rest: string } | undefined, pendingChange: boolean, pendingDocs: number): boolean {
  if (pendingChange || pendingDocs > 0) return false;
  const hit = agree(text);
  return hit !== undefined && hit.rest === '';
}
