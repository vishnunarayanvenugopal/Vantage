import {expect,it} from 'vitest';
import {contributionLabel} from '../fixtures/career-example.js';
it('independent Career fixture labels recorded outcomes',()=>{expect(contributionLabel(['synthetic outcome'])).toBe('1 outcomes recorded');expect(contributionLabel([])).toBe('No outcomes recorded');});
