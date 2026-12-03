import type { WakeupInboxRecord, WakeupStore } from './wakeup-store';

export type WakeupDispatchOutcome =
  | { status: 'delivered' }
  | { status: 'deferred'; retryDelayMs?: number; reason?: string }
  | { status: 'dropped_revoked'; reason?: string }
  | { status: 'failed'; error: string };

export interface WakeupDispatcherOptions {
  store: WakeupStore;
  isOperational: () => boolean;
  isSessionBlocked: (sessionKey: string) => boolean;
  dispatchRecord: (record: WakeupInboxRecord) => Promise<WakeupDispatchOutcome>;
  defaultDeferRetryMs?: number;
  onError?: (error: unknown) => void;
  /** Called after an inbox record settles to a terminal status (delivered / failed / dropped_revoked). */
  onRecordSettled?: (record: WakeupInboxRecord) => void | Promise<void>;
}

const DEFAULT_DEFER_RETRY_MS = 5_000;

/**
 * Coordinates serialized, bounded external wakeup dispatch per sessionKey.
 *
 * Guarantees:
 * - At most one active dispatch per sessionKey at any time.
 * - Never dispatches while stopped or not operational.
 * - Re-arms a single unref'd retry timer when records are deferred (e.g. session busy or paused).
 * - Supports bounded idle drain on shutdown.
 */
export class WakeupDispatcher {
  private readonly store: WakeupStore;
  private readonly isOperational: () => boolean;
  private readonly isSessionBlocked: (sessionKey: string) => boolean;
  private readonly dispatchRecord: (record: WakeupInboxRecord) => Promise<WakeupDispatchOutcome>;
  private readonly defaultDeferRetryMs: number;
  private readonly onError?: (error: unknown) => void;
  private readonly onRecordSettled?: (record: WakeupInboxRecord) => void | Promise<void>;

  private stopped = false;
  private readonly activeDrains = new Map<string, Promise<void>>();
  private readonly pendingReschedule = new Set<string>();
  private readonly immediateReadySessions = new Set<string>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: WakeupDispatcherOptions) {
    this.store = options.store;
    this.isOperational = options.isOperational;
    this.isSessionBlocked = options.isSessionBlocked;
    this.dispatchRecord = options.dispatchRecord;
    this.defaultDeferRetryMs = Math.max(50, options.defaultDeferRetryMs ?? DEFAULT_DEFER_RETRY_MS);
    this.onError = options.onError;
    this.onRecordSettled = options.onRecordSettled;
  }

  stop(): void {
    this.stopped = true;
    this.pendingReschedule.clear();
    this.immediateReadySessions.clear();
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  isActive(): boolean {
    return this.activeDrains.size > 0;
  }

  /**
   * Called when a session transitions back to idle (e.g. a human turn or `/resume`
   * finishes) so a deferred head-of-line wakeup can run immediately instead of
   * waiting for the remainder of its exponential backoff timer.
   */
  notifySessionReady(sessionKey: string): void {
    const key = String(sessionKey || '').trim();
    if (!key || this.stopped || !this.isOperational()) return;
    if (!this.store.hasActionableInboxForSession(key)) return;
    this.immediateReadySessions.add(key);
    this.scheduleSession(key);
  }

  scheduleSession(sessionKey: string): void {
    const key = String(sessionKey || '').trim();
    if (!key || this.stopped || !this.isOperational()) return;

    if (this.activeDrains.has(key)) {
      this.pendingReschedule.add(key);
      return;
    }

    const drain = this.drainSession(key)
      .catch(error => {
        this.onError?.(error);
      })
      .finally(() => {
        this.activeDrains.delete(key);
        const shouldRetry = this.pendingReschedule.delete(key);
        if (shouldRetry && !this.stopped && this.isOperational()) {
          this.scheduleSession(key);
        } else if (!this.stopped) {
          this.armRetryTimer();
        }
      });

    this.activeDrains.set(key, drain);
  }

  scheduleAllReady(): void {
    if (this.stopped || !this.isOperational()) return;
    const sessions = this.store.listSessionsWithReadyInbox();
    for (const sessionKey of sessions) {
      this.scheduleSession(sessionKey);
    }
    this.armRetryTimer();
  }

  async waitForIdle(timeoutMs = 2000): Promise<void> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.activeDrains.size > 0 && Date.now() < deadline) {
      const remaining = Math.max(10, deadline - Date.now());
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(Array.from(this.activeDrains.values())),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, remaining);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
  }

  private armRetryTimer(): void {
    if (this.stopped) return;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const nextRetryAt = this.store.getNextDeferredRetryAt();
    if (nextRetryAt === null) return;
    // Add a small 5ms cushion so timer wakeups do not fire 1ms before nextAttemptAt.
    const delay = Math.max(25, nextRetryAt - Date.now() + 5);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped) {
        this.scheduleAllReady();
      }
    }, delay);
    this.retryTimer.unref?.();
  }

  private async drainSession(sessionKey: string): Promise<void> {
    while (!this.stopped && this.isOperational()) {
      if (this.isSessionBlocked(sessionKey)) {
        break;
      }
      const ignoreBackoff = this.immediateReadySessions.delete(sessionKey);
      const record = await this.store.claimNextReadyForSession(sessionKey, Date.now(), { ignoreBackoff });
      if (!record) {
        break;
      }

      let outcome: WakeupDispatchOutcome;
      try {
        outcome = await this.dispatchRecord(record);
      } catch (error: any) {
        outcome = {
          status: 'failed',
          error: error?.message || String(error),
        };
      }

      let settled: WakeupInboxRecord | undefined;
      switch (outcome.status) {
        case 'delivered':
          settled = await this.store.markDelivered(record.id);
          await this.notifyIfSettled(settled);
          continue;
        case 'deferred':
          settled = await this.store.markDeferred(
            record.id,
            outcome.retryDelayMs ?? this.defaultDeferRetryMs,
            outcome.reason,
          );
          await this.notifyIfSettled(settled);
          return;
        case 'dropped_revoked':
          settled = await this.store.markDroppedRevoked(record.id, outcome.reason);
          await this.notifyIfSettled(settled);
          continue;
        case 'failed':
          settled = await this.store.markFailed(record.id, outcome.error);
          await this.notifyIfSettled(settled);
          continue;
      }
    }
  }

  private async notifyIfSettled(record: WakeupInboxRecord | undefined): Promise<void> {
    if (!record || !this.onRecordSettled) return;
    if (record.status !== 'delivered' && record.status !== 'failed' && record.status !== 'dropped_revoked') {
      return;
    }
    try {
      await this.onRecordSettled(record);
    } catch (error) {
      this.onError?.(error);
    }
  }
}
