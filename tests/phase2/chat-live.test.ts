import { describe, expect, it } from 'vitest';
import { replyInProgress } from '../../apps/health-web/src/conversation-runtime.js';
import { toolGuide } from '../../apps/health-web/src/tool-registry.js';

describe('live chat plan', () => {
  it('puts the drawing instruction ahead of the lookup for a table that already exists', () => {
    const guide = toolGuide();
      expect(guide).toContain('tracker.propose is always the row tool');
      expect(guide).not.toContain('web.read if the short text is not enough, then page.insight');
  });

  it('reads a reply as it is written and ignores a tool call', () => {
    expect(replyInProgress('{"action":"final","reply":"Hel')).toBe('Hel');
    expect(replyInProgress('{"action":"final","reply":"A \\"quote\\""}')).toBe('A "quote"');
    expect(replyInProgress('{"action":"tools","calls":[{"tool":"page.insight"}]}')).toBeUndefined();
  });
});
