import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AbiCoder, Wallet, id, keccak256, toUtf8Bytes, ZeroAddress, ZeroHash } from 'ethers';
import {
  ChannelStore,
  SellerReceiptLedger,
  encodeMetadata,
  makeChannelsDomain,
  makeWorkersDomain,
  signSpendingAuth,
} from '@antseed/node';
import { createDefaultConfig } from '../../../config/defaults.js';
import { validateConfig } from '../../../config/validation.js';
import { extractSellerReceiptProof, resolveWorkersContractFlag } from './receipt-proof.js';

const CHAIN_ID = 31337;
const CHANNELS = `0x${'11'.repeat(20)}`;
const WORKERS = `0x${'22'.repeat(20)}`;
const VERIFIER = `0x${'33'.repeat(20)}`;

describe('seller receipt-proof command & workers config validation', () => {
  it('extracts a verified proof from ChannelStore even after the channel is closed, and optionally verifies via WorkersClient', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'antseed-cli-receipt-proof-'));
    try {
      const worker = new Wallet(keccak256(toUtf8Bytes('cli-proof-worker')));
      const buyer = new Wallet(keccak256(toUtf8Bytes('cli-proof-buyer')));
      const channelId = keccak256(toUtf8Bytes('cli-proof-channel-1'));
      const store = new ChannelStore(join(dataDir, 'payments'));
      try {
        store.upsertChannel({
          sessionId: channelId,
          peerId: buyer.address.slice(2).toLowerCase(),
          role: 'seller',
          sellerEvmAddr: worker.address,
          buyerEvmAddr: buyer.address,
          nonce: 0,
          authMax: '50000',
          previousConsumption: '1000000',
          deadline: Math.floor(Date.now() / 1000) + 3600,
          previousSessionId: '',
          tokensDelivered: '50000',
          requestCount: 1,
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
        const ledger = new SellerReceiptLedger(worker, makeWorkersDomain(CHAIN_ID, WORKERS), store);
        const issued = ledger.issue(channelId, null, {
          requestId: 'req-cli-1',
          requestHash: id('req-body-1'),
          responseHash: id('resp-body-1'),
          cost: 50_000n,
          cumulativeAmount: 50_000n,
          servedAt: 1_760_000_000,
        });
        assert.ok(issued, 'expected receipt to be issued');

        const storedLeaves = store.getInferenceReceipts(channelId, 1, 1);
        assert.equal(storedLeaves.length, 1);
        const receiptTypehash = keccak256(toUtf8Bytes(
          'InferenceReceipt(bytes32 channelId,uint64 index,address worker,bytes32 requestHash,bytes32 responseHash,uint128 cost,uint128 cumulativeAmount,uint48 servedAt)',
        ));
        let node = keccak256(AbiCoder.defaultAbiCoder().encode(
          ['bytes32', 'bytes32', 'uint64', 'address', 'bytes32', 'bytes32', 'uint128', 'uint128', 'uint48'],
          [receiptTypehash, channelId, 1n, worker.address, id('req-body-1'), id('resp-body-1'), 50_000n, 50_000n, 1_760_000_000],
        ));
        let zero = ZeroHash;
        for (let depth = 0; depth < 32; depth += 1) {
          node = keccak256(AbiCoder.defaultAbiCoder().encode(['bytes32', 'bytes32'], [node, zero]));
          zero = keccak256(AbiCoder.defaultAbiCoder().encode(['bytes32', 'bytes32'], [zero, zero]));
        }
        const metadata = encodeMetadata({
          cumulativeInputTokens: 10n,
          cumulativeOutputTokens: 5n,
          cumulativeRequestCount: 1n,
          receiptRoot: node,
        });
        const buyerSig = await signSpendingAuth(buyer, makeChannelsDomain(CHAIN_ID, CHANNELS), {
          channelId,
          cumulativeAmount: 50_000n,
          metadataHash: keccak256(metadata),
        });
        ledger.observe(channelId, { metadata, cumulativeAmount: 50_000n, signature: buyerSig });
        // Close/forget the channel: anchored receipts and anchor must remain provable offline.
        ledger.forget(channelId);
        store.updateChannelStatus(channelId, 'settled', '50000');
      } finally {
        store.close();
      }

      const offline = await extractSellerReceiptProof({
        dataDir,
        channelId: channelId.toUpperCase().replace('0X', '0x'),
        index: 1,
        chainId: CHAIN_ID,
        workersContractAddress: WORKERS,
      });
      assert.equal(offline.proof.index, 1);
      assert.equal(offline.proof.receipt.worker.toLowerCase(), worker.address.toLowerCase());
      assert.equal(offline.proof.receipt.cost, '50000');
      assert.equal(offline.proof.siblings.length, 32);
      assert.equal(offline.verification, undefined);

      let calledSigned = false;
      let calledSettled = false;
      let calledDevice = false;
      const verified = await extractSellerReceiptProof({
        dataDir,
        channelId,
        index: 1,
        chainId: CHAIN_ID,
        workersContractAddress: WORKERS,
        verifyClient: {
          async inferenceSigned() { calledSigned = true; return true; },
          async inferenceSettled() { calledSettled = true; return true; },
          async deviceBehind() {
            calledDevice = true;
            return {
              level: 3,
              deviceClass: id('m4-max'),
              measurement: id('runtime-v1'),
              deviceId: id('dev-1'),
              verifier: VERIFIER,
            };
          },
        },
      });
      assert.equal(calledSigned, true);
      assert.equal(calledSettled, true);
      assert.equal(calledDevice, true);
      assert.equal(verified.verification?.inferenceSigned, true);
      assert.equal(verified.verification?.inferenceSettled, true);
      assert.equal(verified.verification?.deviceBehind.level, 3);
      assert.equal(verified.verification?.deviceBehind.verifier, VERIFIER);

      await assert.rejects(
        () => extractSellerReceiptProof({
          dataDir,
          channelId,
          index: 2,
          chainId: CHAIN_ID,
          workersContractAddress: WORKERS,
        }),
        /No verified receipt proof found/,
      );
      await assert.rejects(
        () => extractSellerReceiptProof({
          dataDir,
          channelId: 'not-a-channel-id',
          index: 1,
          chainId: CHAIN_ID,
          workersContractAddress: WORKERS,
        }),
        /Invalid channelId/,
      );
      await assert.rejects(
        () => extractSellerReceiptProof({
          dataDir,
          channelId,
          index: 1,
          chainId: CHAIN_ID,
          workersContractAddress: ZeroAddress,
        }),
        /Invalid AntseedWorkers contract address/,
      );

      // Missing database fails read-only without creating payments/sessions.db or calling createVerifyClient.
      const emptyDir = mkdtempSync(join(tmpdir(), 'antseed-cli-receipt-proof-empty-'));
      let factoryCalled = false;
      try {
        await assert.rejects(
          () => extractSellerReceiptProof({
            dataDir: emptyDir,
            channelId,
            index: 1,
            chainId: CHAIN_ID,
            workersContractAddress: WORKERS,
            createVerifyClient: () => {
              factoryCalled = true;
              throw new Error('should not instantiate verify client');
            },
          }),
          /No seller channel database found/,
        );
        assert.equal(existsSync(join(emptyDir, 'payments')), false);
        assert.equal(existsSync(join(emptyDir, 'payments', 'sessions.db')), false);
        assert.equal(factoryCalled, false);
      } finally {
        rmSync(emptyDir, { recursive: true, force: true });
      }

      // Explicit empty --workers flag throws instead of silently falling back to config.
      assert.throws(
        () => resolveWorkersContractFlag('', WORKERS),
        /Invalid AntseedWorkers contract address/,
      );
      assert.throws(
        () => resolveWorkersContractFlag('   ', WORKERS),
        /Invalid AntseedWorkers contract address/,
      );
      assert.equal(resolveWorkersContractFlag(undefined, WORKERS), WORKERS);
      assert.equal(resolveWorkersContractFlag(` ${VERIFIER} `, WORKERS), VERIFIER);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('validates payments.crypto.workersContractAddress, minWorkerAttestationLevel, and allowedWorkerVerifiers', () => {
    const valid = createDefaultConfig();
    valid.payments.crypto = { chainId: 'base-mainnet', workersContractAddress: WORKERS };
    valid.payments.minWorkerAttestationLevel = 2;
    valid.payments.allowedWorkerVerifiers = [VERIFIER];
    assert.deepEqual(validateConfig(valid), []);

    const bad = createDefaultConfig();
    bad.payments.crypto = { chainId: 'base-mainnet', workersContractAddress: ZeroAddress };
    bad.payments.minWorkerAttestationLevel = 4 as 3;
    bad.payments.allowedWorkerVerifiers = [];
    const errors = validateConfig(bad);
    assert.ok(errors.some((e) => e.includes('payments.crypto.workersContractAddress')));
    assert.ok(errors.some((e) => e.includes('payments.minWorkerAttestationLevel')));
    assert.ok(errors.some((e) => e.includes('payments.allowedWorkerVerifiers')));

    const badVerifierAddr = createDefaultConfig();
    badVerifierAddr.payments.allowedWorkerVerifiers = ['0x1234'];
    assert.ok(validateConfig(badVerifierAddr).some((e) => e.includes('payments.allowedWorkerVerifiers')));

    // Invalid mixed-case EIP-55 checksum must also be rejected, matching ethers.isAddress() at runtime.
    const badChecksum = createDefaultConfig();
    badChecksum.payments.crypto = {
      chainId: 'base-mainnet',
      workersContractAddress: '0xAbCdEf0123456789aBcDeF0123456789AbCdEf01',
    };
    badChecksum.payments.allowedWorkerVerifiers = ['0xAbCdEf0123456789aBcDeF0123456789AbCdEf01'];
    const checksumErrors = validateConfig(badChecksum);
    assert.ok(checksumErrors.some((e) => e.includes('payments.crypto.workersContractAddress')));
    assert.ok(checksumErrors.some((e) => e.includes('payments.allowedWorkerVerifiers')));

    // Attestation policy without workersContractAddress must be rejected instead of silently no-oping.
    const missingWorkers = createDefaultConfig();
    missingWorkers.payments.minWorkerAttestationLevel = 2;
    assert.ok(
      validateConfig(missingWorkers).some((e) => e.includes('require payments.crypto.workersContractAddress')),
    );
    const missingWorkersVerifiers = createDefaultConfig();
    missingWorkersVerifiers.payments.allowedWorkerVerifiers = [VERIFIER];
    assert.ok(
      validateConfig(missingWorkersVerifiers).some((e) => e.includes('require payments.crypto.workersContractAddress')),
    );
  });
});
