### Added

- Node, buyer-core, protocol, CLI, Docs: `WorkersClient` and `WorkerRegistrationCache` for `AntseedWorkers`, buyer attestation policy enforcement (`payments.minWorkerAttestationLevel`, `payments.allowedWorkerVerifiers`, failing open by omitting non-conforming or unverified receipts without blocking payment), optional separate `receiptWorkerSigner`, `payments.crypto.workersContractAddress` CLI config wiring, and `antseed seller receipt-proof <channelId> <index> [--verify] [--json]`.
