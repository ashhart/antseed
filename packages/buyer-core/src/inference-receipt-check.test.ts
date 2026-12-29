import { describe, expect, it } from 'vitest';
import { Signature, Wallet, keccak256, toUtf8Bytes } from 'ethers';
import {
  appendReceiptLeaf,
  emptyReceiptTree,
  hashInferenceReceipt,
  makeWorkersDomain,
  nextReceiptProof,
  receiptTreeRoot,
  signInferenceReceipt,
  toInferenceReceiptPayload,
  type InferenceReceipt,
  type InferenceReceiptPayload,
  type ReceiptTreeState,
} from '@antseed/protocol/inference-receipt';
import {
  RECEIPT_CLOCK_TOLERANCE_SECS,
  checkInferenceReceipt,
  evaluateInferenceReceipt,
  receiptWorkerLookupTarget,
  type ReceiptExpectation,
  type WorkerRegistrationCheck,
} from './inference-receipt-check.js';

const seller = new Wallet(keccak256(toUtf8Bytes('receipt-check-test-seller')));
const stranger = new Wallet(keccak256(toUtf8Bytes('receipt-check-test-stranger')));
const domain = makeWorkersDomain(31337, '0x' + 'ab'.repeat(20));
const CHANNEL = keccak256(toUtf8Bytes('receipt-check-test-channel'));
const NOW = 1_800_000_000;

const receipt = (overrides: Partial<InferenceReceipt> = {}): InferenceReceipt => ({
  channelId: CHANNEL,
  index: 1n,
  worker: seller.address,
  requestHash: keccak256(toUtf8Bytes('the request')),
  responseHash: keccak256(toUtf8Bytes('the response')),
  cost: 40n,
  cumulativeAmount: 100n,
  servedAt: NOW,
  ...overrides,
});

/** The seller's frame for `r`, appended to `tree` and signed by `signer`. */
const frame = (r: InferenceReceipt, tree: ReceiptTreeState = emptyReceiptTree(), signer: Wallet = seller): InferenceReceiptPayload =>
  toInferenceReceiptPayload(r, signInferenceReceipt(signer, domain, r), nextReceiptProof(tree));

/** What the buyer knows itself about the request the receipt is for. */
const expected = (overrides: Partial<ReceiptExpectation> = {}): ReceiptExpectation => ({
  domain,
  channelId: CHANNEL,
  sellerAddress: seller.address,
  requestHash: receipt().requestHash,
  responseHash: receipt().responseHash,
  cost: 40n,
  signedCumulative: 100n,
  currentRoot: undefined,
  nowSecs: NOW,
  ...overrides,
});

const problemOf = (payload: unknown, overrides: Partial<ReceiptExpectation> = {}): string | undefined => {
  const result = checkInferenceReceipt(payload, expected(overrides));
  return 'problem' in result ? result.problem : undefined;
};

describe('checkInferenceReceipt', () => {
  it('gives the root with the receipt in it when everything matches what the buyer knows', () => {
    const result = checkInferenceReceipt(frame(receipt()), expected());
    expect(result).toEqual({ root: receiptTreeRoot(appendReceiptLeaf(emptyReceiptTree(), hashInferenceReceipt(receipt()))), index: 1n });
  });

  it('extends the root the buyer signed before', () => {
    const tree = appendReceiptLeaf(emptyReceiptTree(), hashInferenceReceipt(receipt()));
    const second = receipt({ index: 2n, cumulativeAmount: 140n, requestHash: keccak256(toUtf8Bytes('the next request')) });
    const result = checkInferenceReceipt(frame(second, tree), expected({
      currentRoot: receiptTreeRoot(tree), signedCumulative: 140n, requestHash: second.requestHash,
    }));
    expect(result).toEqual({ root: receiptTreeRoot(appendReceiptLeaf(tree, hashInferenceReceipt(second))), index: 2n });
  });

  it('leaves out a receipt for a request or a response the buyer did not see', () => {
    expect(problemOf(frame(receipt({ requestHash: keccak256(toUtf8Bytes('another request')) })))).toBe('not the request the buyer sent');
    expect(problemOf(frame(receipt({ responseHash: keccak256(toUtf8Bytes('another response')) })))).toBe('not the response the buyer received');
    expect(problemOf(frame(receipt({ channelId: keccak256(toUtf8Bytes('another channel')) })))).toBe('another channel');
  });

  it('leaves out a receipt whose cost or running total is not what the buyer signs for', () => {
    expect(problemOf(frame(receipt({ cost: 41n })))).toContain('is not the 40 the buyer accepted');
    expect(problemOf(frame(receipt({ cumulativeAmount: 101n })))).toContain('is above the 100 being signed');
    expect(problemOf(frame(receipt({ cost: 40n, cumulativeAmount: 39n })))).toBe('cost above its running total');
  });

  it('leaves out a receipt dated far from the buyer\'s clock', () => {
    expect(problemOf(frame(receipt({ servedAt: NOW + RECEIPT_CLOCK_TOLERANCE_SECS + 1 })))).toBe('time too far from now');
    expect(problemOf(frame(receipt({ servedAt: NOW - RECEIPT_CLOCK_TOLERANCE_SECS - 1 })))).toBe('time too far from now');
    expect(problemOf(frame(receipt({ servedAt: NOW - RECEIPT_CLOCK_TOLERANCE_SECS })))).toBeUndefined();
    expect(problemOf(frame(receipt({ servedAt: NOW + RECEIPT_CLOCK_TOLERANCE_SECS })))).toBeUndefined();
    expect(problemOf(frame(receipt()), { nowSecs: Number.NaN })).toBe('time too far from now');
    expect(problemOf(frame(receipt()), { nowSecs: Number.POSITIVE_INFINITY })).toBe('time too far from now');
  });

  it('leaves out a receipt not signed by the worker it names or using a non-canonical signature', () => {
    expect(problemOf(frame(receipt(), emptyReceiptTree(), stranger))).toBe('not signed by its worker');
    const altered = { ...frame(receipt()), cost: '39' };
    expect(problemOf(altered, { cost: 39n })).toBe('not signed by its worker');

    const valid = frame(receipt());
    const sig = Signature.from(valid.signature);
    const secpOrder = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const highS = (secpOrder - BigInt(sig.s)).toString(16).padStart(64, '0');
    const flippedV = (sig.v === 27 ? 28 : 27).toString(16).padStart(2, '0');
    expect(problemOf({ ...valid, signature: `${sig.r}${highS}${flippedV}` })).toBe('not signed by its worker');
    const yParityV = (sig.v - 27).toString(16).padStart(2, '0');
    expect(problemOf({ ...valid, signature: `${sig.r}${sig.s.slice(2)}${yParityV}` })).toBe('not signed by its worker');
  });

  it('takes a receipt only from the channel\'s seller', () => {
    // Correctly signed by the worker it names, which is not the seller.
    const byStranger = frame(receipt({ worker: stranger.address }), emptyReceiptTree(), stranger);
    expect(problemOf(byStranger)).toBe('worker is not the seller');
    // The seller's address in another case is the same address.
    expect(problemOf(frame(receipt()), { sellerAddress: seller.address.toLowerCase() })).toBeUndefined();
  });

  it('leaves out a receipt that does not extend the receipts already signed', () => {
    const tree = appendReceiptLeaf(emptyReceiptTree(), hashInferenceReceipt(receipt()));
    const root = receiptTreeRoot(tree);
    // The same receipt again: its position is no longer empty.
    expect(problemOf(frame(receipt()), { currentRoot: root })).toBe('does not extend the receipts already signed');
    // A receipt built on a tree the buyer never signed.
    const second = receipt({ index: 2n });
    expect(problemOf(frame(second, tree))).toBe('does not extend the receipts already signed');
    // A proof for another position.
    expect(problemOf(frame(receipt({ index: 2n })), { currentRoot: root })).toBe('does not extend the receipts already signed');
  });

  it('leaves out anything that is not a whole receipt', () => {
    expect(problemOf(undefined)).toBe('malformed');
    expect(problemOf({})).toBe('malformed');
    expect(problemOf({ ...frame(receipt()), appendProof: '0x1234' })).toBe('malformed');
    expect(problemOf(frame(receipt({ index: 0n })))).toBe('malformed');
    expect(problemOf(frame(receipt({ index: (1n << 32n) + 1n })))).toBe('malformed');
  });

  describe('registered workers, attestation levels, and allowed verifiers', () => {
    const verifierA = `0x${'1a'.repeat(20)}`;
    const verifierB = `0x${'2b'.repeat(20)}`;
    const reg = (overrides: Partial<WorkerRegistrationCheck> = {}): WorkerRegistrationCheck => ({
      worker: stranger.address,
      operator: seller.address,
      level: 2,
      trusted: true,
      verifier: verifierA,
      ...overrides,
    });

    it('accepts a non-seller worker registered for the seller and rejects unregistered or mismatched registrations', () => {
      const byWorker = frame(receipt({ worker: stranger.address }), emptyReceiptTree(), stranger);
      const ok = checkInferenceReceipt(byWorker, expected({ workerRegistration: reg() }));
      expect('root' in ok).toBe(true);

      expect(problemOf(byWorker, { workerRegistration: null })).toBe('worker is not registered for the seller');
      expect(problemOf(byWorker, { workerRegistration: reg({ operator: stranger.address }) })).toBe('worker is not registered for the seller');
      expect(problemOf(byWorker, { workerRegistration: reg({ worker: seller.address }) })).toBe('worker is not registered for the seller');
      // Without minWorkerLevel / allowedVerifiers, an untrusted (voided/distrusted) worker is still registered for its operator.
      expect(problemOf(byWorker, { workerRegistration: reg({ trusted: false }) })).toBeUndefined();
    });

    it('enforces minWorkerLevel including trusted status and seller-key registrations', () => {
      const byWorker = frame(receipt({ worker: stranger.address }), emptyReceiptTree(), stranger);
      expect(problemOf(byWorker, { workerRegistration: reg({ level: 2, trusted: true }), minWorkerLevel: 2 })).toBeUndefined();
      expect(problemOf(byWorker, { workerRegistration: reg({ level: 3, trusted: true }), minWorkerLevel: 2 })).toBeUndefined();
      expect(problemOf(byWorker, { workerRegistration: reg({ level: 1, trusted: true }), minWorkerLevel: 2 })).toBe('worker attestation below required level');
      expect(problemOf(byWorker, { workerRegistration: reg({ level: 3, trusted: false }), minWorkerLevel: 2 })).toBe('worker attestation below required level');
      expect(problemOf(byWorker, { workerRegistration: reg({ level: Number.NaN, trusted: true }), minWorkerLevel: 2 })).toBe('worker attestation below required level');
      expect(problemOf(byWorker, { workerRegistration: reg({ level: 3, trusted: true }), minWorkerLevel: Number.NaN })).toBe('worker attestation below required level');

      // Even the seller's own key must be registered with sufficient level when minWorkerLevel is set.
      expect(problemOf(frame(receipt()), { minWorkerLevel: 2 })).toBe('worker is not registered for the seller');
      expect(problemOf(frame(receipt()), {
        workerRegistration: reg({ worker: seller.address, level: 2, trusted: true }),
        minWorkerLevel: 2,
      })).toBeUndefined();
    });

    it('enforces allowedVerifiers case-insensitively and requires trusted status', () => {
      const byWorker = frame(receipt({ worker: stranger.address }), emptyReceiptTree(), stranger);
      const allowed = new Set([verifierA.toLowerCase()]);
      expect(problemOf(byWorker, { workerRegistration: reg({ verifier: verifierA.toUpperCase().replace('0X', '0x') }), allowedVerifiers: allowed })).toBeUndefined();
      // Direct callers passing mixed-case addresses in allowedVerifiers also match case-insensitively.
      const mixedAllowed = new Set([verifierA.toUpperCase().replace('0X', '0x')]);
      expect(problemOf(byWorker, { workerRegistration: reg({ verifier: verifierA.toLowerCase() }), allowedVerifiers: mixedAllowed })).toBeUndefined();
      expect(problemOf(byWorker, { workerRegistration: reg({ verifier: verifierB }), allowedVerifiers: allowed })).toBe('worker verifier not allowed');
      expect(problemOf(byWorker, { workerRegistration: reg({ verifier: verifierA, trusted: false }), allowedVerifiers: allowed })).toBe('worker verifier not allowed');
      // Empty allowlist imposes no verifier restriction on seller-key receipts.
      expect(problemOf(frame(receipt()), { allowedVerifiers: new Set() })).toBeUndefined();
    });

    it('skips registration lookup for seller-key receipts without policy constraints and for invalid fields, signatures, or Merkle proofs', () => {
      expect(receiptWorkerLookupTarget(frame(receipt()), expected())).toBeNull();
      expect(receiptWorkerLookupTarget(frame(receipt()), expected({ minWorkerLevel: 2 }))).toEqual({
        worker: seller.address,
        servedAt: NOW,
      });
      expect(receiptWorkerLookupTarget(
        frame(receipt({ worker: stranger.address }), emptyReceiptTree(), stranger),
        expected(),
      )).toEqual({ worker: stranger.address, servedAt: NOW });
      // Malformed or mismatched local fields never trigger an RPC lookup.
      expect(receiptWorkerLookupTarget(
        frame(receipt({ worker: stranger.address, responseHash: keccak256(toUtf8Bytes('wrong')) }), emptyReceiptTree(), stranger),
        expected(),
      )).toBeNull();
      // Forged worker signature (signed by seller while claiming stranger) never triggers an RPC lookup.
      expect(receiptWorkerLookupTarget(
        frame(receipt({ worker: stranger.address }), emptyReceiptTree(), seller),
        expected(),
      )).toBeNull();
      // Invalid Merkle append proof (does not extend currentRoot) never triggers an RPC lookup.
      expect(receiptWorkerLookupTarget(
        frame(receipt({ worker: stranger.address }), emptyReceiptTree(), stranger),
        expected({ currentRoot: keccak256(toUtf8Bytes('different-root')) }),
      )).toBeNull();
      // checkInferenceReceipt reports signature/Merkle failures before worker registration failures.
      expect(problemOf(
        frame(receipt({ worker: stranger.address }), emptyReceiptTree(), seller),
        { minWorkerLevel: 2 },
      )).toBe('not signed by its worker');
      expect(problemOf(
        frame(receipt({ worker: stranger.address }), emptyReceiptTree(), stranger),
        { currentRoot: keccak256(toUtf8Bytes('different-root')), minWorkerLevel: 2 },
      )).toBe('does not extend the receipts already signed');
    });

    it('applies worker registration policy before deferring when cumulativeAmount > signedCumulative', () => {
      const byWorker = frame(receipt({ worker: stranger.address, cumulativeAmount: 150n }), emptyReceiptTree(), stranger);
      const allowed = new Set([verifierA.toLowerCase()]);

      // Unregistered, low-level, untrusted, or disallowed-verifier receipts are rejected, never deferred.
      expect(evaluateInferenceReceipt(byWorker, expected({ signedCumulative: 100n }))).toEqual({
        status: 'rejected',
        problem: 'worker is not the seller',
      });
      expect(evaluateInferenceReceipt(byWorker, expected({ signedCumulative: 100n, workerRegistration: null }))).toEqual({
        status: 'rejected',
        problem: 'worker is not registered for the seller',
      });
      expect(evaluateInferenceReceipt(byWorker, expected({
        signedCumulative: 100n,
        workerRegistration: reg({ level: 1, trusted: true }),
        minWorkerLevel: 2,
      }))).toEqual({
        status: 'rejected',
        problem: 'worker attestation below required level',
      });
      expect(evaluateInferenceReceipt(byWorker, expected({
        signedCumulative: 100n,
        workerRegistration: reg({ verifier: verifierB }),
        allowedVerifiers: allowed,
      }))).toEqual({
        status: 'rejected',
        problem: 'worker verifier not allowed',
      });

      // Registered, policy-compliant worker receipt defers cleanly and supports chained projectedRoot deferral.
      const deferred1 = evaluateInferenceReceipt(byWorker, expected({
        signedCumulative: 100n,
        workerRegistration: reg({ level: 2, trusted: true, verifier: verifierA }),
        minWorkerLevel: 2,
        allowedVerifiers: allowed,
      }));
      expect(deferred1.status).toBe('deferred');
      if (deferred1.status === 'deferred') {
        const tree1 = appendReceiptLeaf(emptyReceiptTree(), hashInferenceReceipt(receipt({ worker: stranger.address, cumulativeAmount: 150n })));
        expect(deferred1.receipt.projectedRoot).toBe(receiptTreeRoot(tree1));

        const r2 = receipt({ index: 2n, worker: stranger.address, cumulativeAmount: 200n, requestHash: keccak256(toUtf8Bytes('worker request 2')) });
        const deferred2 = evaluateInferenceReceipt(
          frame(r2, tree1, stranger),
          expected({
            signedCumulative: 100n,
            requestHash: r2.requestHash,
            workerRegistration: reg({ level: 2, trusted: true, verifier: verifierA }),
            minWorkerLevel: 2,
            allowedVerifiers: allowed,
          }),
          deferred1.receipt.projectedRoot,
        );
        expect(deferred2.status).toBe('deferred');
        if (deferred2.status === 'deferred') {
          expect(deferred2.receipt.projectedRoot).toBe(receiptTreeRoot(appendReceiptLeaf(tree1, hashInferenceReceipt(r2))));
        }
      }
    });
  });

  it('defers a receipt only when every check passes except cumulativeAmount > signedCumulative', () => {
    const valid = frame(receipt({ cumulativeAmount: 150n }));
    const deferred = evaluateInferenceReceipt(valid, expected({ signedCumulative: 100n }));
    expect(deferred.status).toBe('deferred');
    if (deferred.status === 'deferred') {
      expect(deferred.receipt.index).toBe(1n);
      expect(deferred.receipt.cumulativeAmount).toBe(150n);
      expect(deferred.receipt.projectedRoot).toBe(
        receiptTreeRoot(appendReceiptLeaf(emptyReceiptTree(), hashInferenceReceipt(receipt({ cumulativeAmount: 150n })))),
      );
    }

    // Bad signature or bad append proof with cumulativeAmount > signedCumulative is rejected, never deferred.
    const badSig = frame(receipt({ cumulativeAmount: 150n }), emptyReceiptTree(), stranger);
    expect(evaluateInferenceReceipt(badSig, expected({ signedCumulative: 100n }))).toEqual({
      status: 'rejected',
      problem: 'not signed by its worker',
    });
    const wrongRoot = evaluateInferenceReceipt(valid, expected({
      signedCumulative: 100n,
      currentRoot: keccak256(toUtf8Bytes('other-root')),
    }));
    expect(wrongRoot).toEqual({
      status: 'rejected',
      problem: 'does not extend the receipts already signed',
    });

    // Chained deferral: receipt #2 extends receipt #1's projectedRoot while currentRoot is still undefined.
    const r1 = receipt({ index: 1n, cumulativeAmount: 150n });
    const tree1 = appendReceiptLeaf(emptyReceiptTree(), hashInferenceReceipt(r1));
    const projectedRoot1 = receiptTreeRoot(tree1);
    const r2 = receipt({ index: 2n, cumulativeAmount: 200n, requestHash: keccak256(toUtf8Bytes('request 2')) });
    const frame2 = frame(r2, tree1);
    const exp2 = expected({ signedCumulative: 100n, currentRoot: undefined, requestHash: r2.requestHash });
    expect(evaluateInferenceReceipt(frame2, exp2)).toEqual({
      status: 'rejected',
      problem: 'does not extend the receipts already signed',
    });
    const chained = evaluateInferenceReceipt(frame2, exp2, projectedRoot1);
    expect(chained.status).toBe('deferred');
    if (chained.status === 'deferred') {
      expect(chained.receipt.index).toBe(2n);
      expect(chained.receipt.cumulativeAmount).toBe(200n);
      expect(chained.receipt.projectedRoot).toBe(
        receiptTreeRoot(appendReceiptLeaf(tree1, hashInferenceReceipt(r2))),
      );
    }
  });
});
