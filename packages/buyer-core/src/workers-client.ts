import { Contract, type AbstractProvider, type AbstractSigner } from 'ethers';
import type { InferenceReceipt } from '@antseed/protocol/inference-receipt';
import { BaseEvmClient, type BaseEvmClientOptions } from './base-evm-client.js';

export interface WorkersClientConfig extends BaseEvmClientOptions {
  rpcUrl: string;
  fallbackRpcUrls?: string[];
  contractAddress: string;
  evmChainId?: number;
}

export interface WorkerPeriod {
  operator: string;
  from: number;
  until: number;
  verifier: string;
  level: number;
  deviceClass: string;
  measurement: string;
  deviceId: string;
}

export interface WorkerPeriodAt {
  found: boolean;
  trusted: boolean;
  period: WorkerPeriod;
}

export interface WorkerStatus {
  operator: string;
  level: number;
  until: number;
}

export interface WorkerVerifierInfo {
  status: number;
  maxLevel: number;
  predecessor: string;
  inherited: number;
  voids: number;
}

export interface ReceiptDeviceInfo {
  level: number;
  deviceClass: string;
  measurement: string;
  deviceId: string;
  verifier: string;
}

export const WORKERS_ABI = [
  'function bindingOf(address worker, address operator) external view returns (bytes32)',
  'function periodCount(address worker) external view returns (uint256)',
  'function periodOf(address worker, uint256 index) external view returns ((address operator, uint48 from, uint48 until, address verifier, uint8 level, bytes32 deviceClass, bytes32 measurement, bytes32 deviceId))',
  'function periodAt(address worker, uint48 at) external view returns (bool found, bool trusted, (address operator, uint48 from, uint48 until, address verifier, uint8 level, bytes32 deviceClass, bytes32 measurement, bytes32 deviceId) period)',
  'function statusAt(address worker, uint48 at) external view returns (address operator, uint8 level, uint48 until)',
  'function status(address worker) external view returns (address operator, uint8 level, uint48 until)',
  'function isLive(address worker, address operator, uint8 minLevel) external view returns (bool)',
  'function wasLiveAt(address worker, address operator, uint8 minLevel, uint48 at) external view returns (bool)',
  'function wasWorkerOf(address worker, address operator, uint48 at) external view returns (bool)',
  'function revokeDigest(address worker, uint256 deadline) external view returns (bytes32)',
  'function verifiers(address) external view returns (uint8 status, uint8 maxLevel, address predecessor, uint32 inherited, uint32 voids)',
  'function machineVoided(address verifier, bytes32 deviceId) external view returns (bool)',
  'function inferenceSigned(bytes metadata, uint256 cumulativeAmount, (bytes32 channelId, uint64 index, address worker, bytes32 requestHash, bytes32 responseHash, uint128 cost, uint128 cumulativeAmount, uint48 servedAt) receipt, bytes32[] siblings, bytes buyerSig, bytes workerSig) external view returns (bool)',
  'function inferenceSettled(bytes metadata, (bytes32 channelId, uint64 index, address worker, bytes32 requestHash, bytes32 responseHash, uint128 cost, uint128 cumulativeAmount, uint48 servedAt) receipt, bytes32[] siblings, bytes workerSig) external view returns (bool)',
  'function deviceBehind((bytes32 channelId, uint64 index, address worker, bytes32 requestHash, bytes32 responseHash, uint128 cost, uint128 cumulativeAmount, uint48 servedAt) receipt) external view returns (uint8 level, bytes32 deviceClass, bytes32 measurement, bytes32 deviceId, address verifier)',
  'function register(address worker, address operator, address verifier, bytes evidence, uint256 deadline, bytes workerSig, bytes operatorSig) external',
  'function revoke(address worker) external',
  'function revokeBySig(address worker, uint256 deadline, bytes signature) external',
] as const;

function decodePeriod(raw: readonly unknown[]): WorkerPeriod {
  return {
    operator: raw[0] as string,
    from: Number(raw[1]),
    until: Number(raw[2]),
    verifier: raw[3] as string,
    level: Number(raw[4]),
    deviceClass: raw[5] as string,
    measurement: raw[6] as string,
    deviceId: raw[7] as string,
  };
}

function toReceiptTuple(r: InferenceReceipt): readonly unknown[] {
  return [r.channelId, r.index, r.worker, r.requestHash, r.responseHash, r.cost, r.cumulativeAmount, r.servedAt];
}

export class WorkersClient extends BaseEvmClient {
  private _cachedContract: Contract | null = null;
  private _cachedContractProvider: AbstractProvider | null = null;

  constructor(config: WorkersClientConfig) {
    super(config.rpcUrl, config.contractAddress, config.fallbackRpcUrls, config.evmChainId, config);
  }

  private _contract(): Contract {
    if (!this._cachedContract || this._cachedContractProvider !== this._provider) {
      this._cachedContract = new Contract(this._contractAddress, WORKERS_ABI, this._provider);
      this._cachedContractProvider = this._provider;
    }
    return this._cachedContract;
  }

  async bindingOf(worker: string, operator: string): Promise<string> {
    return this._contract().getFunction('bindingOf')(worker, operator) as Promise<string>;
  }

  async periodCount(worker: string): Promise<bigint> {
    return this._contract().getFunction('periodCount')(worker) as Promise<bigint>;
  }

  async periodOf(worker: string, index: bigint | number): Promise<WorkerPeriod> {
    return decodePeriod(await this._contract().getFunction('periodOf')(worker, index));
  }

  async periodAt(worker: string, at: number): Promise<WorkerPeriodAt> {
    const raw = await this._contract().getFunction('periodAt')(worker, at);
    return { found: Boolean(raw[0]), trusted: Boolean(raw[1]), period: decodePeriod(raw[2]) };
  }

  async statusAt(worker: string, at: number): Promise<WorkerStatus> {
    const raw = await this._contract().getFunction('statusAt')(worker, at);
    return { operator: raw[0] as string, level: Number(raw[1]), until: Number(raw[2]) };
  }

  async status(worker: string): Promise<WorkerStatus> {
    const raw = await this._contract().getFunction('status')(worker);
    return { operator: raw[0] as string, level: Number(raw[1]), until: Number(raw[2]) };
  }

  async isLive(worker: string, operator: string, minLevel: number): Promise<boolean> {
    return Boolean(await this._contract().getFunction('isLive')(worker, operator, minLevel));
  }

  async wasLiveAt(worker: string, operator: string, minLevel: number, at: number): Promise<boolean> {
    return Boolean(await this._contract().getFunction('wasLiveAt')(worker, operator, minLevel, at));
  }

  async wasWorkerOf(worker: string, operator: string, at: number): Promise<boolean> {
    return Boolean(await this._contract().getFunction('wasWorkerOf')(worker, operator, at));
  }

  async revokeDigest(worker: string, deadline: bigint): Promise<string> {
    return this._contract().getFunction('revokeDigest')(worker, deadline) as Promise<string>;
  }

  async verifiers(verifier: string): Promise<WorkerVerifierInfo> {
    const raw = await this._contract().getFunction('verifiers')(verifier);
    return {
      status: Number(raw[0]),
      maxLevel: Number(raw[1]),
      predecessor: raw[2] as string,
      inherited: Number(raw[3]),
      voids: Number(raw[4]),
    };
  }

  async machineVoided(verifier: string, deviceId: string): Promise<boolean> {
    return Boolean(await this._contract().getFunction('machineVoided')(verifier, deviceId));
  }

  async inferenceSigned(
    metadata: string,
    cumulativeAmount: bigint,
    receipt: InferenceReceipt,
    siblings: readonly string[],
    buyerSig: string,
    workerSig: string,
  ): Promise<boolean> {
    return Boolean(await this._contract().getFunction('inferenceSigned')(
      metadata, cumulativeAmount, toReceiptTuple(receipt), siblings, buyerSig, workerSig,
    ));
  }

  async inferenceSettled(
    metadata: string,
    receipt: InferenceReceipt,
    siblings: readonly string[],
    workerSig: string,
  ): Promise<boolean> {
    return Boolean(await this._contract().getFunction('inferenceSettled')(
      metadata, toReceiptTuple(receipt), siblings, workerSig,
    ));
  }

  async deviceBehind(receipt: InferenceReceipt): Promise<ReceiptDeviceInfo> {
    const raw = await this._contract().getFunction('deviceBehind')(toReceiptTuple(receipt));
    return {
      level: Number(raw[0]),
      deviceClass: raw[1] as string,
      measurement: raw[2] as string,
      deviceId: raw[3] as string,
      verifier: raw[4] as string,
    };
  }

  async register(
    signer: AbstractSigner,
    worker: string,
    operator: string,
    verifier: string,
    evidence: string,
    deadline: bigint,
    workerSig: string,
    operatorSig: string,
  ): Promise<string> {
    return this._execWrite(signer, WORKERS_ABI, 'register', worker, operator, verifier, evidence, deadline, workerSig, operatorSig);
  }

  async revoke(signer: AbstractSigner, worker: string): Promise<string> {
    return this._execWrite(signer, WORKERS_ABI, 'revoke', worker);
  }

  async revokeBySig(signer: AbstractSigner, worker: string, deadline: bigint, signature: string): Promise<string> {
    return this._execWrite(signer, WORKERS_ABI, 'revokeBySig', worker, deadline, signature);
  }
}
