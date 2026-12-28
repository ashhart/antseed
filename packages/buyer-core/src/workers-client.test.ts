import { describe, expect, it, vi } from 'vitest';
import {
  AbiCoder,
  Interface,
  Wallet,
  ZeroHash,
  id,
  keccak256,
  toUtf8Bytes,
  type AbstractProvider,
  type AbstractSigner,
} from 'ethers';
import {
  emptyReceiptTree,
  nextReceiptProof,
  type InferenceReceipt,
} from '@antseed/protocol/inference-receipt';
import { WORKERS_ABI, WorkersClient } from './workers-client.js';

const coder = AbiCoder.defaultAbiCoder();
const iface = new Interface(WORKERS_ABI);
const CONTRACT = `0x${'ab'.repeat(20)}`;
const worker = new Wallet(keccak256(toUtf8Bytes('workers-client-test-worker'))).address;
const operator = new Wallet(keccak256(toUtf8Bytes('workers-client-test-operator'))).address;
const verifier = new Wallet(keccak256(toUtf8Bytes('workers-client-test-verifier'))).address;
const predecessor = new Wallet(keccak256(toUtf8Bytes('workers-client-test-predecessor'))).address;

const deviceClass = id('apple-m4-max');
const measurement = id('runtime-image-v1');
const deviceId = id('machine-01');

const sampleReceipt: InferenceReceipt = {
  channelId: id('channel-1'),
  index: 1n,
  worker,
  requestHash: id('req-1'),
  responseHash: id('res-1'),
  cost: 1_000n,
  cumulativeAmount: 1_000n,
  servedAt: 1_800_000_000,
};

function clientWithCallMock(
  handler: (selector: string, decodedArgs: readonly unknown[]) => string,
  getBlock?: (blockTag: string) => Promise<{ timestamp: number } | null>,
): { client: WorkersClient; calls: Array<{ to: string; data: string }> } {
  const calls: Array<{ to: string; data: string }> = [];
  const provider = {
    call: async (tx: { to?: string; data?: string }) => {
      const to = String(tx.to ?? '');
      const data = String(tx.data ?? '');
      calls.push({ to, data });
      const parsed = iface.parseTransaction({ data });
      if (!parsed) throw new Error(`Unknown selector ${data.slice(0, 10)}`);
      return handler(parsed.selector, parsed.args);
    },
    getBlock: getBlock ?? (async () => ({ timestamp: 1_800_000_123 })),
    getNetwork: async () => ({ chainId: 8453n }),
  } as unknown as AbstractProvider;

  const client = new WorkersClient({
    rpcUrl: 'http://127.0.0.1:1',
    contractAddress: CONTRACT,
    evmChainId: 8453,
  }).withProvider(provider);
  return { client, calls };
}

describe('WorkersClient', () => {
  it('matches every AntseedWorkers.sol 4-byte function selector verbatim', () => {
    const expectedSignatures: Record<string, string> = {
      bindingOf: 'bindingOf(address,address)',
      periodCount: 'periodCount(address)',
      periodOf: 'periodOf(address,uint256)',
      periodAt: 'periodAt(address,uint48)',
      statusAt: 'statusAt(address,uint48)',
      status: 'status(address)',
      isLive: 'isLive(address,address,uint8)',
      wasLiveAt: 'wasLiveAt(address,address,uint8,uint48)',
      wasWorkerOf: 'wasWorkerOf(address,address,uint48)',
      revokeDigest: 'revokeDigest(address,uint256)',
      verifiers: 'verifiers(address)',
      machineVoided: 'machineVoided(address,bytes32)',
      inferenceSigned: 'inferenceSigned(bytes,uint256,(bytes32,uint64,address,bytes32,bytes32,uint128,uint128,uint48),bytes32[],bytes,bytes)',
      inferenceSettled: 'inferenceSettled(bytes,(bytes32,uint64,address,bytes32,bytes32,uint128,uint128,uint48),bytes32[],bytes)',
      deviceBehind: 'deviceBehind((bytes32,uint64,address,bytes32,bytes32,uint128,uint128,uint48))',
      register: 'register(address,address,address,bytes,uint256,bytes,bytes)',
      revoke: 'revoke(address)',
      revokeBySig: 'revokeBySig(address,uint256,bytes)',
    };
    for (const [name, canonical] of Object.entries(expectedSignatures)) {
      expect(iface.getFunction(name)!.selector, name).toBe(id(canonical).slice(0, 10));
    }
  });

  it('encodes and decodes all view methods accurately', async () => {
    const binding = id('binding-1');
    const digest = id('revoke-digest');
    const periodTuple = [operator, 1_800_000_000, 1_800_086_400, verifier, 3, deviceClass, measurement, deviceId];

    const { client, calls } = clientWithCallMock((selector) => {
      switch (selector) {
        case iface.getFunction('bindingOf')!.selector:
          return iface.encodeFunctionResult('bindingOf', [binding]);
        case iface.getFunction('periodCount')!.selector:
          return iface.encodeFunctionResult('periodCount', [2n]);
        case iface.getFunction('periodOf')!.selector:
          return iface.encodeFunctionResult('periodOf', [periodTuple]);
        case iface.getFunction('periodAt')!.selector:
          return iface.encodeFunctionResult('periodAt', [true, true, periodTuple]);
        case iface.getFunction('statusAt')!.selector:
          return iface.encodeFunctionResult('statusAt', [operator, 3, 1_800_086_400]);
        case iface.getFunction('status')!.selector:
          return iface.encodeFunctionResult('status', [operator, 2, 1_800_086_400]);
        case iface.getFunction('isLive')!.selector:
          return iface.encodeFunctionResult('isLive', [true]);
        case iface.getFunction('wasLiveAt')!.selector:
          return iface.encodeFunctionResult('wasLiveAt', [true]);
        case iface.getFunction('wasWorkerOf')!.selector:
          return iface.encodeFunctionResult('wasWorkerOf', [false]);
        case iface.getFunction('revokeDigest')!.selector:
          return iface.encodeFunctionResult('revokeDigest', [digest]);
        case iface.getFunction('verifiers')!.selector:
          return iface.encodeFunctionResult('verifiers', [1, 3, predecessor, 2, 5]);
        case iface.getFunction('machineVoided')!.selector:
          return iface.encodeFunctionResult('machineVoided', [true]);
        case iface.getFunction('inferenceSigned')!.selector:
          return iface.encodeFunctionResult('inferenceSigned', [true]);
        case iface.getFunction('inferenceSettled')!.selector:
          return iface.encodeFunctionResult('inferenceSettled', [false]);
        case iface.getFunction('deviceBehind')!.selector:
          return iface.encodeFunctionResult('deviceBehind', [3, deviceClass, measurement, deviceId, verifier]);
        default:
          throw new Error(`Unexpected selector ${selector}`);
      }
    });

    const expectedPeriod = {
      operator,
      from: 1_800_000_000,
      until: 1_800_086_400,
      verifier,
      level: 3,
      deviceClass,
      measurement,
      deviceId,
    };

    expect(await client.bindingOf(worker, operator)).toBe(binding);
    expect(await client.periodCount(worker)).toBe(2n);
    expect(await client.periodOf(worker, 0)).toEqual(expectedPeriod);
    expect(await client.periodAt(worker, 1_800_000_100)).toEqual({
      found: true,
      trusted: true,
      period: expectedPeriod,
    });
    expect(await client.statusAt(worker, 1_800_000_100)).toEqual({ operator, level: 3, until: 1_800_086_400 });
    expect(await client.status(worker)).toEqual({ operator, level: 2, until: 1_800_086_400 });
    expect(await client.isLive(worker, operator, 2)).toBe(true);
    expect(await client.wasLiveAt(worker, operator, 2, 1_800_000_100)).toBe(true);
    expect(await client.wasWorkerOf(worker, operator, 1_800_000_100)).toBe(false);
    expect(await client.revokeDigest(worker, 1_800_003_600n)).toBe(digest);
    expect(await client.verifiers(verifier)).toEqual({
      status: 1,
      maxLevel: 3,
      predecessor,
      inherited: 2,
      voids: 5,
    });
    expect(await client.machineVoided(verifier, deviceId)).toBe(true);

    const siblings = nextReceiptProof(emptyReceiptTree());
    const buyerSig = `0x${'11'.repeat(65)}`;
    const workerSig = `0x${'22'.repeat(65)}`;
    expect(await client.inferenceSigned('0x1234', 1_000n, sampleReceipt, siblings, buyerSig, workerSig)).toBe(true);
    expect(await client.inferenceSettled('0x1234', sampleReceipt, siblings, workerSig)).toBe(false);
    expect(await client.deviceBehind(sampleReceipt)).toEqual({
      level: 3,
      deviceClass,
      measurement,
      deviceId,
      verifier,
    });
    expect(calls).toHaveLength(15);
    expect(calls.every((c) => c.to.toLowerCase() === CONTRACT.toLowerCase())).toBe(true);
  });

  it('encodes write calls for register, revoke, and revokeBySig', async () => {
    const sentData: string[] = [];
    const txHash = id('tx-hash');
    const provider = {
      getTransactionCount: async () => 0,
      getBlock: async () => ({ timestamp: 1_800_000_000, baseFeePerGas: 1_000_000n }),
      getTransactionReceipt: async () => ({ hash: txHash, status: 1, to: CONTRACT, from: operator }),
      _perform: async () => '0x1',
    } as unknown as AbstractProvider;

    const signer = {
      provider,
      getAddress: async () => operator,
      estimateGas: async () => 100_000n,
      sendTransaction: async (tx: { data?: string }) => {
        sentData.push(String(tx.data ?? ''));
        return { hash: txHash, from: operator, nonce: 0 };
      },
    } as unknown as AbstractSigner;

    const client = new WorkersClient({
      rpcUrl: 'http://127.0.0.1:1',
      contractAddress: CONTRACT,
      evmChainId: 8453,
    }).withProvider(provider);

    const evidence = coder.encode(['bytes32', 'uint48', 'bytes32'], [deviceClass, 1_800_086_400, ZeroHash]);
    const workerSig = `0x${'aa'.repeat(65)}`;
    const operatorSig = '0x';

    expect(await client.register(signer, worker, operator, verifier, evidence, 1_800_003_600n, workerSig, operatorSig)).toBe(txHash);
    expect(await client.revoke(signer, worker)).toBe(txHash);
    expect(await client.revokeBySig(signer, worker, 1_800_003_600n, workerSig)).toBe(txHash);

    expect(sentData.map((data) => iface.parseTransaction({ data })?.name)).toEqual([
      'register',
      'revoke',
      'revokeBySig',
    ]);
  });

  it('returns latest block timestamp and throws when latest block is unavailable or RPC fails', async () => {
    const ok = clientWithCallMock(() => '0x', async () => ({ timestamp: 1_800_123_456 }));
    expect(await ok.client.getLatestBlockTimestamp()).toBe(1_800_123_456);

    const missing = clientWithCallMock(() => '0x', async () => null);
    await expect(missing.client.getLatestBlockTimestamp()).rejects.toThrow('Latest block unavailable');

    const failing = clientWithCallMock(() => '0x', vi.fn().mockRejectedValue(new Error('rpc down')));
    await expect(failing.client.getLatestBlockTimestamp()).rejects.toThrow('rpc down');
  });
});
