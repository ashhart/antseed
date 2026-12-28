/**
 * Live Anvil end-to-end integration test bridging the real AntseedWorkers,
 * SelfStatedEvidence, AttestorQuorumEvidence, AntseedChannels, AntseedDeposits,
 * and AntseedStats Solidity contracts with the real TypeScript buyer and seller
 * stacks (BuyerRequestHandler, BuyerPaymentManager, WorkersClient,
 * SellerRequestHandler, SellerPaymentManager, ChainClock, ChannelStore, and
 * buildStoredReceiptProof).
 *
 * Automatically runs whenever Foundry build artifacts for AntseedWorkers exist
 * under `packages/contracts/out` (or `ANTSEED_WORKERS_CONTRACTS_OUT`) and
 * `anvil` is available in PATH.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Contract,
  ContractFactory,
  JsonRpcProvider,
  MaxUint256,
  Wallet,
  id,
  keccak256,
  toUtf8Bytes,
  type InterfaceAbi,
} from 'ethers';
import {
  WORKER_LEVEL_MEASURED,
  computeWorkerBinding,
  encodeAttestorQuorumEvidence,
  encodeSelfStatedEvidence,
  makeAttestorQuorumDomain,
  makeWorkersDomain,
  signAttestorEndorsement,
  signAttestorVoid,
  signWorkerRegister,
} from '@antseed/protocol/inference-receipt';
import { CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1 } from '@antseed/protocol/messages';
import {
  makeDepositsDomain,
  readReceiptRoot,
  signSetOperator,
} from '@antseed/protocol/signatures';
import { BuyerPaymentManager, type BuyerPaymentConfig } from '../src/payments/buyer-payment-manager.js';
import { BuyerPaymentNegotiator } from '../src/payments/buyer-payment-negotiator.js';
import { SellerPaymentManager } from '../src/payments/seller-payment-manager.js';
import { ChannelStore } from '../src/payments/channel-store.js';
import { DepositsClient } from '../src/payments/evm/deposits-client.js';
import { WorkersClient } from '../src/payments/evm/workers-client.js';
import { buildStoredReceiptProof } from '../src/payments/seller-receipt-ledger.js';
import { PaymentMux } from '../src/p2p/payment-mux.js';
import { ProxyMux } from '../src/proxy/proxy-mux.js';
import { VerificationMux } from '../src/verification/verification-mux.js';
import { BuyerRequestHandler } from '../src/buyer-request-handler.js';
import { SellerRequestHandler } from '../src/seller-request-handler.js';
import { ResourceOwnershipStore } from '../src/resources/resource-ownership-store.js';
import { identityFromPrivateKeyHex } from '../src/p2p/identity.js';
import type { Provider } from '../src/interfaces/seller-provider.js';
import type { PeerInfo } from '../src/types/peer.js';
import type { SerializedHttpRequest } from '../src/types/http.js';
import type { SpendingAuthPayload } from '../src/types/protocol.js';
import { connectionPair, wireFrames } from './helpers/framed-connection.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONTRACTS_OUT = process.env['ANTSEED_WORKERS_CONTRACTS_OUT']
  || resolve(__dirname, '../../contracts/out');
const REQUIRED_ARTIFACTS = [
  'AntseedWorkers',
  'SelfStatedEvidence',
  'AttestorQuorumEvidence',
  'AntseedChannels',
  'AntseedDeposits',
  'AntseedStats',
  'AntseedRegistry',
  'AntseedStaking',
  'MockUSDC',
  'MockERC8004Registry',
] as const;
const HAS_WORKERS_ARTIFACT = REQUIRED_ARTIFACTS.every((name) =>
  existsSync(join(CONTRACTS_OUT, `${name}.sol/${name}.json`)),
);
const HAS_ANVIL = spawnSync('anvil', ['--version'], { stdio: 'ignore' }).status === 0;
const CAN_RUN = HAS_WORKERS_ARTIFACT && HAS_ANVIL;

const CHAIN_ID = 31337;
const PRICE = { inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
const REQUEST_COST = 1_200n;
const DEPLOYER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SELLER1_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const SELLER2_PK = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const BUYER1_PK = '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6';
const BUYER2_PK = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a';
const BUYER3_PK = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba';

interface FoundryArtifact {
  abi: InterfaceAbi;
  bytecode: { object: string };
}

function loadArtifact(contractName: string): FoundryArtifact {
  const path = join(CONTRACTS_OUT, `${contractName}.sol/${contractName}.json`);
  return JSON.parse(readFileSync(path, 'utf8')) as FoundryArtifact;
}

async function allocatePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => rejectPort(new Error('Failed to allocate port')));
        return;
      }
      const { port } = addr;
      server.close(() => resolvePort(port));
    });
  });
}

async function waitForRpc(rpcUrl: string, child: ChildProcess): Promise<void> {
  for (let i = 0; i < 80; i += 1) {
    if (child.exitCode !== null) throw new Error(`anvil exited early with code ${child.exitCode}`);
    try {
      const res = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      });
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Timed out waiting for anvil RPC');
}

async function deployContract(signer: Wallet, name: string, ...args: unknown[]): Promise<Contract> {
  const art = loadArtifact(name);
  const factory = new ContractFactory(art.abi, art.bytecode.object, signer);
  const contract = await factory.deploy(...args);
  await contract.waitForDeployment();
  return contract as Contract;
}

async function advanceChainTime(provider: JsonRpcProvider, seconds: number): Promise<number> {
  await provider.send('evm_increaseTime', [seconds]);
  await provider.send('evm_mine', []);
  const block = await provider.getBlock('latest');
  return Number(block!.timestamp);
}

interface LiveStack {
  buyer: BuyerPaymentManager;
  seller: SellerPaymentManager;
  sellerStore: ChannelStore;
  sentAuths: SpendingAuthPayload[];
  channelId: () => string;
  sendChat: (requestId: string) => Promise<void>;
  closeChannel: () => Promise<void>;
  cleanup: () => void;
}

function createLiveStack(params: {
  rpcUrl: string;
  buyerPk: string;
  sellerPk: string;
  depositsAddr: string;
  channelsAddr: string;
  usdcAddr: string;
  identityAddr: string;
  workersAddr: string;
  receiptWorkerSigner?: Wallet;
  minWorkerAttestationLevel?: 1 | 2 | 3;
  allowedWorkerVerifiers?: string[];
}): LiveStack {
  const dir = mkdtempSync(join(tmpdir(), 'antseed-anvil-receipts-'));
  const buyerIdentity = identityFromPrivateKeyHex(params.buyerPk.replace(/^0x/, ''));
  const sellerIdentity = identityFromPrivateKeyHex(params.sellerPk.replace(/^0x/, ''));
  const buyerStore = new ChannelStore(join(dir, 'buyer'));
  const sellerStore = new ChannelStore(join(dir, 'seller'));
  const ownership = new ResourceOwnershipStore(join(dir, 'metering.db'));

  const buyerConfig: BuyerPaymentConfig = {
    rpcUrl: params.rpcUrl,
    depositsContractAddress: params.depositsAddr,
    channelsContractAddress: params.channelsAddr,
    usdcAddress: params.usdcAddr,
    identityRegistryAddress: params.identityAddr,
    workersContractAddress: params.workersAddr,
    ...(params.minWorkerAttestationLevel !== undefined
      ? { minWorkerAttestationLevel: params.minWorkerAttestationLevel }
      : {}),
    ...(params.allowedWorkerVerifiers ? { allowedWorkerVerifiers: params.allowedWorkerVerifiers } : {}),
    chainId: CHAIN_ID,
    defaultAuthDurationSecs: 3600,
    maxPerRequestUsdc: 300_000n,
    maxReserveAmountUsdc: 1_000_000n,
    dataDir: join(dir, 'buyer'),
  };
  const buyer = new BuyerPaymentManager(buyerIdentity, buyerConfig, buyerStore);
  buyer.setSigner(buyerIdentity.wallet);

  const seller = new SellerPaymentManager(sellerIdentity, {
    rpcUrl: params.rpcUrl,
    channelsContractAddress: params.channelsAddr,
    workersContractAddress: params.workersAddr,
    ...(params.receiptWorkerSigner ? { receiptWorkerSigner: params.receiptWorkerSigner } : {}),
    chainId: CHAIN_ID,
    dataDir: join(dir, 'seller'),
    minBudgetPerRequest: '10000',
  }, sellerStore);

  const service = 'chat-model';
  const providerName = 'local-node';
  const provider: Provider = {
    name: providerName,
    services: [service],
    pricing: { defaults: PRICE },
    serviceApiProtocols: { [service]: ['openai-chat-completions'] },
    maxConcurrency: 8,
    getCapacity: () => ({ current: 0, max: 8 }),
    handleRequest: async (request: SerializedHttpRequest) => ({
      requestId: request.requestId,
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({
        id: 'chat',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: `ok:${request.requestId}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1_000, completion_tokens: 100, total_tokens: 1_100 },
      })),
    }),
  };

  const { buyerSide, sellerSide } = connectionPair(false);
  (sellerSide as { hasRemoteCapability: (cap: string) => boolean }).hasRemoteCapability = (cap) =>
    cap === CONNECTION_CAPABILITY_INFERENCE_RECEIPTS_V1;

  const sellerPayment = new PaymentMux(sellerSide);
  const sellerVerification = new VerificationMux(sellerSide);
  sellerPayment.onSpendingAuth((payload) => {
    void seller.handleSpendingAuth(buyerIdentity.peerId, payload, sellerPayment);
  });
  sellerPayment.onCloseChannelRequest((payload) => {
    void seller.handleCloseChannelRequest(buyerIdentity.peerId, payload, sellerPayment)
      .then((res) => sellerPayment.sendCloseChannelResult(res));
  });
  const sellerHandler = new SellerRequestHandler({
    identity: sellerIdentity,
    providers: [provider],
    sellerPaymentManager: seller,
    sessionTracker: null,
    channelsClient: seller.channelsClient,
    announcer: null,
    emit: () => false,
    resourceOwnershipStore: ownership,
  });
  const { mux: sellerProxy } = sellerHandler.handleConnection(sellerSide, buyerIdentity.peerId, sellerPayment, sellerVerification);
  wireFrames(sellerSide, { proxy: sellerProxy, payment: sellerPayment, verification: sellerVerification });

  const sentAuths: SpendingAuthPayload[] = [];
  const negotiator = new BuyerPaymentNegotiator(
    buyerIdentity,
    buyer,
    new DepositsClient({
      rpcUrl: params.rpcUrl,
      contractAddress: params.depositsAddr,
      usdcAddress: params.usdcAddr,
      evmChainId: CHAIN_ID,
    }),
    seller.channelsClient,
    buyerStore,
    {},
    { emit: () => false },
  );
  const buyerPayment = negotiator.getOrCreatePaymentMux(sellerIdentity.peerId, buyerSide);
  const origSend = buyerPayment.sendSpendingAuth.bind(buyerPayment);
  buyerPayment.sendSpendingAuth = (payload: SpendingAuthPayload) => {
    sentAuths.push(payload);
    origSend(payload);
  };
  const buyerProxy = new ProxyMux(buyerSide);
  const buyerVerification = new VerificationMux(buyerSide);
  wireFrames(buyerSide, { proxy: buyerProxy, payment: buyerPayment, verification: buyerVerification });

  const buyerHandler = new BuyerRequestHandler({ requestTimeoutMs: 60_000 }, {
    localPeerId: buyerIdentity.peerId,
    negotiator,
    verificationStorage: null,
    verificationSampler: null,
    getConnection: async () => buyerSide,
    getMux: () => buyerProxy,
    getVerificationMux: () => buyerVerification,
    registerPaymentMux: () => {},
  });

  const peer: PeerInfo = {
    peerId: sellerIdentity.peerId,
    lastSeen: Date.now(),
    providers: [providerName],
    providerPricing: { [providerName]: { defaults: PRICE, services: { [service]: PRICE } } },
    providerServiceApiProtocols: { [providerName]: { services: { [service]: ['openai-chat-completions'] } } },
  };

  return {
    buyer,
    seller,
    sellerStore,
    sentAuths,
    channelId: () => buyer.getActiveSession(sellerIdentity.peerId)!.sessionId,
    sendChat: async (requestId: string) => {
      const req: SerializedHttpRequest = {
        requestId,
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'content-type': 'application/json', 'x-antseed-service': service, 'x-antseed-provider': providerName },
        body: Buffer.from(JSON.stringify({ model: service, messages: [{ role: 'user', content: requestId }], max_tokens: 100 })),
      };
      const res = await buyerHandler.sendRequest(peer, req);
      expect(res.statusCode).toBe(200);
      for (let round = 0; round < 5; round += 1) {
        await negotiator.drainPendingNeedAuth();
        await new Promise((r) => setTimeout(r, 30));
      }
    },
    closeChannel: async () => {
      const res = await negotiator.requestChannelClose(sellerIdentity.peerId, buyerSide);
      expect(res.status).toBe('closed');
    },
    cleanup: () => {
      negotiator.cleanup();
      buyerStore.close();
      sellerStore.close();
      ownership.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe.skipIf(!CAN_RUN)('live Anvil AntseedWorkers + AntseedChannels + real buyer/seller stack', () => {
  let anvilProc: ChildProcess;
  let rpcUrl: string;
  let provider: JsonRpcProvider;
  let deployer: Wallet;
  let seller1: Wallet;
  let seller2: Wallet;
  let attestors: Wallet[];

  let usdcAddr: string;
  let identityAddr: string;
  let depositsAddr: string;
  let channelsAddr: string;
  let workersAddr: string;
  let selfStatedAddr: string;
  let quorumAddr: string;
  let quorumContract: Contract;
  let workersClient: WorkersClient;

  beforeAll(async () => {
    const port = await allocatePort();
    rpcUrl = `http://127.0.0.1:${port}`;
    anvilProc = spawn('anvil', ['--port', String(port), '--chain-id', String(CHAIN_ID), '--silent', '--base-fee', '0', '--gas-price', '0'], {
      stdio: 'ignore',
    });
    await waitForRpc(rpcUrl, anvilProc);

    provider = new JsonRpcProvider(rpcUrl, CHAIN_ID, { staticNetwork: true, cacheTimeout: -1 });
    deployer = new Wallet(DEPLOYER_PK, provider);
    seller1 = new Wallet(SELLER1_PK, provider);
    seller2 = new Wallet(SELLER2_PK, provider);

    attestors = [
      new Wallet(keccak256(toUtf8Bytes('anvil-attestor-1'))),
      new Wallet(keccak256(toUtf8Bytes('anvil-attestor-2'))),
      new Wallet(keccak256(toUtf8Bytes('anvil-attestor-3'))),
    ].sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1));

    const usdc = await deployContract(deployer, 'MockUSDC');
    const identity = await deployContract(deployer, 'MockERC8004Registry');
    const registry = await deployContract(deployer, 'AntseedRegistry');
    const staking = await deployContract(deployer, 'AntseedStaking', await usdc.getAddress(), await registry.getAddress());
    const deposits = await deployContract(deployer, 'AntseedDeposits', await usdc.getAddress());
    const channels = await deployContract(deployer, 'AntseedChannels', await registry.getAddress());
    const stats = await deployContract(deployer, 'AntseedStats');

    usdcAddr = await usdc.getAddress();
    identityAddr = await identity.getAddress();
    depositsAddr = await deposits.getAddress();
    channelsAddr = await channels.getAddress();

    await (await registry.setChannels(channelsAddr)).wait();
    await (await registry.setDeposits(depositsAddr)).wait();
    await (await registry.setStaking(await staking.getAddress())).wait();
    await (await registry.setStats(await stats.getAddress())).wait();
    await (await registry.setIdentityRegistry(identityAddr)).wait();
    await (await registry.setProtocolReserve('0x0000000000000000000000000000000000000fee')).wait();
    await (await deposits.setRegistry(await registry.getAddress())).wait();
    await (await stats.setWriter(channelsAddr, true)).wait();

    // Stake both sellers.
    for (const s of [seller1, seller2]) {
      const idAsSeller = identity.connect(s) as Contract;
      const agentId = await idAsSeller.register.staticCall();
      await (await idAsSeller.register()).wait();
      await (await usdc.mint(s.address, 10_000_000n)).wait();
      await (await (usdc.connect(s) as Contract).approve(await staking.getAddress(), 10_000_000n)).wait();
      await (await (staking.connect(s) as Contract).stake(agentId, 10_000_000n)).wait();
    }

    // Fund all 3 buyers on AntseedDeposits.
    for (const buyerPk of [BUYER1_PK, BUYER2_PK, BUYER3_PK]) {
      const buyerW = new Wallet(buyerPk, provider);
      await (await (identity.connect(buyerW) as Contract).register()).wait();
      await (await deposits.setCreditLimitOverride(buyerW.address, MaxUint256)).wait();
      const operator = '0x00000000000000000000000000000000000b0b0b';
      const nonce = BigInt(await deposits.getOperatorNonce(buyerW.address));
      const opSig = await signSetOperator(buyerW, makeDepositsDomain(CHAIN_ID, depositsAddr), { operator, nonce });
      await (await deposits.setOperator(buyerW.address, operator, nonce, opSig)).wait();
      await (await usdc.mint(deployer.address, 50_000_000n)).wait();
      await (await usdc.approve(depositsAddr, 50_000_000n)).wait();
      await (await deposits.deposit(buyerW.address, 50_000_000n)).wait();
    }

    // Deploy AntseedWorkers + SelfStatedEvidence + 2-of-3 AttestorQuorumEvidence.
    const workers = await deployContract(deployer, 'AntseedWorkers', channelsAddr);
    const selfStated = await deployContract(deployer, 'SelfStatedEvidence');
    quorumContract = await deployContract(deployer, 'AttestorQuorumEvidence', attestors.map((a) => a.address), 2);

    workersAddr = await workers.getAddress();
    selfStatedAddr = await selfStated.getAddress();
    quorumAddr = await quorumContract.getAddress();

    await (await workers.approveVerifier(selfStatedAddr, 1)).wait();
    await (await workers.approveVerifier(quorumAddr, 3)).wait();

    workersClient = new WorkersClient({
      rpcUrl,
      contractAddress: workersAddr,
      evmChainId: CHAIN_ID,
      cacheTimeout: -1,
    });
  }, 60_000);

  afterAll(() => {
    provider?.destroy();
    anvilProc?.kill('SIGTERM');
  });

  it('proves Level 1 direct-seller receipts through real AntseedChannels settlement, AntseedStats, and AntseedWorkers', async () => {
    const nowSecs = await workersClient.getLatestBlockTimestamp();
    const deviceClass = id('mlx/macos-arm64/apple-m4-max-64gb');
    const statementHash = id('self-statement-1');
    const evidence = encodeSelfStatedEvidence(deviceClass, nowSecs + 7_200, statementHash);
    const deadline = BigInt(nowSecs + 600);
    const domain = makeWorkersDomain(CHAIN_ID, workersAddr);
    const period = await workersClient.periodCount(seller1.address);
    const regMsg = {
      worker: seller1.address,
      operator: seller1.address,
      verifier: selfStatedAddr,
      evidenceHash: keccak256(evidence),
      period,
      deadline,
    };
    const sig = signWorkerRegister(seller1, domain, regMsg);
    await workersClient.register(deployer, seller1.address, seller1.address, selfStatedAddr, evidence, deadline, sig, sig);

    const stack = createLiveStack({
      rpcUrl,
      buyerPk: BUYER1_PK,
      sellerPk: SELLER1_PK,
      depositsAddr,
      channelsAddr,
      usdcAddr,
      identityAddr,
      workersAddr,
    });
    try {
      await stack.sendChat('l1-req-1');
      await stack.sendChat('l1-req-2');
      const channelId = stack.channelId();
      expect(stack.seller.getInferenceReceiptCount(channelId)).toBe(2);

      // Advance chain time past servedAt so AntseedWorkers considers the period final.
      await advanceChainTime(provider, 2);

      const proof1 = stack.seller.getInferenceProof(channelId, 1)!;
      const proof2 = stack.seller.getInferenceProof(channelId, 2)!;
      expect(proof1).not.toBeNull();
      expect(proof2).not.toBeNull();
      expect(proof1.receipt.cost).toBe(REQUEST_COST);

      // Verify signed proofs on-chain BEFORE settlement.
      expect(await workersClient.inferenceSigned(
        proof1.metadata, proof1.cumulativeAmount, proof1.receipt, proof1.siblings, proof1.buyerSignature, proof1.workerSignature,
      )).toBe(true);
      expect(await workersClient.inferenceSigned(
        proof2.metadata, proof2.cumulativeAmount, proof2.receipt, proof2.siblings, proof2.buyerSignature, proof2.workerSignature,
      )).toBe(true);
      expect(await workersClient.inferenceSettled(
        proof1.metadata, proof1.receipt, proof1.siblings, proof1.workerSignature,
      )).toBe(false);

      // Cooperatively close the channel on real AntseedChannels (calls AntseedStats with metadata v6!).
      await stack.closeChannel();
      await advanceChainTime(provider, 2);

      // Reconstruct offline proof from closed SQLite store and verify both inferenceSettled and deviceBehind on-chain!
      const storedProof2 = buildStoredReceiptProof(stack.sellerStore, domain, channelId, 2)!;
      expect(storedProof2).not.toBeNull();
      expect(await workersClient.inferenceSigned(
        storedProof2.metadata, storedProof2.cumulativeAmount, storedProof2.receipt, storedProof2.siblings, storedProof2.buyerSignature, storedProof2.workerSignature,
      )).toBe(true);
      expect(await workersClient.inferenceSettled(
        storedProof2.metadata, storedProof2.receipt, storedProof2.siblings, storedProof2.workerSignature,
      )).toBe(true);

      const device = await workersClient.deviceBehind(storedProof2.receipt);
      expect(device.level).toBe(1);
      expect(device.deviceClass.toLowerCase()).toBe(deviceClass.toLowerCase());
      expect(device.verifier.toLowerCase()).toBe(selfStatedAddr.toLowerCase());
    } finally {
      stack.cleanup();
    }
  }, 60_000);

  it('proves Level 3 separate hardware worker with AttestorQuorumEvidence, enforces buyer policy, and enforces hardened voidDevice', async () => {
    const workerKey = new Wallet(keccak256(toUtf8Bytes('anvil-h100-worker-key')));
    const nowSecs = await workersClient.getLatestBlockTimestamp();
    const deviceClass = id('cuda/linux-x86_64/nvidia-h100-80gb');
    const measurement = id('confidential-runtime-image-v1');
    const deviceId = id('h100-machine-serial-42');
    const reportHash = id('attestation-report-42');
    const validUntil = nowSecs + 7_200;

    const period = await workersClient.periodCount(workerKey.address);
    const binding = computeWorkerBinding(CHAIN_ID, workersAddr, workerKey.address, seller2.address, period);
    expect((await workersClient.bindingOf(workerKey.address, seller2.address)).toLowerCase()).toBe(binding.toLowerCase());

    const quorumDomain = makeAttestorQuorumDomain(CHAIN_ID, quorumAddr);
    const endorsement = {
      binding,
      deviceClass,
      measurement,
      deviceId,
      level: WORKER_LEVEL_MEASURED,
      validUntil,
      reportHash,
    };
    // 2-of-3 attestor signatures in ascending signer order.
    const aSig0 = signAttestorEndorsement(attestors[0]!, quorumDomain, endorsement);
    const aSig2 = signAttestorEndorsement(attestors[2]!, quorumDomain, endorsement);
    const evidence = encodeAttestorQuorumEvidence(
      deviceClass,
      measurement,
      deviceId,
      WORKER_LEVEL_MEASURED,
      validUntil,
      reportHash,
      [aSig0, aSig2],
    );

    const deadline = BigInt(nowSecs + 600);
    const workersDomain = makeWorkersDomain(CHAIN_ID, workersAddr);
    const regMsg = {
      worker: workerKey.address,
      operator: seller2.address,
      verifier: quorumAddr,
      evidenceHash: keccak256(evidence),
      period,
      deadline,
    };
    const workerSig = signWorkerRegister(workerKey, workersDomain, regMsg);
    const operatorSig = signWorkerRegister(seller2, workersDomain, regMsg);
    await workersClient.register(deployer, workerKey.address, seller2.address, quorumAddr, evidence, deadline, workerSig, operatorSig);

    // Live buyer requiring minWorkerAttestationLevel: 2 and allowedWorkerVerifiers: [quorumAddr].
    const stack = createLiveStack({
      rpcUrl,
      buyerPk: BUYER2_PK,
      sellerPk: SELLER2_PK,
      depositsAddr,
      channelsAddr,
      usdcAddr,
      identityAddr,
      workersAddr,
      receiptWorkerSigner: workerKey,
      minWorkerAttestationLevel: 2,
      allowedWorkerVerifiers: [quorumAddr],
    });

    let settledProof!: ReturnType<typeof buildStoredReceiptProof>;
    try {
      await stack.sendChat('l3-req-1');
      const channelId = stack.channelId();
      expect(stack.seller.getInferenceReceiptCount(channelId)).toBe(1);
      expect(readReceiptRoot(stack.sentAuths.at(-1)!.metadata)).toBeDefined();

      await stack.closeChannel();
      await advanceChainTime(provider, 2);

      settledProof = buildStoredReceiptProof(stack.sellerStore, workersDomain, channelId, 1)!;
      expect(settledProof).not.toBeNull();
      expect(settledProof.receipt.worker.toLowerCase()).toBe(workerKey.address.toLowerCase());
      expect(await workersClient.inferenceSigned(
        settledProof.metadata, settledProof.cumulativeAmount, settledProof.receipt, settledProof.siblings, settledProof.buyerSignature, settledProof.workerSignature,
      )).toBe(true);
      expect(await workersClient.inferenceSettled(
        settledProof.metadata, settledProof.receipt, settledProof.siblings, settledProof.workerSignature,
      )).toBe(true);

      const device = await workersClient.deviceBehind(settledProof.receipt);
      expect(device.level).toBe(3);
      expect(device.deviceClass.toLowerCase()).toBe(deviceClass.toLowerCase());
      expect(device.measurement.toLowerCase()).toBe(measurement.toLowerCase());
      expect(device.deviceId.toLowerCase()).toBe(deviceId.toLowerCase());
      expect(device.verifier.toLowerCase()).toBe(quorumAddr.toLowerCase());
    } finally {
      stack.cleanup();
    }

    // Hardened AttestorQuorumEvidence.voidDevice checks:
    // 1. Expired void deadline reverts.
    const currentSecs = await workersClient.getLatestBlockTimestamp();
    const expiredDeadline = BigInt(currentSecs - 1);
    const expiredSigs = [
      signAttestorVoid(attestors[0]!, quorumDomain, { registry: workersAddr, deviceId, deadline: expiredDeadline }),
      signAttestorVoid(attestors[1]!, quorumDomain, { registry: workersAddr, deviceId, deadline: expiredDeadline }),
    ];
    await expect(quorumContract.voidDevice(workersAddr, deviceId, expiredDeadline, expiredSigs)).rejects.toThrow();

    // 2. Cross-registry replay (signed for a different registry address) reverts.
    const validVoidDeadline = BigInt(currentSecs + 600);
    const wrongRegistry = `0x${'de'.repeat(20)}`;
    const crossRegSigs = [
      signAttestorVoid(attestors[0]!, quorumDomain, { registry: wrongRegistry, deviceId, deadline: validVoidDeadline }),
      signAttestorVoid(attestors[1]!, quorumDomain, { registry: wrongRegistry, deviceId, deadline: validVoidDeadline }),
    ];
    await expect(quorumContract.voidDevice(workersAddr, deviceId, validVoidDeadline, crossRegSigs)).rejects.toThrow();

    // 3. Valid 2-of-3 voidDevice succeeds on-chain.
    const validVoidSigs = [
      signAttestorVoid(attestors[0]!, quorumDomain, { registry: workersAddr, deviceId, deadline: validVoidDeadline }),
      signAttestorVoid(attestors[1]!, quorumDomain, { registry: workersAddr, deviceId, deadline: validVoidDeadline }),
    ];
    await (await quorumContract.voidDevice(workersAddr, deviceId, validVoidDeadline, validVoidSigs)).wait();
    expect(await workersClient.machineVoided(quorumAddr, deviceId)).toBe(true);

    // Device claim is retroactively stripped to level 0, while historical signed + settled payment proof stays valid!
    const deviceAfterVoid = await workersClient.deviceBehind(settledProof!.receipt);
    expect(deviceAfterVoid.level).toBe(0);
    expect(await workersClient.inferenceSigned(
      settledProof!.metadata, settledProof!.cumulativeAmount, settledProof!.receipt, settledProof!.siblings, settledProof!.buyerSignature, settledProof!.workerSignature,
    )).toBe(true);
    expect(await workersClient.inferenceSettled(
      settledProof!.metadata, settledProof!.receipt, settledProof!.siblings, settledProof!.workerSignature,
    )).toBe(true);

    // A fresh buyer enforcing minWorkerAttestationLevel: 2 now omits receipts from the voided worker, yet STILL PAYS!
    const postVoidStack = createLiveStack({
      rpcUrl,
      buyerPk: BUYER3_PK,
      sellerPk: SELLER2_PK,
      depositsAddr,
      channelsAddr,
      usdcAddr,
      identityAddr,
      workersAddr,
      receiptWorkerSigner: workerKey,
      minWorkerAttestationLevel: 2,
      allowedWorkerVerifiers: [quorumAddr],
    });
    try {
      await postVoidStack.sendChat('after-void-req-1');
      const chId = postVoidStack.channelId();
      expect(readReceiptRoot(postVoidStack.sentAuths.at(-1)!.metadata)).toBeUndefined();
      expect(postVoidStack.seller.getInferenceReceiptCount(chId)).toBe(0);
      expect(BigInt(postVoidStack.sentAuths.at(-1)!.cumulativeAmount)).toBe(REQUEST_COST);
    } finally {
      postVoidStack.cleanup();
    }
  }, 60_000);
});
