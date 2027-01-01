// Pure, subject-free parsing for "send me a stored file" requests in chat.
// Code knows shapes only: request verbs, file-kind words, recency words and filler. Any subject words stay in the
// person's own indexed data and are matched by the document search, never written here.

const REQUEST_VERB = /^(?:(?:hey|hi|hello|pls|please|kindly)[,\s]+)*(?:(?:can|could|would|will)\s+you\s+)?(?:(?:pls|please|kindly)\s+)?(?:i\s+(?:want|need|would\s+like|'d\s+like)\s+(?:you\s+to\s+)?)?(?:send|give|share|fetch|get|forward|download|attach|pull\s+up)\b/i;

const FILE_WORDS = new Set(['pdf', 'file', 'files', 'document', 'documents', 'doc', 'docs', 'attachment', 'attachments', 'copy']);
const RECENCY_WORDS = new Set(['latest', 'last', 'recent', 'newest', 'new', 'most']);
const DETERMINERS = new Set(['my', 'the']);
const FILLER = new Set(['me', 'us', 'my', 'the', 'a', 'an', 'of', 'for', 'to', 'over', 'as', 'in', 'on', 'here', 'now', 'again', 'please', 'pls', 'version', 'it', 'that', 'this', 'one', 'out']);

function words(text) {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s._-]/gu, ' ').split(/\s+/).map(t => t.replace(/^[._-]+|[._-]+$/g, '')).filter(Boolean);
}

/**
 * Reads one chat message as a fetch-back request.
 * Returns null when the message is not one, otherwise
 * { query, latest, kind, explicitFile }: the leftover search words, whether the newest match is wanted,
 * 'pdf' when that file kind was named, and whether any file-kind word was used.
 */
export function parseDocFetchIntent(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 160) return null;
  const head = REQUEST_VERB.exec(raw);
  if (!head) return null;
  const tokens = words(raw.slice(head[0].length));
  if (tokens.length === 0 || tokens.length > 10) return null;

  const explicitFile = tokens.some(t => FILE_WORDS.has(t));
  const latest = tokens.some(t => RECENCY_WORDS.has(t));
  const hasDeterminer = tokens.some(t => DETERMINERS.has(t));
  if (!explicitFile && !latest && !hasDeterminer) return null;

  const kind = tokens.includes('pdf') ? 'pdf' : '';
  const queryWords = tokens.filter(t => !FILE_WORDS.has(t) && !RECENCY_WORDS.has(t) && !FILLER.has(t));
  const query = queryWords.join(' ').trim();
  if (query.length > 120) return null;
  return { query, latest, kind, explicitFile };
}

function isPdf(doc) {
  return /pdf/i.test(String(doc?.mimeType || '')) || /\.pdf$/i.test(String(doc?.name || ''));
}

function dateKey(doc) {
  return String(doc?.documentDate || '');
}

/**
 * Decides what to do with search matches: send one file, let the person choose, or report nothing found.
 * Matches arrive ranked by the server; with no query they arrive newest-indexed first.
 */
export function pickFetchTarget(matches, intent) {
  const all = Array.isArray(matches) ? matches : [];
  const typed = intent?.kind === 'pdf' ? all.filter(isPdf) : all;
  const pool = typed.length > 0 ? typed : all;
  if (pool.length === 0) return { mode: 'none' };

  if (intent?.latest) {
    if (!intent.query) return { mode: 'send', doc: pool[0] };
    const topScore = Number(pool[0]?.score) || 0;
    const relevant = pool.filter(d => (Number(d.score) || 0) >= topScore * 0.5);
    const newest = [...relevant].sort((a, b) => dateKey(b).localeCompare(dateKey(a)) || (Number(b.score) || 0) - (Number(a.score) || 0))[0];
    return { mode: 'send', doc: newest };
  }
  if (!intent?.query) return { mode: 'choose', docs: pool.slice(0, 6) };

  const [top, second] = pool;
  if (pool.length === 1 || (second && Number(top.score) >= Number(second.score) * 1.5 && Number(top.score) >= 3)) {
    return { mode: 'send', doc: top };
  }
  return { mode: 'choose', docs: pool.slice(0, 6) };
}
