import type { WorkerRegistrationCheck } from './inference-receipt-check.js';
import type { WorkerPeriodAt } from './workers-client.js';

export const DEFAULT_WORKER_CACHE_MAX_ENTRIES = 512;
export const DEFAULT_WORKER_CACHE_TTL_MS = 60_000;
export const DEFAULT_WORKER_CACHE_NEGATIVE_TTL_MS = 10_000;
export const DEFAULT_WORKER_LOOKUP_TIMEOUT_MS = 2_500;
const NEGATIVE_CACHE_MAX_STALE_SECS = 60;

export interface WorkerPeriodReader {
  periodAt(worker: string, at: number): Promise<WorkerPeriodAt>;
}

export interface WorkerRegistrationCacheOptions {
  maxEntries?: number;
  ttlMs?: number;
  negativeTtlMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

interface CacheEntry {
  from: number;
  until: number;
  expiresAtMs: number;
  registration: WorkerRegistrationCheck;
}

export class WorkerRegistrationCache {
  private readonly _reader: WorkerPeriodReader;
  private readonly _maxEntries: number;
  private readonly _ttlMs: number;
  private readonly _negativeTtlMs: number;
  private readonly _timeoutMs: number;
  private readonly _now: () => number;
  private readonly _entries = new Map<string, CacheEntry>();
  private readonly _negativeEntries = new Map<string, number>();
  private readonly _inFlight = new Map<string, Promise<WorkerRegistrationCheck | null>>();
  private _generation = 0;

  constructor(reader: WorkerPeriodReader, options: WorkerRegistrationCacheOptions = {}) {
    const maxEntries = options.maxEntries ?? DEFAULT_WORKER_CACHE_MAX_ENTRIES;
    const ttlMs = options.ttlMs ?? DEFAULT_WORKER_CACHE_TTL_MS;
    const negativeTtlMs = options.negativeTtlMs ?? DEFAULT_WORKER_CACHE_NEGATIVE_TTL_MS;
    const timeoutMs = options.timeoutMs ?? DEFAULT_WORKER_LOOKUP_TIMEOUT_MS;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error(`Invalid maxEntries: ${maxEntries}`);
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new Error(`Invalid ttlMs: ${ttlMs}`);
    }
    if (!Number.isFinite(negativeTtlMs) || negativeTtlMs <= 0) {
      throw new Error(`Invalid negativeTtlMs: ${negativeTtlMs}`);
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error(`Invalid timeoutMs: ${timeoutMs}`);
    }
    this._reader = reader;
    this._maxEntries = maxEntries;
    this._ttlMs = ttlMs;
    this._negativeTtlMs = negativeTtlMs;
    this._timeoutMs = timeoutMs;
    this._now = options.now ?? Date.now;
  }

  get size(): number {
    return this._entries.size;
  }

  get negativeSize(): number {
    return this._negativeEntries.size;
  }

  clear(): void {
    this._generation += 1;
    this._entries.clear();
    this._negativeEntries.clear();
  }

  async lookup(worker: string, servedAt: number): Promise<WorkerRegistrationCheck | null> {
    const key = worker.toLowerCase();
    const nowMs = this._now();
    const cached = this._entries.get(key);
    if (cached) {
      if (nowMs >= cached.expiresAtMs) {
        this._entries.delete(key);
      } else if (servedAt >= cached.from && servedAt < cached.until) {
        this._entries.delete(key);
        this._entries.set(key, cached);
        return cached.registration;
      }
    }

    const negExpiresAtMs = this._negativeEntries.get(key);
    if (negExpiresAtMs !== undefined) {
      if (nowMs >= negExpiresAtMs) {
        this._negativeEntries.delete(key);
      } else {
        this._negativeEntries.delete(key);
        this._negativeEntries.set(key, negExpiresAtMs);
        return null;
      }
    }

    const flightKey = `${key}:${servedAt}`;
    const existing = this._inFlight.get(flightKey);
    if (existing) return existing;

    const generation = this._generation;
    const promise = this._lookupFresh(key, worker, servedAt, generation);
    this._inFlight.set(flightKey, promise);
    try {
      return await promise;
    } finally {
      if (this._inFlight.get(flightKey) === promise) {
        this._inFlight.delete(flightKey);
      }
    }
  }

  private async _lookupFresh(
    key: string,
    worker: string,
    servedAt: number,
    generation: number,
  ): Promise<WorkerRegistrationCheck | null> {
    const result = await this._readWithTimeout(worker, servedAt);
    if (!result) return null;

    const completedAtMs = this._now();
    if (!result.found) {
      if (generation !== this._generation) return null;
      // Only negative-cache current timestamps (within 60s of now) and never let a historical
      // timestamp before a cached positive period poison live lookups.
      const completedAtSecs = Math.floor(completedAtMs / 1000);
      const positive = this._entries.get(key);
      const isHistoricalBeforePositive = positive !== undefined && completedAtMs < positive.expiresAtMs && servedAt < positive.until;
      if (servedAt >= completedAtSecs - NEGATIVE_CACHE_MAX_STALE_SECS && !isHistoricalBeforePositive) {
        this._negativeEntries.delete(key);
        this._negativeEntries.set(key, completedAtMs + this._negativeTtlMs);
        while (this._negativeEntries.size > this._maxEntries) {
          const oldest = this._negativeEntries.keys().next().value;
          if (oldest === undefined) break;
          this._negativeEntries.delete(oldest);
        }
      }
      return null;
    }

    const registration: WorkerRegistrationCheck = {
      worker,
      operator: result.period.operator,
      level: result.period.level,
      trusted: result.trusted,
      verifier: result.period.verifier,
    };

    if (generation !== this._generation) return registration;

    this._negativeEntries.delete(key);
    const expiresAtMs = Math.min(completedAtMs + this._ttlMs, result.period.until * 1000);
    if (expiresAtMs > completedAtMs) {
      this._entries.delete(key);
      this._entries.set(key, {
        from: result.period.from,
        until: result.period.until,
        expiresAtMs,
        registration,
      });
      while (this._entries.size > this._maxEntries) {
        const oldest = this._entries.keys().next().value;
        if (oldest === undefined) break;
        this._entries.delete(oldest);
      }
    }

    return registration;
  }

  private async _readWithTimeout(worker: string, servedAt: number): Promise<WorkerPeriodAt | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const readPromise = Promise.resolve().then(() => this._reader.periodAt(worker, servedAt));
    readPromise.catch(() => undefined);
    try {
      const timeoutPromise = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), this._timeoutMs);
        if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof (timer as { unref?: unknown }).unref === 'function') {
          (timer as { unref: () => void }).unref();
        }
      });
      return await Promise.race([readPromise, timeoutPromise]);
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
