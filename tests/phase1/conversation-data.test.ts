import { describe, expect, it } from 'vitest';
import { readConversationData } from '../../apps/health-web/public/personal-conversation-data.js';

describe('personal conversation data reads', () => {
  it('answers today weight from the owner-scoped history window', async () => {
    const answer = await readConversationData('Tell me today\'s weight; is it already logged?', {
      today: '2026-11-24', zone: 'Asia/Kolkata', api: async path => {
        expect(path).toContain('/api/personal/weight-history');
        return { entries: [
          { localDate: '2026-11-24', occurredAt: '2026-11-24T04:00:00Z', weightKg: 86.5 },
          { localDate: '2026-11-23', occurredAt: '2026-11-23T04:00:00Z', weightKg: 86.8 }
        ] };
      }
    });
    expect(answer).toBe('Yes — today’s recorded weight is 86.5 kg.');
  });
});
