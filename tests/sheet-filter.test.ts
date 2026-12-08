import { expect, it } from 'vitest';
import { searchText } from '../apps/health-web/public/legos/format.js';

it('matches a stored day from a day-first or month-first fragment', () => {
  const text = searchText('2026-12-01');
  expect(text).toContain('01/12');
  expect(text).toContain('1/12/2026');
  expect(text).toContain('12/01');
  expect(text).toContain('2026-12-01');
  expect(searchText('2026-12')).toContain('12/2026');
});
