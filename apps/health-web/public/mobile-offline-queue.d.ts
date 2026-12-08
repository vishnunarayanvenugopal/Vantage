export interface OfflineQueueItem {
  retryKey: string;
  path: string;
  method: string;
  body: Record<string, unknown>;
  createdAt: string;
}

export interface OfflineFlushResult {
  flushed: number;
  dropped: number;
  remaining: number;
  stoppedOffline: boolean;
  authRequired: boolean;
}

export interface OfflineSendResult {
  queued: boolean;
  retryKey: string;
  data: unknown;
}

export interface OfflineQueueOptions {
  scope?: string;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  fetchImpl?: typeof fetch;
  getAuthHeaders?: () => Record<string, string>;
  baseUrl?: string;
}

export interface OfflineQueue {
  key: string;
  list(): OfflineQueueItem[];
  size(): number;
  enqueue(input: { path: string; method?: string; body?: Record<string, unknown>; retryKey?: string; createdAt?: string }): OfflineQueueItem;
  remove(retryKey: string): boolean;
  clear(): void;
  flushQueue(): Promise<OfflineFlushResult>;
  sendOrQueue(input: { path: string; method?: string; body?: Record<string, unknown>; retryKey?: string }): Promise<OfflineSendResult>;
  bindOnlineListener(target?: { addEventListener?: (type: string, listener: () => void) => void; removeEventListener?: (type: string, listener: () => void) => void }): () => void;
}

export function queueStorageKey(scope?: string): string;
export function createOfflineQueue(options?: OfflineQueueOptions): OfflineQueue;
