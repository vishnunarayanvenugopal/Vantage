import { describe, expect, it } from 'vitest';
import { plainLanguageReply } from '../apps/health-web/src/conversation-runtime.js';
import { matchStoredName, namesMatch } from '../apps/health-web/src/trackers.js';

describe('foundational chat accuracy & stored-row fuzzy matching', () => {
  it('matches common keyboard typos, transpositions, plurals, and compound words without false positives', () => {
    expect(namesMatch('reversatrol', 'resveratrol')).toBe(true);
    expect(namesMatch('sumdlower seed', 'sunflower seeds')).toBe(true);
    expect(namesMatch('chiaseed', 'chia seeds')).toBe(true);
    expect(namesMatch('oliveoil', 'olive oil')).toBe(true);
    expect(namesMatch('peanutbutter', 'peanut butter')).toBe(true);
    expect(namesMatch('almonds', 'almond')).toBe(true);
    expect(namesMatch('blueberries', 'blueberry')).toBe(true);
    expect(namesMatch('egg', 'whole egg')).toBe(true);

    // Must never falsely collapse distinct items
    expect(namesMatch('egg', 'egg white')).toBe(false);
    expect(namesMatch('brown bread', 'white bread')).toBe(false);
    expect(namesMatch('lemon', 'melon')).toBe(false);
    expect(namesMatch('apple', 'maple')).toBe(false);

    const stored = [
      { label: 'resveratrol', qty: 1 },
      { label: 'sunflower seeds', qty: 1 },
      { label: 'chia seeds', qty: 1 }
    ];
    expect(matchStoredName('reversatrol', stored, 'label')).toEqual({
      kind: 'same',
      values: { label: 'resveratrol', qty: 1 }
    });
  });

  it('quarantines internal LLM tool-retry instructions from user-facing replies', () => {
    const leaked =
      '“lemon” is an existing name entry, not a unit. Split “glutathione” and “lemon” into separate objects in rows:[...] (using 1 and count when no quantity was stated) and call tracker.propose again so every item is saved.\nI was not sure about one item, so I did not save it. Ask the person to say that item again as: name, amount, unit.';
    const cleaned = plainLanguageReply(leaked);
    expect(cleaned).not.toContain('rows:[...]');
    expect(cleaned).not.toContain('tracker.propose');
    expect(cleaned).not.toContain('Ask the person');
    expect(cleaned).toContain('Please share that item again with its amount and unit.');
  });
});
