import type { Command } from 'commander';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import chalk from 'chalk';
import { isAddress, ZeroAddress } from 'ethers';
import {
  ChannelStore,
  WorkersClient,
  buildStoredReceiptProof,
  makeWorkersDomain,
  resolveChainConfig,
  type ReceiptDeviceInfo,
  type ReceiptProof,
} from '@antseed/node';
import { getGlobalOptions } from '../types.js';
import { loadConfig } from '../../../config/loader.js';
import { resolveBaseRpcUrlOverride } from '../../payment-utils.js';

const BYTES32_PATTERN = /^0x[0-9a-fA-F]{64}$/;

export interface SerializedReceiptProof {
  channelId: string;
  index: number;
  receipt: {
    channelId: string;
    index: string;
    worker: string;
    requestHash: string;
    responseHash: string;
    cost: string;
    cumulativeAmount: string;
    servedAt: number;
  };
  workerSignature: string;
  siblings: string[];
  metadata: string;
  cumulativeAmount: string;
  buyerSignature: string;
}

export interface ReceiptProofVerification {
  workersContract: string;
  inferenceSigned: boolean;
  inferenceSettled: boolean;
  deviceBehind: ReceiptDeviceInfo;
}

export type ReceiptVerifyClient = Pick<WorkersClient, 'inferenceSigned' | 'inferenceSettled' | 'deviceBehind'>;

export interface ExtractSellerReceiptProofOptions {
  dataDir: string;
  channelId: string;
  index: number;
  chainId: number;
  workersContractAddress: string;
  verifyClient?: ReceiptVerifyClient;
  createVerifyClient?: () => ReceiptVerifyClient;
}

export function resolveWorkersContractFlag(
  flagValue: string | undefined,
  configuredAddress: string | undefined,
): string | undefined {
  if (flagValue !== undefined) {
    const trimmed = flagValue.trim();
    if (!trimmed) {
      throw new Error('Invalid AntseedWorkers contract address: --workers must be a non-empty address');
    }
    return trimmed;
  }
  return configuredAddress;
}

export function serializeReceiptProof(proof: ReceiptProof): SerializedReceiptProof {
  return {
    channelId: proof.receipt.channelId,
    index: Number(proof.receipt.index),
    receipt: {
      channelId: proof.receipt.channelId,
      index: proof.receipt.index.toString(),
      worker: proof.receipt.worker,
      requestHash: proof.receipt.requestHash,
      responseHash: proof.receipt.responseHash,
      cost: proof.receipt.cost.toString(),
      cumulativeAmount: proof.receipt.cumulativeAmount.toString(),
      servedAt: proof.receipt.servedAt,
    },
    workerSignature: proof.workerSignature,
    siblings: proof.siblings,
    metadata: proof.metadata,
    cumulativeAmount: proof.cumulativeAmount.toString(),
    buyerSignature: proof.buyerSignature,
  };
}

export async function extractSellerReceiptProof(
  options: ExtractSellerReceiptProofOptions,
): Promise<{ proof: SerializedReceiptProof; verification?: ReceiptProofVerification }> {
  if (!BYTES32_PATTERN.test(options.channelId)) {
    throw new Error(`Invalid channelId "${options.channelId}": expected 0x-prefixed 32-byte hex`);
  }
  if (!Number.isSafeInteger(options.index) || options.index < 1) {
    throw new Error(`Invalid receipt index "${options.index}": expected integer >= 1`);
  }
  if (!isAddress(options.workersContractAddress) || options.workersContractAddress.toLowerCase() === ZeroAddress) {
    throw new Error(`Invalid AntseedWorkers contract address: ${options.workersContractAddress}`);
  }

  const paymentsDir = join(options.dataDir, 'payments');
  const dbPath = join(paymentsDir, 'sessions.db');
  if (!existsSync(dbPath)) {
    throw new Error(`No seller channel database found at ${dbPath}`);
  }

  let proof: ReceiptProof | null;
  let resolvedChannelId: string;
  const store = new ChannelStore(paymentsDir);
  try {
    const channel = store.getChannelIgnoringCase(options.channelId);
    resolvedChannelId = channel?.sessionId ?? options.channelId;
    const domain = makeWorkersDomain(options.chainId, options.workersContractAddress);
    proof = buildStoredReceiptProof(store, domain, resolvedChannelId, options.index);
  } finally {
    store.close();
  }
  if (!proof) {
    throw new Error(`No verified receipt proof found for channel ${resolvedChannelId} index ${options.index}`);
  }
  const serialized = serializeReceiptProof(proof);
  const verifyClient = options.verifyClient ?? options.createVerifyClient?.();
  if (!verifyClient) {
    return { proof: serialized };
  }
  const [inferenceSigned, inferenceSettled, deviceBehind] = await Promise.all([
    verifyClient.inferenceSigned(
      proof.metadata,
      proof.cumulativeAmount,
      proof.receipt,
      proof.siblings,
      proof.buyerSignature,
      proof.workerSignature,
    ),
    verifyClient.inferenceSettled(
      proof.metadata,
      proof.receipt,
      proof.siblings,
      proof.workerSignature,
    ),
    verifyClient.deviceBehind(proof.receipt),
  ]);
  return {
    proof: serialized,
    verification: {
      workersContract: options.workersContractAddress,
      inferenceSigned,
      inferenceSettled,
      deviceBehind,
    },
  };
}

export function registerSellerReceiptProofCommand(sellerCmd: Command): void {
  sellerCmd
    .command('receipt-proof <channelId> <index>')
    .description('Export (and optionally verify on-chain) an inference receipt proof for a channel')
    .option('--workers <address>', 'AntseedWorkers contract address override')
    .option('--rpc-url <url>', 'JSON-RPC URL override for --verify')
    .option('--verify', 'verify the proof against AntseedWorkers on-chain', false)
    .option('--json', 'output as JSON', false)
    .action(async (channelId: string, rawIndex: string, options) => {
      try {
        const globalOpts = getGlobalOptions(sellerCmd);
        const config = await loadConfig(globalOpts.config);
        const rpcOverride = resolveBaseRpcUrlOverride({ flagValue: options.rpcUrl as string | undefined });
        const workersOverride = resolveWorkersContractFlag(
          options.workers as string | undefined,
          config.payments.crypto?.workersContractAddress,
        );
        const chainConfig = resolveChainConfig({
          chainId: config.payments.crypto?.chainId,
          rpcUrl: rpcOverride ?? config.payments.crypto?.rpcUrl,
          ...(rpcOverride ? {} : { fallbackRpcUrls: config.payments.crypto?.fallbackRpcUrls }),
          workersContractAddress: workersOverride,
        });
        const workersAddr = chainConfig.workersContractAddress;
        if (!workersAddr) {
          throw new Error('No AntseedWorkers contract address configured. Set payments.crypto.workersContractAddress or pass --workers <address>.');
        }
        const index = /^\d+$/.test(rawIndex) ? Number(rawIndex) : Number.NaN;
        const result = await extractSellerReceiptProof({
          dataDir: globalOpts.dataDir,
          channelId,
          index,
          chainId: chainConfig.evmChainId,
          workersContractAddress: workersAddr,
          ...(options.verify
            ? {
                createVerifyClient: () => new WorkersClient({
                  rpcUrl: chainConfig.rpcUrl,
                  ...(chainConfig.fallbackRpcUrls ? { fallbackRpcUrls: chainConfig.fallbackRpcUrls } : {}),
                  contractAddress: workersAddr,
                  evmChainId: chainConfig.evmChainId,
                }),
              }
            : {}),
        });
        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        const { proof, verification } = result;
        console.log(chalk.bold(`Inference Receipt Proof #${proof.index}`));
        console.log(`  Channel:    ${proof.channelId}`);
        console.log(`  Worker:     ${proof.receipt.worker}`);
        console.log(`  Cost:       ${proof.receipt.cost} (cumulative ${proof.receipt.cumulativeAmount})`);
        console.log(`  Served at:  ${proof.receipt.servedAt}`);
        console.log(`  Siblings:   ${proof.siblings.length} Merkle hashes`);
        if (verification) {
          console.log(`  Signed:     ${verification.inferenceSigned ? chalk.green('yes') : chalk.red('no')}`);
          console.log(`  Settled:    ${verification.inferenceSettled ? chalk.green('yes') : chalk.yellow('no')}`);
          console.log(`  Device lvl: ${verification.deviceBehind.level} (verifier ${verification.deviceBehind.verifier})`);
        }
      } catch (err) {
        console.error(chalk.red(`Error: ${err instanceof Error ? err.message : String(err)}`));
        process.exit(1);
      }
    });
}
