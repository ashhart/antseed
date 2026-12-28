import { afterEach, describe, expect, it, vi } from 'vitest';
import { ZeroHash, id } from 'ethers';
import {
  DEFAULT_WORKER_CACHE_MAX_ENTRIES,
  WorkerRegistrationCache,
  type WorkerPeriodReader,
} from './worker-registration-cache.js';
import type { WorkerPeriodAt } from './workers-client.js';

const OPERATOR = `0x${'11'.repeat(20)}`;
const VERIFIER = `0x${'22'.repeat(20)}`;
const WORKER = `0x${'33'.repeat(20)}`;

const makePeriodAt = (overrides: Partial<{
  found: boolean;
  trusted: boolean;
  operator: string;
  from: number;
  until: number;
  verifier: string;
  level: number;
}> = {}): WorkerPeriodAt => ({
  found: overrides.found ?? true,
  trusted: overrides.trusted ?? true,
  period: {
    operator: overrides.operator ?? OPERATOR,
    from: overrides.from ?? 1_800_000_000,
    until: overrides.until ?? 1_800_010_000,
    verifier: overrides.verifier ?? VERIFIER,
    level: overrides.level ?? 2,
    deviceClass: id('m4'),
    measurement: ZeroHash,
    deviceId: id('dev-1'),
  },
});

describe('WorkerRegistrationCache', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('caches found entries by case-insensitive worker key and hits within TTL and [from, until)', async () => {
    let nowMs = 1_800_000_500_000;
    const periodAt = vi.fn<WorkerPeriodReader['periodAt']>().mockResolvedValue(makePeriodAt());
    const cache = new WorkerRegistrationCache({ periodAt }, { now: () => nowMs, ttlMs: 60_000 });

    const first = await cache.lookup(WORKER.toUpperCase().replace('0X', '0x'), 1_800_000_500);
    expect(first).toEqual({
      worker: WORKER.toUpperCase().replace('0X', '0x'),
      operator: OPERATOR,
      level: 2,
      trusted: true,
      verifier: VERIFIER,
    });
    expect(periodAt).toHaveBeenCalledTimes(1);

    nowMs += 30_000;
    const second = await cache.lookup(WORKER.toLowerCase(), 1_800_000_530);
    expect(second).toEqual(first);
    expect(periodAt).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
  });

  it('re-queries after TTL expiry and caps TTL at period.until * 1000', async () => {
    let nowMs = 1_800_000_500_000;
    const periodAt = vi.fn<WorkerPeriodReader['periodAt']>()
      .mockResolvedValueOnce(makePeriodAt({ from: 1_800_000_000, until: 1_800_000_510 })) // expires in 10s (< 60s TTL)
      .mockResolvedValueOnce(makePeriodAt({ from: 1_800_000_000, until: 1_800_010_000, level: 3 }));
    const cache = new WorkerRegistrationCache({ periodAt }, { now: () => nowMs, ttlMs: 60_000 });

    expect((await cache.lookup(WORKER, 1_800_000_500))?.level).toBe(2);
    expect(periodAt).toHaveBeenCalledTimes(1);

    // 9s later: still before period.until * 1000.
    nowMs += 9_000;
    expect((await cache.lookup(WORKER, 1_800_000_509))?.level).toBe(2);
    expect(periodAt).toHaveBeenCalledTimes(1);

    // 10s after lookup: reached period.until * 1000, must re-query.
    nowMs += 1_000;
    expect((await cache.lookup(WORKER, 1_800_000_510))?.level).toBe(3);
    expect(periodAt).toHaveBeenCalledTimes(2);

    // Full 60s TTL expiry forces another re-query.
    nowMs += 60_000;
    periodAt.mockResolvedValueOnce(makePeriodAt({ from: 1_800_000_000, until: 1_800_010_000, level: 1 }));
    expect((await cache.lookup(WORKER, 1_800_000_570))?.level).toBe(1);
    expect(periodAt).toHaveBeenCalledTimes(3);
  });

  it('forces a fresh lookup when servedAt falls outside cached [from, until)', async () => {
    const nowMs = 1_800_002_000_000;
    const periodAt = vi.fn<WorkerPeriodReader['periodAt']>()
      .mockResolvedValueOnce(makePeriodAt({ from: 1_800_001_000, until: 1_800_005_000, level: 3 }))
      .mockResolvedValueOnce(makePeriodAt({ from: 1_800_000_000, until: 1_800_001_000, level: 2 }));
    const cache = new WorkerRegistrationCache({ periodAt }, { now: () => nowMs });

    expect((await cache.lookup(WORKER, 1_800_002_000))?.level).toBe(3);
    expect(periodAt).toHaveBeenCalledTimes(1);

    // Historical servedAt before current period's `from`: bypasses cache without clobbering active period.
    expect((await cache.lookup(WORKER, 1_800_000_500))?.level).toBe(2);
    expect(periodAt).toHaveBeenCalledTimes(2);

    // Current period is still cached because the historical period's `until * 1000` is in the past.
    expect((await cache.lookup(WORKER, 1_800_002_005))?.level).toBe(3);
    expect(periodAt).toHaveBeenCalledTimes(2);

    // servedAt === until is outside [from, until) and must miss cache.
    periodAt.mockResolvedValueOnce(makePeriodAt({ found: false }));
    expect(await cache.lookup(WORKER, 1_800_005_000)).toBeNull();
    expect(periodAt).toHaveBeenCalledTimes(3);
  });

  it('does not hang on timeout, clears timers, and never caches timeouts or RPC errors', async () => {
    vi.useFakeTimers();
    const nowMs = 1_800_000_500_000;
    vi.setSystemTime(nowMs);

    let rejectHung!: (err: Error) => void;
    const periodAt = vi.fn<WorkerPeriodReader['periodAt']>()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectHung = reject; }))
      .mockRejectedValueOnce(new Error('rpc 503'))
      .mockResolvedValueOnce(makePeriodAt());

    const cache = new WorkerRegistrationCache({ periodAt }, { timeoutMs: 2_500, now: () => nowMs });

    const timedOutPromise = cache.lookup(WORKER, 1_800_000_500);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(await timedOutPromise).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(cache.size).toBe(0);

    // Late rejection after timeout must not cause an unhandled rejection.
    rejectHung(new Error('late socket close'));
    await Promise.resolve();

    // RPC error returns null and is not cached, and clears its timer immediately.
    expect(await cache.lookup(WORKER, 1_800_000_500)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(cache.size).toBe(0);

    // Recovery succeeds on the next attempt and caches cleanly with zero lingering timers.
    expect((await cache.lookup(WORKER, 1_800_000_500))?.operator).toBe(OPERATOR);
    expect(vi.getTimerCount()).toBe(0);
    expect(cache.size).toBe(1);
    expect(periodAt).toHaveBeenCalledTimes(3);
  });

  it('evicts the least-recently-used entry past MAX_ENTRIES (512)', async () => {
    expect(DEFAULT_WORKER_CACHE_MAX_ENTRIES).toBe(512);
    const nowMs = 1_800_000_500_000;
    const periodAt = vi.fn<WorkerPeriodReader['periodAt']>().mockResolvedValue(makePeriodAt());
    const cache = new WorkerRegistrationCache({ periodAt }, { now: () => nowMs });

    const addr = (i: number): string => `0x${i.toString(16).padStart(40, '0')}`;
    for (let i = 1; i <= 512; i++) {
      await cache.lookup(addr(i), 1_800_000_500);
    }
    expect(cache.size).toBe(512);
    expect(periodAt).toHaveBeenCalledTimes(512);

    // Touch addr(1) so addr(2) becomes the least-recently-used entry.
    await cache.lookup(addr(1), 1_800_000_500);
    expect(periodAt).toHaveBeenCalledTimes(512);

    // Inserting entry 513 evicts addr(2), keeping addr(1).
    await cache.lookup(addr(513), 1_800_000_500);
    expect(cache.size).toBe(512);
    expect(periodAt).toHaveBeenCalledTimes(513);

    await cache.lookup(addr(1), 1_800_000_500);
    expect(periodAt).toHaveBeenCalledTimes(513);

    await cache.lookup(addr(2), 1_800_000_500);
    expect(periodAt).toHaveBeenCalledTimes(514);
  });

  it('rejects invalid cache options', () => {
    const reader: WorkerPeriodReader = { periodAt: async () => makePeriodAt() };
    expect(() => new WorkerRegistrationCache(reader, { maxEntries: 0 })).toThrow('Invalid maxEntries');
    expect(() => new WorkerRegistrationCache(reader, { ttlMs: 0 })).toThrow('Invalid ttlMs');
    expect(() => new WorkerRegistrationCache(reader, { negativeTtlMs: 0 })).toThrow('Invalid negativeTtlMs');
    expect(() => new WorkerRegistrationCache(reader, { timeoutMs: Number.NaN })).toThrow('Invalid timeoutMs');
  });

  it('negative-caches explicit found:false results without evicting positive entries and clears after TTL', async () => {
    let nowMs = 1_800_000_500_000;
    const addr = (i: number): string => `0x${i.toString(16).padStart(40, '0')}`;
    const knownWorker = addr(1);
    const missingWorker = addr(2);

    const periodAt = vi.fn<WorkerPeriodReader['periodAt']>(async (worker) => {
      if (worker.toLowerCase() === knownWorker) return makePeriodAt();
      return makePeriodAt({ found: false });
    });
    const cache = new WorkerRegistrationCache(
      { periodAt },
      { maxEntries: 4, ttlMs: 60_000, negativeTtlMs: 20_000, now: () => nowMs },
    );

    // Seed positive cache with knownWorker.
    expect((await cache.lookup(knownWorker, 1_800_000_500))?.operator).toBe(OPERATOR);
    expect(cache.size).toBe(1);
    expect(periodAt).toHaveBeenCalledTimes(1);

    // Explicit found:false is cached for negativeTtlMs even as servedAt advances.
    expect(await cache.lookup(missingWorker, 1_800_000_500)).toBeNull();
    expect(await cache.lookup(missingWorker, 1_800_000_505)).toBeNull();
    expect(periodAt).toHaveBeenCalledTimes(2);
    expect(cache.negativeSize).toBe(1);

    // Flood negative cache past maxEntries: negative map stays bounded and positive cache stays untouched.
    for (let i = 10; i < 20; i++) {
      expect(await cache.lookup(addr(i), 1_800_000_505)).toBeNull();
    }
    expect(cache.negativeSize).toBe(4);
    expect(cache.size).toBe(1);
    const callsBeforePositiveCheck = periodAt.mock.calls.length;
    expect((await cache.lookup(knownWorker, 1_800_000_506))?.operator).toBe(OPERATOR);
    expect(periodAt).toHaveBeenCalledTimes(callsBeforePositiveCheck);

    // After negativeTtlMs elapses, an unregistered worker is queried again and promoted if now registered.
    nowMs += 20_000;
    periodAt.mockResolvedValueOnce(makePeriodAt({ operator: OPERATOR, level: 3 }));
    expect((await cache.lookup(missingWorker, 1_800_000_520))?.level).toBe(3);
    expect(periodAt).toHaveBeenCalledTimes(callsBeforePositiveCheck + 1);
  });

  it('coalesces concurrent in-flight lookups for the same worker and servedAt', async () => {
    let resolveRpc!: (value: WorkerPeriodAt) => void;
    const periodAt = vi.fn<WorkerPeriodReader['periodAt']>().mockImplementation(
      () => new Promise<WorkerPeriodAt>((resolve) => { resolveRpc = resolve; }),
    );
    const cache = new WorkerRegistrationCache({ periodAt }, { now: () => 1_800_000_500_000 });

    const p1 = cache.lookup(WORKER, 1_800_000_500);
    const p2 = cache.lookup(WORKER.toUpperCase().replace('0X', '0x'), 1_800_000_500);
    await vi.waitFor(() => expect(periodAt).toHaveBeenCalledTimes(1));

    resolveRpc(makePeriodAt({ level: 3 }));
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1?.level).toBe(3);
    expect(r2?.level).toBe(3);
    expect(periodAt).toHaveBeenCalledTimes(1);
  });

  it('does not negative-cache stale timestamps or historical misses before a cached positive period, and guards clear() against in-flight writes', async () => {
    const nowMs = 1_800_002_000_000; // 1_800_002_000 secs
    const periodAt = vi.fn<WorkerPeriodReader['periodAt']>()
      .mockResolvedValueOnce(makePeriodAt({ found: false })) // stale servedAt (120s behind now)
      .mockResolvedValueOnce(makePeriodAt({ from: 1_800_001_950, until: 1_800_005_000, level: 2 })) // live lookup succeeds immediately!
      .mockResolvedValueOnce(makePeriodAt({ found: false })); // historical lookup before cached positive `from`

    const cache = new WorkerRegistrationCache({ periodAt }, { now: () => nowMs, negativeTtlMs: 10_000 });

    // Stale servedAt (>60s behind now) returns null without poisoning negative cache.
    expect(await cache.lookup(WORKER, 1_800_001_880)).toBeNull();
    expect(cache.negativeSize).toBe(0);

    // Live servedAt hits RPC right away and caches positive.
    expect((await cache.lookup(WORKER, 1_800_002_000))?.level).toBe(2);
    expect(cache.size).toBe(1);
    expect(periodAt).toHaveBeenCalledTimes(2);

    // Historical miss below positive `from` does not populate negative cache.
    expect(await cache.lookup(WORKER, 1_800_001_945)).toBeNull();
    expect(cache.negativeSize).toBe(0);

    // In-flight RPC started before clear() must not repopulate the cache after clear().
    let resolveLate!: (value: WorkerPeriodAt) => void;
    const latePeriodAt = vi.fn<WorkerPeriodReader['periodAt']>().mockImplementation(
      () => new Promise<WorkerPeriodAt>((resolve) => { resolveLate = resolve; }),
    );
    const lateCache = new WorkerRegistrationCache({ periodAt: latePeriodAt }, { now: () => nowMs });
    const pending = lateCache.lookup(WORKER, 1_800_002_000);
    await vi.waitFor(() => expect(latePeriodAt).toHaveBeenCalledTimes(1));
    lateCache.clear();
    resolveLate(makePeriodAt({ level: 3 }));
    expect((await pending)?.level).toBe(3);
    expect(lateCache.size).toBe(0);
    expect(lateCache.negativeSize).toBe(0);
  });
});
