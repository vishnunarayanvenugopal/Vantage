export type DeckCard = {
  id: string;
  threadId?: string;
  sender: string;
  senderAddress?: string;
  subject: string;
  receivedAt?: string;
  relative: string;
  badge: 'important' | 'starred' | 'unread' | 'read' | 'bulk';
  bulk: boolean;
  hasAttachment: boolean;
  summary: string;
  gmailUrl: string;
};

export type DeckUndo = { id: string; action: 'archive' | 'trash'; card: DeckCard; index: number } | null;

export type EmailDeck = {
  deckId: string;
  chatId: number | string | null;
  msgId: number | null;
  cards: DeckCard[];
  i: number;
  bulkCount: number;
  bulkToken?: string | null;
  createdAt: number;
  busy: boolean;
  undo: DeckUndo;
};

export type InlineButton = { text: string; callback_data?: string; url?: string };
export type InlineKeyboard = { inline_keyboard: InlineButton[][] };

export type DeckStore = {
  create(fields?: { chatId?: number | string | null; msgId?: number | null; cards?: DeckCard[]; bulkCount?: number; bulkToken?: string | null }): EmailDeck;
  put(deck: EmailDeck): EmailDeck;
  get(deckId: string): EmailDeck | null;
  delete(deckId: string): boolean;
  sweep(): number;
  size(): number;
};

export const DECK_TTL_MS: number;
export const DECK_MAX: number;
export function escapeTgHtml(value: unknown): string;
export function isGmailUrl(url: unknown): boolean;
export function createDeckStore(options?: { ttlMs?: number; maxDecks?: number; now?: () => number }): DeckStore;
export function resolveEmailDeck(
  store: DeckStore,
  target: { deckId: string; chatId: number | string | null; msgId: number | null }
): { ok: true; deck: EmailDeck } | { ok: false; reason: 'expired' | 'stale' };
export function parseEmailDeckCallback(data: unknown):
  | { kind: 'open' }
  | { kind: 'op'; deckId: string; op: 'n' | 'p' | 'a' | 'd' | 'r' | 's' | 'f' | 'x' | 'u' | 'z' }
  | null;
export function currentCard(deck: EmailDeck): DeckCard | null;
export function moveDeck(deck: EmailDeck, step: number): EmailDeck;
export function removeCurrentCard(deck: EmailDeck, action: 'archive' | 'trash'): DeckCard | null;
export function restoreUndo(deck: EmailDeck): DeckCard | null;
export function deckFieldsFromCards(cards: unknown): { cards: DeckCard[]; bulkCount: number };
export function renderEmailCardHtml(deck: EmailDeck, options?: { closed?: boolean; notice?: string }): string;
export function renderEmailCardPlain(deck: EmailDeck, options?: { closed?: boolean; notice?: string }): string;
export function buildEmailCardKeyboard(
  deck: EmailDeck,
  options?: { bulkCount?: number; closed?: boolean; leadRows?: InlineButton[][] }
): InlineKeyboard;
