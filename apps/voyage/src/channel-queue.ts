import { VoyageError } from './voyage-store.js';

/**
 * In-memory queues for channel adapters, one pair per channel: messages in from a person, and messages out to
 * the adapter. Nothing here is saved to disk, so a restart empties the queues. The audit log keeps a record of
 * each inbound message without its text. Each direction is bounded, and a full queue refuses new messages
 * rather than dropping old ones.
 */

export const MAX_QUEUED_PER_DIRECTION = 200;

export interface ChannelAttachment {
  name: string;
  type: string;
  size?: number | undefined;
}

export interface QueuedMessage {
  id: string;
  channelId: string;
  userId?: string | undefined;
  text: string;
  attachments: ChannelAttachment[];
  at: string;
}

export class ChannelQueue {
  private readonly inbound = new Map<string, QueuedMessage[]>();
  private readonly outbound = new Map<string, QueuedMessage[]>();

  /** Refuses with 503 when the inbound queue of this channel is full. Call before recording the message. */
  assertRoom(direction: 'inbound' | 'outbound', channelId: string): void {
    if (this.queueFor(direction, channelId).length >= MAX_QUEUED_PER_DIRECTION) {
      throw new VoyageError(503, 'channel queue is full; try again later');
    }
  }

  pushInbound(message: QueuedMessage): void {
    this.assertRoom('inbound', message.channelId);
    this.queueFor('inbound', message.channelId).push(message);
  }

  enqueueOutbound(channelId: string, message: { id: string; text: string; attachments?: ChannelAttachment[] | undefined; at: string }): void {
    this.assertRoom('outbound', channelId);
    this.queueFor('outbound', channelId).push({
      id: message.id,
      channelId,
      text: message.text,
      attachments: message.attachments ?? [],
      at: message.at
    });
  }

  /** Returns the queued outbound messages for this channel and removes them, so an adapter never gets one twice. */
  drainOutbound(channelId: string): QueuedMessage[] {
    const messages = this.queueFor('outbound', channelId);
    this.outbound.delete(channelId);
    return messages;
  }

  inboundCount(channelId: string): number {
    return this.queueFor('inbound', channelId).length;
  }

  private queueFor(direction: 'inbound' | 'outbound', channelId: string): QueuedMessage[] {
    const map = direction === 'inbound' ? this.inbound : this.outbound;
    let queue = map.get(channelId);
    if (!queue) {
      queue = [];
      map.set(channelId, queue);
    }
    return queue;
  }
}
