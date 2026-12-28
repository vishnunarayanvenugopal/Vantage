import { randomUUID } from 'node:crypto';

/**
 * Core event bus. In-process today, and shaped so a later outbox table can persist the same records.
 * Events are plain JSON: an id, a type, a time and a payload. Code knows the event types. Data never names one.
 * Subscribers are notified in the order they subscribed. A subscriber that throws is logged and does not stop the others.
 */

export const CORE_EVENT_TYPES = [
  'entry.created',
  'entry.updated',
  'goal.crossed',
  'watchdog.due',
  'brief.ready',
  'backup.done'
] as const;

export type CoreEventType = (typeof CORE_EVENT_TYPES)[number];

export type CoreEvent = {
  id: string;
  type: CoreEventType;
  /** ISO 8601 time the event was emitted. */
  at: string;
  /** JSON-serialisable detail. The emitter decides its shape; the bus never reads it. */
  payload: Record<string, unknown>;
};

export type CoreEventHandler = (event: CoreEvent) => void;

/** How many recent events the in-process ring buffer keeps. */
export const CORE_EVENT_BUFFER_SIZE = 100;

const handlers = new Map<CoreEventType, CoreEventHandler[]>();
const recent: CoreEvent[] = [];

/** Record an event, keep it in the ring buffer, and notify its subscribers. Returns the event. */
export function emitCoreEvent(type: CoreEventType, payload: Record<string, unknown> = {}): CoreEvent {
  const event: CoreEvent = { id: randomUUID(), type, at: new Date().toISOString(), payload };
  recent.push(event);
  if (recent.length > CORE_EVENT_BUFFER_SIZE) recent.splice(0, recent.length - CORE_EVENT_BUFFER_SIZE);
  for (const handler of [...(handlers.get(type) ?? [])]) {
    try {
      handler(event);
    } catch (error) {
      console.error(`core event handler failed for ${type}:`, error);
    }
  }
  return event;
}

/** Subscribe to one event type. Returns the function that removes this subscription. */
export function onCoreEvent(type: CoreEventType, handler: CoreEventHandler): () => void {
  const list = handlers.get(type) ?? [];
  list.push(handler);
  handlers.set(type, list);
  return () => {
    const current = handlers.get(type);
    if (!current) return;
    const index = current.indexOf(handler);
    if (index >= 0) current.splice(index, 1);
    if (current.length === 0) handlers.delete(type);
  };
}

/** The most recent events, oldest first, at most CORE_EVENT_BUFFER_SIZE of them. Returns a copy. */
export function listRecentCoreEvents(): CoreEvent[] {
  return [...recent];
}

/** Clear the ring buffer and every subscription. For tests and process restarts only. */
export function resetCoreEvents(): void {
  recent.length = 0;
  handlers.clear();
}
