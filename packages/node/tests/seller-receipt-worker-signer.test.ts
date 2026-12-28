import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Wallet, id, keccak256, toUtf8Bytes } from 'ethers';
import { ChannelStore } from '../src/payments/channel-store.js';
import { SellerPaymentManager } from '../src/payments/seller-payment-manager.js';
import { buildStoredReceiptProof } from '../src/payments/seller-receipt-ledger.js';
import type { WorkersClient } from '../src/payments/evm/workers-client.js';
import { makeWorkersDomain, parseInferenceReceiptPayload, recoverInferenceReceiptSigner } from '@antseed/protocol/inference-receipt';
import { toPeerId } from '@antseed/protocol/peer-id';
import { encodeMetadata } from '@antseed/protocol/signatures';
import { makeChannelsDomain, signSpendingAuth } from '../src/payments/evm/signatures.js';

const CHAIN_ID = 84532;
const CHANNELS = `0x${'11'.repeat(20)}`;
const WORKERS = `0x${'22'.repeat(20)}`;

function makeIdentity(seed: string) {
  const wallet = new Wallet(keccak256(toUtf8Bytes(seed)));
  return {
    peerId: toPeerId(wallet.address.slice(2).toLowerCase()),
    privateKey: new Uint8Array(),
    wallet,
  };
}

describe('SellerPaymentManager receipt worker signer and chain clock', () => {
  it('validates receiptWorkerSigner address and signingKey consistency', () => {
    const dir = mkdtempSync(join(tmpdir(), 'antseed-spm-worker-'));
    const store = new ChannelStore(dir);
    try {
      const seller = makeIdentity('seller-wallet-1');
      const workerA = new Wallet(keccak256(toUtf8Bytes('worker-a')));
      const workerB = new Wallet(keccak256(toUtf8Bytes('worker-b')));

      expect(() => new SellerPaymentManager(seller, {
        rpcUrl: 'http://127.0.0.1:1',
        channelsContractAddress: CHANNELS,
        workersContractAddress: WORKERS,
        receiptWorkerSigner: { address: '0x0000000000000000000000000000000000000000', signingKey: workerA.signingKey },
        chainId: CHAIN_ID,
        dataDir: dir,
      }, store)).toThrow('Invalid receipt worker signer address');

      expect(() => new SellerPaymentManager(seller, {
        rpcUrl: 'http://127.0.0.1:1',
        channelsContractAddress: CHANNELS,
        workersContractAddress: WORKERS,
        receiptWorkerSigner: { address: workerB.address, signingKey: workerA.signingKey },
        chainId: CHAIN_ID,
        dataDir: dir,
      }, store)).toThrow('does not match its signingKey');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('signs receipts with separate receiptWorkerSigner, dates from chain clock, and builds offline stored proofs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'antseed-spm-worker-ok-'));
    const store = new ChannelStore(dir);
    try {
      const seller = makeIdentity('seller-wallet-2');
      const buyer = new Wallet(keccak256(toUtf8Bytes('buyer-wallet-2')));
      const worker = new Wallet(keccak256(toUtf8Bytes('worker-key-2')));
      const channelId = keccak256(toUtf8Bytes('channel-separate-worker'));

      const fakeWorkersClient = {
        getLatestBlockTimestamp: vi.fn().mockResolvedValue(1_760_000_500),
      } as unknown as WorkersClient;

      // Seed persisted active channel row before construction so SellerPaymentManager hydrates it.
      store.upsertChannel({
        sessionId: channelId,
        peerId: buyer.address.slice(2).toLowerCase(),
        role: 'seller',
        sellerEvmAddr: seller.wallet.address,
        buyerEvmAddr: buyer.address,
        nonce: 0,
        authMax: '0',
        previousConsumption: '1000000',
        deadline: 1_760_003_600,
        previousSessionId: '',
        tokensDelivered: '0',
        requestCount: 0,
        reservedAt: Date.now(),
        settledAt: null,
        settledAmount: null,
        latestBuyerSig: null,
        latestSpendingAuthSig: null,
        latestMetadata: null,
        status: 'active',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });

      const spm = new SellerPaymentManager(seller, {
        rpcUrl: 'http://127.0.0.1:1',
        channelsContractAddress: CHANNELS,
        workersContractAddress: WORKERS,
        receiptWorkerSigner: worker,
        workersClient: fakeWorkersClient,
        chainId: CHAIN_ID,
        dataDir: dir,
      }, store);

      // Separate worker signer allows issuing receipts immediately even before _resolvedAddresses settles.
      expect(spm.issuesInferenceReceipts).toBe(true);
      expect(spm.issuesInferenceReceiptsFor(channelId)).toBe(true);

      await expect(spm.refreshReceiptClock(true)).resolves.toBe(1_760_000_500);
      expect(spm.getReceiptTimestampSecs()).toBe(1_760_000_500);

      spm.recordSpend(channelId, 50_000n);
      const payload = spm.issueInferenceReceipt(channelId, {
        requestId: 'req-1',
        requestHash: id('request-1'),
        responseHash: id('response-1'),
        cost: 50_000n,
        cumulativeAmount: 50_000n,
        servedAt: spm.getReceiptTimestampSecs(),
      });
      expect(payload).not.toBeNull();
      expect(payload!.worker.toLowerCase()).toBe(worker.address.toLowerCase());
      expect(payload!.servedAt).toBe(1_760_000_500);

      const workersDomain = makeWorkersDomain(CHAIN_ID, WORKERS);
      const parsed = parseInferenceReceiptPayload(payload!);
      expect(parsed).not.toBeNull();
      const { receipt } = parsed!;
      expect(recoverInferenceReceiptSigner(workersDomain, receipt, payload!.signature)?.toLowerCase())
        .toBe(worker.address.toLowerCase());

      // Anchor receipt #1 as if buyer signed SpendingAuth carrying its root, then verify buildStoredReceiptProof.
      const { appendReceiptLeaf, emptyReceiptTree, hashInferenceReceipt, receiptTreeRoot, encodeReceiptProof } = await import('@antseed/protocol/inference-receipt');
      const tree = appendReceiptLeaf(emptyReceiptTree(), hashInferenceReceipt(receipt));
      const root = receiptTreeRoot(tree);
      const metadata = encodeMetadata({
        cumulativeInputTokens: 10n,
        cumulativeOutputTokens: 5n,
        cumulativeRequestCount: 1n,
        receiptRoot: root,
      });
      const buyerSig = await signSpendingAuth(buyer, makeChannelsDomain(CHAIN_ID, CHANNELS), {
        channelId,
        cumulativeAmount: 50_000n,
        metadataHash: keccak256(metadata),
      });
      store.setInferenceReceiptAnchor({
        sessionId: channelId,
        receiptCount: 1,
        cumulativeAmount: '50000',
        metadata,
        buyerSignature: buyerSig,
        frontier: encodeReceiptProof(tree.frontier),
      });

      const proof = buildStoredReceiptProof(store, workersDomain, channelId, 1);
      expect(proof).not.toBeNull();
      expect(proof!.receipt.worker.toLowerCase()).toBe(worker.address.toLowerCase());
      expect(proof!.receipt.servedAt).toBe(1_760_000_500);
      expect(proof!.buyerSignature).toBe(buyerSig);
      expect(proof!.cumulativeAmount).toBe(50_000n);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
