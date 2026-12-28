import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_EVENT_BUFFER_SIZE, CORE_EVENT_TYPES, emitCoreEvent, listRecentCoreEvents, onCoreEvent, resetCoreEvents
} from '../packages/vantage-core/src/core-events.js';

beforeEach(() => {
  resetCoreEvents();
  vi.restoreAllMocks();
});

describe('core event bus', () => {
  it('names the six event types and nothing else', () => {
    expect([...CORE_EVENT_TYPES]).toEqual(['entry.created', 'entry.updated', 'goal.crossed', 'watchdog.due', 'brief.ready', 'backup.done']);
  });

  it('emits an event with an id, a type, an ISO time and the payload it was given', () => {
    const event = emitCoreEvent('entry.created', { table: 'shelf_1', row: 'row_9' });
    expect(event.type).toBe('entry.created');
    expect(event.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Date(event.at).toISOString()).toBe(event.at);
    expect(event.payload).toEqual({ table: 'shelf_1', row: 'row_9' });
    expect(JSON.parse(JSON.stringify(event))).toEqual(event);
  });

  it('notifies a subscriber of its type, and only of its type', () => {
    const seen: string[] = [];
    onCoreEvent('goal.crossed', event => seen.push(event.id));
    emitCoreEvent('entry.created');
    const crossed = emitCoreEvent('goal.crossed');
    expect(seen).toEqual([crossed.id]);
  });

  it('calls subscribers in the order they subscribed', () => {
    const order: string[] = [];
    onCoreEvent('brief.ready', () => order.push('first'));
    onCoreEvent('brief.ready', () => order.push('second'));
    emitCoreEvent('brief.ready');
    expect(order).toEqual(['first', 'second']);
  });

  it('stops notifying after unsubscribe, and leaves other subscribers in place', () => {
    const removed = vi.fn();
    const kept = vi.fn();
    const stop = onCoreEvent('backup.done', removed);
    onCoreEvent('backup.done', kept);
    emitCoreEvent('backup.done');
    stop();
    emitCoreEvent('backup.done');
    expect(removed).toHaveBeenCalledTimes(1);
    expect(kept).toHaveBeenCalledTimes(2);
  });

  it('unsubscribe is safe to call twice', () => {
    const handler = vi.fn();
    const stop = onCoreEvent('watchdog.due', handler);
    stop();
    stop();
    emitCoreEvent('watchdog.due');
    expect(handler).not.toHaveBeenCalled();
  });

  it('keeps notifying the other subscribers when one throws, and logs the failure', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const after = vi.fn();
    onCoreEvent('entry.updated', () => { throw new Error('boom'); });
    onCoreEvent('entry.updated', after);
    expect(() => emitCoreEvent('entry.updated')).not.toThrow();
    expect(after).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it('keeps the most recent 100 events in a ring buffer, oldest first', () => {
    expect(CORE_EVENT_BUFFER_SIZE).toBe(100);
    const ids: string[] = [];
    for (let i = 0; i < 150; i += 1) ids.push(emitCoreEvent('entry.created', { n: i }).id);
    const recent = listRecentCoreEvents();
    expect(recent).toHaveLength(100);
    expect(recent.map(event => event.id)).toEqual(ids.slice(50));
    expect(recent[0]!.payload).toEqual({ n: 50 });
    expect(recent[99]!.payload).toEqual({ n: 149 });
  });

  it('returns a copy of the buffer, so a caller cannot change it', () => {
    emitCoreEvent('entry.created');
    listRecentCoreEvents().length = 0;
    expect(listRecentCoreEvents()).toHaveLength(1);
  });
});
