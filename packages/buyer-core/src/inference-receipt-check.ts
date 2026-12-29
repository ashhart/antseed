import type { TypedDataDomain } from 'ethers';
import {
  WORKER_LEVEL_MEASURED,
  WORKER_LEVEL_SELF,
  appendReceiptToRoot,
  hashInferenceReceipt,
  parseInferenceReceiptPayload,
  recoverInferenceReceiptSigner,
  type InferenceReceipt,
} from '@antseed/protocol/inference-receipt';

/** How far a receipt's time may be from the buyer's clock, in seconds. */
export const RECEIPT_CLOCK_TOLERANCE_SECS = 600;

export interface WorkerRegistrationCheck {
  worker: string;
  operator: string;
  level: number;
  trusted: boolean;
  verifier: string;
}

export interface ReceiptExpectation {
  domain: TypedDataDomain;
  channelId: string;
  sellerAddress: string;
  requestHash: string;
  responseHash: string;
  cost: bigint;
  signedCumulative: bigint;
  currentRoot: string | undefined;
  nowSecs: number;
  workerRegistration?: WorkerRegistrationCheck | null;
  minWorkerLevel?: number;
  allowedVerifiers?: ReadonlySet<string>;
}

/** The root to sign with the receipt in it, or why the receipt is left out. */
export type ReceiptCheck = { root: string; index: bigint } | { problem: string };

/**
 * A receipt verified against buyer hashes, cost, clock skew, worker signature,
 * and append proof, waiting only for the signed cumulative amount to reach its
 * `cumulativeAmount` (for example while a reserve top-up is pending).
 */
export interface DeferredInferenceReceipt {
  channelId: string;
  index: bigint;
  leaf: string;
  cumulativeAmount: bigint;
  siblings: readonly string[];
  /** Projected root after appending this receipt onto the prior signed or queued root. */
  projectedRoot: string;
}

export type ReceiptEvaluation =
  | { status: 'accepted'; root: string; index: bigint }
  | { status: 'deferred'; receipt: DeferredInferenceReceipt; problem: string }
  | { status: 'rejected'; problem: string };

const sameHex = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

function checkReceiptFields(
  payload: unknown,
  expected: Omit<ReceiptExpectation, 'currentRoot' | 'workerRegistration'>,
): { receipt: InferenceReceipt; signature: string; siblings: string[] } | { problem: string } {
  const parsed = parseInferenceReceiptPayload(payload);
  if (!parsed) return { problem: 'malformed' };
  const { receipt } = parsed;
  if (!sameHex(receipt.channelId, expected.channelId)) return { problem: 'another channel' };
  if (!sameHex(receipt.requestHash, expected.requestHash)) return { problem: 'not the request the buyer sent' };
  if (!sameHex(receipt.responseHash, expected.responseHash)) return { problem: 'not the response the buyer received' };
  if (receipt.cost !== expected.cost) return { problem: `cost ${receipt.cost} is not the ${expected.cost} the buyer accepted` };
  // AntseedWorkers takes a receipt only with a SpendingAuth that covers its running total.
  if (receipt.cost > receipt.cumulativeAmount) return { problem: 'cost above its running total' };
  if (!Number.isFinite(expected.nowSecs) || Math.abs(receipt.servedAt - expected.nowSecs) > RECEIPT_CLOCK_TOLERANCE_SECS) {
    return { problem: 'time too far from now' };
  }
  return parsed;
}

function needsWorkerRegistration(
  worker: string,
  expected: Pick<ReceiptExpectation, 'sellerAddress' | 'minWorkerLevel' | 'allowedVerifiers'>,
): boolean {
  return !sameHex(worker, expected.sellerAddress)
    || expected.minWorkerLevel !== undefined
    || (expected.allowedVerifiers !== undefined && expected.allowedVerifiers.size > 0);
}

function hasAllowedVerifier(allowed: ReadonlySet<string>, verifier: string): boolean {
  const lower = verifier.toLowerCase();
  if (allowed.has(lower) || allowed.has(verifier)) return true;
  for (const entry of allowed) {
    if (entry.toLowerCase() === lower) return true;
  }
  return false;
}

export interface VerifiedReceiptAppend {
  worker: string;
  servedAt: number;
  root: string;
  index: bigint;
  needsRegistration: boolean;
  /** Present when verified with deferral allowed and `cumulativeAmount > signedCumulative`. */
  deferred?: {
    receipt: DeferredInferenceReceipt;
    problem: string;
  };
}

/**
 * Verify all local receipt invariants once (schema, request/response hashes,
 * cost bounds, clock tolerance, canonical worker ECDSA signature, and 32-level
 * Merkle append proof) so callers never re-run signature recovery or Merkle
 * hashing after an async on-chain registration lookup.
 */
export function verifyReceiptAppend(
  payload: unknown,
  expected: Omit<ReceiptExpectation, 'workerRegistration'>,
  options?: { allowDefer?: boolean; projectedRoot?: string },
): VerifiedReceiptAppend | { problem: string } {
  const parsed = checkReceiptFields(payload, expected);
  if ('problem' in parsed) return parsed;
  const { receipt, signature, siblings } = parsed;

  const isDeferred = receipt.cumulativeAmount > expected.signedCumulative;
  const deferredProblem = `running total ${receipt.cumulativeAmount} is above the ${expected.signedCumulative} being signed`;
  if (isDeferred && options?.allowDefer !== true) {
    return { problem: deferredProblem };
  }

  const signer = recoverInferenceReceiptSigner(expected.domain, receipt, signature);
  if (!signer || !sameHex(signer, receipt.worker)) return { problem: 'not signed by its worker' };

  const leaf = hashInferenceReceipt(receipt);
  const baseRoot = isDeferred ? (options?.projectedRoot ?? expected.currentRoot) : expected.currentRoot;
  const root = appendReceiptToRoot(baseRoot, leaf, receipt.index, siblings);
  if (!root) return { problem: 'does not extend the receipts already signed' };

  const needsRegistration = needsWorkerRegistration(receipt.worker, expected);
  if (isDeferred) {
    return {
      worker: receipt.worker,
      servedAt: receipt.servedAt,
      root,
      index: receipt.index,
      needsRegistration,
      deferred: {
        problem: deferredProblem,
        receipt: {
          channelId: receipt.channelId,
          index: receipt.index,
          leaf,
          cumulativeAmount: receipt.cumulativeAmount,
          siblings,
          projectedRoot: root,
        },
      },
    };
  }

  return {
    worker: receipt.worker,
    servedAt: receipt.servedAt,
    root,
    index: receipt.index,
    needsRegistration,
  };
}

function workerRegistrationProblem(
  verified: VerifiedReceiptAppend,
  expected: Pick<ReceiptExpectation, 'sellerAddress' | 'workerRegistration' | 'minWorkerLevel' | 'allowedVerifiers'>,
): string | null {
  if (!verified.needsRegistration && !needsWorkerRegistration(verified.worker, expected)) return null;
  const isSellerKey = sameHex(verified.worker, expected.sellerAddress);
  const hasAllowedVerifiers = expected.allowedVerifiers !== undefined && expected.allowedVerifiers.size > 0;
  const reg = expected.workerRegistration;
  if (!reg || !sameHex(reg.worker, verified.worker) || !sameHex(reg.operator, expected.sellerAddress)) {
    if (!isSellerKey && expected.minWorkerLevel === undefined && !hasAllowedVerifiers && reg === undefined) {
      return 'worker is not the seller';
    }
    return 'worker is not registered for the seller';
  }
  if (expected.minWorkerLevel !== undefined) {
    const validLevel = Number.isInteger(expected.minWorkerLevel)
      && expected.minWorkerLevel >= WORKER_LEVEL_SELF
      && expected.minWorkerLevel <= WORKER_LEVEL_MEASURED;
    if (!validLevel || !reg.trusted || !(reg.level >= expected.minWorkerLevel)) {
      return 'worker attestation below required level';
    }
  }
  if (hasAllowedVerifiers && (!reg.trusted || !hasAllowedVerifier(expected.allowedVerifiers!, reg.verifier))) {
    return 'worker verifier not allowed';
  }
  return null;
}

export function checkWorkerRegistrationPolicy(
  verified: VerifiedReceiptAppend,
  expected: Pick<ReceiptExpectation, 'sellerAddress' | 'workerRegistration' | 'minWorkerLevel' | 'allowedVerifiers'>,
): ReceiptCheck {
  const problem = workerRegistrationProblem(verified, expected);
  if (problem) return { problem };
  if (verified.deferred) return { problem: verified.deferred.problem };
  return { root: verified.root, index: verified.index };
}

/**
 * Apply worker registration policy to a locally verified receipt append before
 * accepting or deferring it, so unattested or unauthorized receipts are never
 * deferred.
 */
export function finalizeReceiptEvaluation(
  verified: VerifiedReceiptAppend,
  expected: Pick<ReceiptExpectation, 'sellerAddress' | 'workerRegistration' | 'minWorkerLevel' | 'allowedVerifiers'>,
): ReceiptEvaluation {
  const problem = workerRegistrationProblem(verified, expected);
  if (problem) return { status: 'rejected', problem };
  if (verified.deferred) {
    return { status: 'deferred', receipt: verified.deferred.receipt, problem: verified.deferred.problem };
  }
  return { status: 'accepted', root: verified.root, index: verified.index };
}

export function receiptWorkerLookupTarget(
  payload: unknown,
  expected: Omit<ReceiptExpectation, 'workerRegistration'>,
  options?: { allowDefer?: boolean; projectedRoot?: string },
): { worker: string; servedAt: number } | null {
  const verified = verifyReceiptAppend(payload, expected, options);
  if ('problem' in verified || !verified.needsRegistration) return null;
  return { worker: verified.worker, servedAt: verified.servedAt };
}

/**
 * Verify a receipt payload. Validates fields, clock skew, canonical worker
 * signature, Merkle append proof (against `projectedRoot ?? expected.currentRoot`
 * when `receipt.cumulativeAmount > expected.signedCumulative`), and worker
 * registration policy before accepting or deferring.
 */
export function evaluateInferenceReceipt(
  payload: unknown,
  expected: ReceiptExpectation,
  projectedRoot?: string,
): ReceiptEvaluation {
  const verified = verifyReceiptAppend(payload, expected, { allowDefer: true, projectedRoot });
  if ('problem' in verified) return { status: 'rejected', problem: verified.problem };
  return finalizeReceiptEvaluation(verified, expected);
}

export function checkInferenceReceipt(payload: unknown, expected: ReceiptExpectation): ReceiptCheck {
  const result = evaluateInferenceReceipt(payload, expected);
  if (result.status === 'accepted') return { root: result.root, index: result.index };
  return { problem: result.problem };
}
