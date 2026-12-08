import { describe, expect, it } from 'vitest';
import { allowedMcpUrl, builtinTools, toolGuide } from '../../apps/health-web/src/tool-registry.js';

describe('tool registry', () => {
  it('builds the model prompt from the tool list', () => {
    const previous = process.env.LIFE_OS_HOME;
    process.env.LIFE_OS_HOME = '/tmp/life-os-tool-guide-empty';
    try {
      const guide = toolGuide();
      for (const tool of builtinTools) expect(guide).toContain(tool.name);
      expect(guide).toContain('table.query');
      expect(guide).toContain('table.change');
      expect(guide).not.toContain('food.propose');
      expect(guide).not.toContain('weight.propose');
      expect(guide).toContain('tracker.propose');
      expect(guide).toContain('record.add');
      expect(guide).toContain('entry.propose');
      expect(guide).toContain('A choice field lists its allowed options after "one of:"');
      expect(guide).toContain('A choice field must use one of the options listed next to that field in the Tables list');
      expect(guide).toContain('Never tell the person a tool is missing, disconnected, or not connected');
      expect(guide).toContain('If today already has that named item and they are correcting numbers or the unit, call tracker.correct');
      expect(guide).toContain('page.insight');
      expect(guide.split('ui.heading@1').length - 1).toBe(0);
      expect(guide.split('\n').filter(line => line.trim() === 'entry.propose')).toEqual([]);
      expect(builtinTools.find(tool => tool.name === 'measure.link')?.risk).toBe('propose');
      expect(builtinTools.find(tool => tool.name === 'block.promote')?.risk).toBe('propose');
    } finally {
      if (previous === undefined) delete process.env.LIFE_OS_HOME;
      else process.env.LIFE_OS_HOME = previous;
    }
  });

  it('keeps external servers on this machine unless remote is explicitly allowed', () => {
    expect(allowedMcpUrl('http://127.0.0.1:9/mcp', {})).toBe(true);
    expect(allowedMcpUrl('https://example.com/mcp', {})).toBe(false);
    expect(allowedMcpUrl('https://example.com/mcp', { LIFE_OS_MCP_ALLOW_REMOTE: '1' })).toBe(true);
  });
});
