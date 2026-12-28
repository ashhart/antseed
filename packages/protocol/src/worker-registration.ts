import {
  AbiCoder,
  type SigningKey,
  type TypedDataDomain,
  TypedDataEncoder,
  getAddress,
  isAddress,
  isHexString,
  keccak256,
  toUtf8Bytes,
} from 'ethers';
import {
  WORKER_REGISTER_TYPES,
  WORKER_REVOKE_TYPES,
  WORKER_BINDING_TYPES,
  ATTESTOR_ENDORSEMENT_TYPES,
  ATTESTOR_VOID_TYPES,
  makeAttestorQuorumDomain,
} from './signatures.js';

export {
  WORKER_REGISTER_TYPES,
  WORKER_REVOKE_TYPES,
  WORKER_BINDING_TYPES,
  ATTESTOR_ENDORSEMENT_TYPES,
  ATTESTOR_VOID_TYPES,
  makeAttestorQuorumDomain,
};

/**
 * AntseedWorkers registration, revocation, and attestor-quorum EIP-712 types,
 * signing helpers, and ABI evidence encoders. Browser-pure (ethers only).
 */

export const WORKER_LEVEL_SELF = 1;
export const WORKER_LEVEL_DEVICE = 2;
export const WORKER_LEVEL_MEASURED = 3;

export type WorkerAttestationLevel =
  | typeof WORKER_LEVEL_SELF
  | typeof WORKER_LEVEL_DEVICE
  | typeof WORKER_LEVEL_MEASURED;

export const WORKER_BINDING_TYPEHASH = keccak256(
  toUtf8Bytes('WorkerBinding(uint256 chainId,address registry,address worker,address operator,uint256 period)'),
);

export interface WorkerRegisterMessage {
  worker: string;
  operator: string;
  verifier: string;
  evidenceHash: string;
  period: bigint;
  deadline: bigint;
}

export interface WorkerRevokeMessage {
  worker: string;
  period: bigint;
  registeredAt: bigint | number;
  deadline: bigint;
}

export interface AttestorEndorsementMessage {
  binding: string;
  deviceClass: string;
  measurement: string;
  deviceId: string;
  level: number;
  validUntil: number;
  reportHash: string;
}

export interface AttestorVoidMessage {
  registry: string;
  deviceId: string;
  deadline: bigint;
}

const MAX_UINT48 = 2 ** 48 - 1;
const MAX_UINT256 = (1n << 256n) - 1n;
const SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
const abiCoder = AbiCoder.defaultAbiCoder();

function assertAddress(value: string, label: string): string {
  if (!isAddress(value)) throw new Error(`${label} must be a valid address`);
  return getAddress(value);
}

function assertBytes32(value: string, label: string): string {
  if (!isHexString(value, 32)) throw new Error(`${label} must be a bytes32 hex string`);
  return value.toLowerCase();
}

function assertUint256(value: number | bigint, label: string): bigint {
  const n = typeof value === 'number'
    ? (Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : -1n)
    : value;
  if (n < 0n || n > MAX_UINT256) throw new Error(`${label} must be a uint256`);
  return n;
}

function assertUint48(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_UINT48) {
    throw new Error(`${label} must be a uint48`);
  }
  return value;
}

function assertWorkerLevel(level: number): number {
  if (!Number.isInteger(level) || level < WORKER_LEVEL_SELF || level > WORKER_LEVEL_MEASURED) {
    throw new Error(`level must be ${WORKER_LEVEL_SELF}, ${WORKER_LEVEL_DEVICE}, or ${WORKER_LEVEL_MEASURED}`);
  }
  return level;
}

export function isCanonicalSignature(signature: string): boolean {
  if (!isHexString(signature, 65)) return false;
  const r = BigInt(`0x${signature.slice(2, 66)}`);
  const s = BigInt(`0x${signature.slice(66, 130)}`);
  const v = Number.parseInt(signature.slice(130, 132), 16);
  return r > 0n && r < SECP256K1_ORDER && s > 0n && s <= SECP256K1_HALF_ORDER && (v === 27 || v === 28);
}

/** Mirrors AntseedWorkers.bindingOf. */
export function computeWorkerBinding(
  chainId: number | bigint,
  registry: string,
  worker: string,
  operator: string,
  period: bigint,
): string {
  return keccak256(abiCoder.encode(
    ['bytes32', 'uint256', 'address', 'address', 'address', 'uint256'],
    [
      WORKER_BINDING_TYPEHASH,
      assertUint256(chainId, 'chainId'),
      assertAddress(registry, 'registry'),
      assertAddress(worker, 'worker'),
      assertAddress(operator, 'operator'),
      assertUint256(period, 'period'),
    ],
  ));
}

export function signWorkerRegister(
  signer: { signingKey: SigningKey },
  domain: TypedDataDomain,
  msg: WorkerRegisterMessage,
): string {
  const checked: WorkerRegisterMessage = {
    worker: assertAddress(msg.worker, 'worker'),
    operator: assertAddress(msg.operator, 'operator'),
    verifier: assertAddress(msg.verifier, 'verifier'),
    evidenceHash: assertBytes32(msg.evidenceHash, 'evidenceHash'),
    period: assertUint256(msg.period, 'period'),
    deadline: assertUint256(msg.deadline, 'deadline'),
  };
  return signer.signingKey.sign(TypedDataEncoder.hash(domain, WORKER_REGISTER_TYPES, checked)).serialized;
}

export function signWorkerRevoke(
  signer: { signingKey: SigningKey },
  domain: TypedDataDomain,
  msg: WorkerRevokeMessage,
): string {
  const checked = {
    worker: assertAddress(msg.worker, 'worker'),
    period: assertUint256(msg.period, 'period'),
    registeredAt: assertUint256(msg.registeredAt, 'registeredAt'),
    deadline: assertUint256(msg.deadline, 'deadline'),
  };
  return signer.signingKey.sign(TypedDataEncoder.hash(domain, WORKER_REVOKE_TYPES, checked)).serialized;
}

export function signAttestorEndorsement(
  signer: { signingKey: SigningKey },
  domain: TypedDataDomain,
  msg: AttestorEndorsementMessage,
): string {
  const checked: AttestorEndorsementMessage = {
    binding: assertBytes32(msg.binding, 'binding'),
    deviceClass: assertBytes32(msg.deviceClass, 'deviceClass'),
    measurement: assertBytes32(msg.measurement, 'measurement'),
    deviceId: assertBytes32(msg.deviceId, 'deviceId'),
    level: assertWorkerLevel(msg.level),
    validUntil: assertUint48(msg.validUntil, 'validUntil'),
    reportHash: assertBytes32(msg.reportHash, 'reportHash'),
  };
  return signer.signingKey.sign(TypedDataEncoder.hash(domain, ATTESTOR_ENDORSEMENT_TYPES, checked)).serialized;
}

export function signAttestorVoid(
  signer: { signingKey: SigningKey },
  domain: TypedDataDomain,
  msg: AttestorVoidMessage,
): string {
  const checked: AttestorVoidMessage = {
    registry: assertAddress(msg.registry, 'registry'),
    deviceId: assertBytes32(msg.deviceId, 'deviceId'),
    deadline: assertUint256(msg.deadline, 'deadline'),
  };
  return signer.signingKey.sign(TypedDataEncoder.hash(domain, ATTESTOR_VOID_TYPES, checked)).serialized;
}

export function encodeSelfStatedEvidence(
  deviceClass: string,
  validUntil: number,
  statementHash: string,
): string {
  return abiCoder.encode(
    ['bytes32', 'uint48', 'bytes32'],
    [
      assertBytes32(deviceClass, 'deviceClass'),
      assertUint48(validUntil, 'validUntil'),
      assertBytes32(statementHash, 'statementHash'),
    ],
  );
}

export function encodeAttestorQuorumEvidence(
  deviceClass: string,
  measurement: string,
  deviceId: string,
  level: number,
  validUntil: number,
  reportHash: string,
  signatures: readonly string[],
): string {
  if (!Array.isArray(signatures) || signatures.length === 0 || !signatures.every(isCanonicalSignature)) {
    throw new Error('signatures must be a non-empty list of canonical 65-byte signatures');
  }
  return abiCoder.encode(
    ['bytes32', 'bytes32', 'bytes32', 'uint8', 'uint48', 'bytes32', 'bytes[]'],
    [
      assertBytes32(deviceClass, 'deviceClass'),
      assertBytes32(measurement, 'measurement'),
      assertBytes32(deviceId, 'deviceId'),
      assertWorkerLevel(level),
      assertUint48(validUntil, 'validUntil'),
      assertBytes32(reportHash, 'reportHash'),
      signatures,
    ],
  );
}
