import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type DeckCard,
  buildEmailCardKeyboard,
  createDeckStore,
  currentCard,
  deckFieldsFromCards,
  escapeTgHtml,
  isGmailUrl,
  moveDeck,
  parseEmailDeckCallback,
  removeCurrentCard,
  renderEmailCardHtml,
  renderEmailCardPlain,
  resolveEmailDeck,
  restoreUndo
} from '../tooling/telegram-adapter/email-deck.mjs';

// Neutral fixtures: no subject, no real person, no real address.
function card(id: string, overrides: Partial<DeckCard> = {}): DeckCard {
  return {
    id,
    threadId: `thread-${id}`,
    sender: 'Sender One',
    senderAddress: 'one@example.test',
    subject: `Subject ${id}`,
    receivedAt: '2026-12-31T09:00:00.000Z',
    relative: '2h ago',
    badge: 'unread',
    bulk: false,
    hasAttachment: false,
    summary: `Summary for ${id}.`,
    gmailUrl: `https://mail.google.com/mail/u/0/#inbox/${id}`,
    ...overrides
  };
}

function deckOf(cards: DeckCard[], extra: { bulkToken?: string } = {}) {
  const store = createDeckStore({ now: () => 1_000 });
  const deck = store.create({ chatId: 1, msgId: 42, ...deckFieldsFromCards(cards), ...extra });
  return { store, deck };
}

function callbacksOf(keyboard: { inline_keyboard: Array<Array<{ callback_data?: string; url?: string; text: string }>> }) {
  return keyboard.inline_keyboard.flat().map(button => button.callback_data ?? '').filter(Boolean);
}

function buttonTexts(keyboard: { inline_keyboard: Array<Array<{ text: string }>> }) {
  return keyboard.inline_keyboard.flat().map(button => button.text);
}

describe('callback data', () => {
  it('keeps every generated callback_data at 64 bytes or less, including the bulk row and undo', () => {
    const { deck } = deckOf([card('a', { bulk: true }), card('b', { bulk: true })], { bulkToken: 'abcdefgh' });
    deck.undo = { id: 'z', action: 'trash', card: card('z'), index: 0 };
    for (const i of [0, 1]) {
      deck.i = i;
      for (const data of callbacksOf(buildEmailCardKeyboard(deck))) {
        expect(new TextEncoder().encode(data).length).toBeLessThanOrEqual(64);
      }
    }
    deck.i = 0;
    expect(callbacksOf(buildEmailCardKeyboard(deck, { bulkCount: 2 }))).toContain('emailarchive:abcdefgh');
  });

  it('parses the open tap and every operation, and rejects anything else', () => {
    expect(parseEmailDeckCallback('em:open')).toEqual({ kind: 'open' });
    expect(parseEmailDeckCallback('em:a1b2c3:n')).toEqual({ kind: 'op', deckId: 'a1b2c3', op: 'n' });
    for (const op of ['p', 'a', 'd', 'r', 's', 'f', 'x', 'u', 'z']) {
      expect(parseEmailDeckCallback(`em:a1b2c3:${op}`)).toMatchObject({ kind: 'op', op });
    }
    expect(parseEmailDeckCallback('em:a1b2c3:q')).toBeNull();
    expect(parseEmailDeckCallback('em:toolong1:n')).toBeNull();
    expect(parseEmailDeckCallback('emailarchive:abcdefgh')).toBeNull();
    expect(parseEmailDeckCallback('')).toBeNull();
  });
});

describe('navigation buttons', () => {
  it('hides Prev on the first card and Next on the last', () => {
    const { deck } = deckOf([card('a'), card('b'), card('c')]);
    expect(buttonTexts(buildEmailCardKeyboard(deck))).not.toContain('⬅️ Prev');
    expect(buttonTexts(buildEmailCardKeyboard(deck))).toContain('Next ➡️');
    moveDeck(deck, 2);
    expect(buttonTexts(buildEmailCardKeyboard(deck))).toContain('⬅️ Prev');
    expect(buttonTexts(buildEmailCardKeyboard(deck))).not.toContain('Next ➡️');
    expect(buttonTexts(buildEmailCardKeyboard(deck))).toContain('3 / 3');
  });

  it('shows the bulk row on the first card only, and only when there are bulk cards', () => {
    const { deck } = deckOf([card('a', { bulk: true }), card('b')], { bulkToken: 'tokenabc' });
    expect(callbacksOf(buildEmailCardKeyboard(deck))).toContain('emailarchive:tokenabc');
    moveDeck(deck, 1);
    expect(callbacksOf(buildEmailCardKeyboard(deck))).not.toContain('emailarchive:tokenabc');
    moveDeck(deck, -1);
    expect(callbacksOf(buildEmailCardKeyboard(deck, { bulkCount: 0 }))).not.toContain('emailarchive:tokenabc');
  });
});

describe('archive, undo and the inbox-zero view', () => {
  it('shows inbox zero when the last card is archived', () => {
    const { deck } = deckOf([card('only')]);
    removeCurrentCard(deck, 'archive');
    const html = renderEmailCardHtml(deck);
    expect(html).toContain('🎉 <b>Inbox zero for this batch!</b>');
    expect(html).toContain('📥 Archived. Tap Undo to restore.');
    expect(callbacksOf(buildEmailCardKeyboard(deck))).toEqual(expect.arrayContaining([`em:${deck.deckId}:u`, `em:${deck.deckId}:f`, `em:${deck.deckId}:x`]));
  });

  it('keeps the index in range after removing the last card', () => {
    const { deck } = deckOf([card('a'), card('b'), card('c')]);
    moveDeck(deck, 2);
    removeCurrentCard(deck, 'trash');
    expect(deck.i).toBe(1);
    expect(currentCard(deck)?.id).toBe('b');
    expect(renderEmailCardHtml(deck)).toContain('Card 2 of 2');
  });

  it('restores the card to its old place and clears the undo', () => {
    const { deck } = deckOf([card('a'), card('b'), card('c')]);
    moveDeck(deck, 1);
    removeCurrentCard(deck, 'archive');
    expect(deck.cards.map(c => c.id)).toEqual(['a', 'c']);
    expect(deck.undo).toMatchObject({ id: 'b', action: 'archive', index: 1 });

    restoreUndo(deck);
    expect(deck.cards.map(c => c.id)).toEqual(['a', 'b', 'c']);
    expect(currentCard(deck)?.id).toBe('b');
    expect(deck.undo).toBeNull();
    expect(renderEmailCardHtml(deck)).not.toContain('Archived');
  });

  it('never shows a restored card twice', () => {
    const { deck } = deckOf([card('a'), card('b')]);
    removeCurrentCard(deck, 'archive');
    deck.cards.push(card('a'));
    restoreUndo(deck);
    expect(deck.cards.map(c => c.id)).toEqual(['b', 'a']);
    expect(currentCard(deck)?.id).toBe('a');
  });
});

describe('the store: expiry, cap and stale buttons', () => {
  it('treats an unknown or expired deck as expired', () => {
    let clock = 0;
    const store = createDeckStore({ ttlMs: 1_000, now: () => clock });
    const deck = store.create({ chatId: 7, msgId: 9, cards: [card('a')] });
    expect(resolveEmailDeck(store, { deckId: 'nothere', chatId: 7, msgId: 9 })).toEqual({ ok: false, reason: 'expired' });
    expect(resolveEmailDeck(store, { deckId: deck.deckId, chatId: 7, msgId: 9 })).toMatchObject({ ok: true });
    clock = 1_001;
    expect(resolveEmailDeck(store, { deckId: deck.deckId, chatId: 7, msgId: 9 })).toEqual({ ok: false, reason: 'expired' });
  });

  it('refuses a button from another chat or from an older message', () => {
    const store = createDeckStore({ now: () => 0 });
    const deck = store.create({ chatId: 7, msgId: 9, cards: [card('a')] });
    expect(resolveEmailDeck(store, { deckId: deck.deckId, chatId: 8, msgId: 9 })).toEqual({ ok: false, reason: 'stale' });
    expect(resolveEmailDeck(store, { deckId: deck.deckId, chatId: 7, msgId: 10 })).toEqual({ ok: false, reason: 'stale' });
  });

  it('expires decks on ttl and drops the oldest past the cap', () => {
    let clock = 0;
    const store = createDeckStore({ ttlMs: 100, maxDecks: 3, now: () => clock });
    const first = store.create({ chatId: 1, msgId: 1, cards: [] });
    clock = 10;
    const second = store.create({ chatId: 1, msgId: 2, cards: [] });
    const third = store.create({ chatId: 1, msgId: 3, cards: [] });
    const fourth = store.create({ chatId: 1, msgId: 4, cards: [] });
    expect(store.size()).toBe(3);
    expect(store.get(first.deckId)).toBeNull();
    expect([second, third, fourth].every(deck => store.get(deck.deckId) !== null)).toBe(true);

    clock = 200;
    const fifth = store.create({ chatId: 1, msgId: 5, cards: [] });
    expect(store.size()).toBe(1);
    expect(store.get(fifth.deckId)).toBe(fifth);
    expect(store.sweep()).toBe(0);
  });

  it('creates ids of six lowercase hex characters', () => {
    const store = createDeckStore();
    const deck = store.create({ chatId: 1, msgId: 1, cards: [] });
    expect(deck.deckId).toMatch(/^[0-9a-f]{6}$/);
  });
});

describe('rendering', () => {
  it('escapes email text so markup in a subject is shown as text', () => {
    const { deck } = deckOf([card('a', { subject: '<b>evil</b>', sender: '<i>x</i> & "y"', summary: '<a href="x">bad</a>' })]);
    const html = renderEmailCardHtml(deck);
    expect(html).toContain('&lt;b&gt;evil&lt;/b&gt;');
    expect(html).toContain('&lt;i&gt;x&lt;/i&gt; &amp; &quot;y&quot;');
    expect(html).not.toContain('<b>evil</b>');
    expect(html).not.toContain('<a href');
    expect(escapeTgHtml('a & <b> "c"')).toBe('a &amp; &lt;b&gt; &quot;c&quot;');
  });

  it('renders the plain fallback with no tags', () => {
    const { deck } = deckOf([card('a', { subject: '<b>evil</b>' })]);
    const plain = renderEmailCardPlain(deck);
    expect(plain).toContain('<b>evil</b>');
    expect(plain).not.toContain('&lt;');
    expect(plain).toContain('Card 1 of 1');
  });

  it('renders the closed view and the card counter', () => {
    const { deck } = deckOf([card('a')]);
    expect(renderEmailCardHtml(deck, { closed: true })).toBe('📪 Inbox view closed.');
    expect(buildEmailCardKeyboard(deck, { closed: true })).toEqual({ inline_keyboard: [] });
    expect(renderEmailCardHtml(deck)).toContain('📬 <b>Card 1 of 1</b> · 🔵 Unread');
  });

  it('puts the Open in Gmail button only on a Gmail web address', () => {
    const good = deckOf([card('a')]).deck;
    expect(buttonTexts(buildEmailCardKeyboard(good))).toContain('🌐 Open in Gmail');

    for (const gmailUrl of ['https://evil.example/mail', 'http://mail.google.com/mail/u/0/', 'https://mail.google.com.evil.example/', '']) {
      const deck = deckOf([card('a', { gmailUrl })]).deck;
      expect(buttonTexts(buildEmailCardKeyboard(deck))).not.toContain('🌐 Open in Gmail');
    }
    expect(isGmailUrl('https://mail.google.com/mail/u/0/#inbox/x')).toBe(true);
    expect(isGmailUrl('https://mail.google.com.evil.example/')).toBe(false);
  });
});

describe('the web panel', () => {
  const script = readFileSync(join(import.meta.dirname, '..', 'apps', 'health-web', 'public', 'email-deck.js'), 'utf8');

  it('builds every node without an HTML string sink', () => {
    expect(script).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    expect(script).toContain('createElement');
  });

  it('links to Gmail only on a Gmail web address, in a new tab without opener access', () => {
    expect(script).toContain("card.gmailUrl.startsWith('https://mail.google.com/')");
    expect(script).toMatch(/target: '_blank', rel: 'noopener'/);
  });

  it('offers the reconnect link with the redirect flag', () => {
    expect(script).toContain('/api/v1/email-sync/oauth/start?redirect=1');
  });
});
