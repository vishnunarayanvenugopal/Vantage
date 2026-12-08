import { expect, it } from 'vitest';
import { DEFAULT_CONVERSATIONS_DIR, loadConversationCases } from './cases.js';

it('loads the 11 conversation files and 421 cases', () => {
  const loaded = loadConversationCases(DEFAULT_CONVERSATIONS_DIR);
  expect(loaded.files.map(file => [file.file, file.cases.length])).toEqual([
    ['01-replays-of-your-chats.md', 33],
    ['02-food.md', 58],
    ['03-weight.md', 32],
    ['04-trackers-and-supplements.md', 50],
    ['05-pages-and-pictures.md', 66],
    ['06-yes-no-and-corrections.md', 40],
    ['07-looking-things-up.md', 26],
    ['08-remembering.md', 20],
    ['09-voice.md', 32],
    ['10-when-things-go-wrong.md', 40],
    ['11-money-career-and-chat-review.md', 24]
  ]);
  expect(loaded.files).toHaveLength(11);
  expect(loaded.files.reduce((sum, file) => sum + file.cases.length, 0)).toBe(421);
});
