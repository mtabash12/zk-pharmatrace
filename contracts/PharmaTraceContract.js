// Main ZK-PharmaTrace contract.

import {
  SmartContract,
  State,
  Field,
  Bool,
  declareState,
  declareMethods,
  UInt64,
  UInt32,
  Poseidon,
  PublicKey,
  MerkleWitness,
  MerkleMapWitness,
  AccountUpdate,
} from 'o1js';

import {
  DOMAIN_SEPARATOR,
  assertExpirySlotConsistentWithDate,
} from '../data/arcosLoader.js';

// Network timing constants used by the expiry check.
import { Mina } from 'o1js';
function getGenesisConstants() {
  const { genesisTimestamp, slotTime } = Mina.getNetworkConstants();
  return { genesisTimestamp, slotTime };
}

export const MERKLE_TREE_HEIGHT = 8; // up to 128 enrolled entities

export class ManufacturerMerkleWitness extends MerkleWitness(MERKLE_TREE_HEIGHT) {}

// Shared commitment used by the benchmark and all contract paths.
export function computeCommitment(drugId, batchId, manufacturerId, expiryDate, quantity, nonce, ciphertextHash, cidDigest) {
  return Poseidon.hash([
    drugId.value,
    batchId.value,
    manufacturerId.value,
    expiryDate.value,
    quantity.value,
    nonce,
    ciphertextHash,
    cidDigest,
    DOMAIN_SEPARATOR,
  ]);
}

// A and B are benchmark-only paths. productionMode disables them for normal use.
export class PharmaTraceContract extends SmartContract {
  constructor(address, tokenId) {
    super(address, tokenId);
    this.manufacturerRoot = State();
    this.nullifierRoot = State();
    this.owner = State();
    this.transactionCount = State();
    this.productionMode = State();
  }

  init() {
    super.init();
    this.manufacturerRoot.set(Field(0));
    // Set the real empty MerkleMap root after deployment.
    this.nullifierRoot.set(Field(0));
    this.transactionCount.set(Field(0));
    // Keep A/B available until the benchmark setup is finished.
    this.productionMode.set(Bool(false));
    // The deployer becomes the owner.
    this.owner.set(this.sender.getAndRequireSignatureV2());
  }

  // One-way switch that disables the benchmark-only A/B methods.
  async lockToProductionMode() {
    const currentOwner = this.owner.getAndRequireEquals();
    AccountUpdate.createSigned(currentOwner);
    this.productionMode.set(Bool(true));
  }

  // Initialize the nullifier tree once after deployment.
  async initNullifierRoot(emptyRoot) {
    const currentOwner = this.owner.getAndRequireEquals();
    AccountUpdate.createSigned(currentOwner);
    // Refuse a second initialization.
    const current = this.nullifierRoot.getAndRequireEquals();
    current.assertEquals(Field(0));
    this.nullifierRoot.set(emptyRoot);
  }

  // Owner-only update of the enrolled-entity root.
  async updateManufacturerRoot(newRoot) {
    const currentOwner = this.owner.getAndRequireEquals();
    AccountUpdate.createSigned(currentOwner);
    this.manufacturerRoot.set(newRoot);
  }

  // Circuit A: commitment only.
  async verifyCommitment(
    commitment,
    drugId,
    batchId,
    manufacturerId,
    expiryDate,
    quantity,
    nonce,
    ciphertextHash,
    cidDigest,
  ) {
    // A is disabled after the production lock is set.
    this.productionMode.getAndRequireEquals().assertFalse();

    const computed = Poseidon.hash([
      drugId.value,
      batchId.value,
      manufacturerId.value,
      expiryDate.value,
      quantity.value,
      nonce,
      ciphertextHash,
      cidDigest,
      DOMAIN_SEPARATOR,
    ]);
    computed.assertEquals(commitment);

    const count = this.transactionCount.getAndRequireEquals();
    this.transactionCount.set(count.add(1));
  }

  // Circuit B: commitment plus expiry checks.
  async verifyCommitmentAndExpiry(
    commitment,
    drugId,
    batchId,
    manufacturerId,
    expiryDate,
    quantity,
    nonce,
    ciphertextHash,
    cidDigest,
    expirySlot,
  ) {
    // B is disabled after the production lock is set.
    this.productionMode.getAndRequireEquals().assertFalse();

    // Same commitment check as Circuit A.
    const computed = Poseidon.hash([
      drugId.value,
      batchId.value,
      manufacturerId.value,
      expiryDate.value,
      quantity.value,
      nonce,
      ciphertextHash,
      cidDigest,
      DOMAIN_SEPARATOR,
    ]);
    computed.assertEquals(commitment);

    // The supplied slot must still be in the future.
    const currentSlot = this.network.globalSlotSinceGenesis.getAndRequireEquals();
    expirySlot.assertGreaterThan(currentSlot);

    // Bind the private timestamp to the public slot used above.
    const { genesisTimestamp, slotTime } = getGenesisConstants();
    assertExpirySlotConsistentWithDate(expiryDate, expirySlot, genesisTimestamp, slotTime);

    const count = this.transactionCount.getAndRequireEquals();
    this.transactionCount.set(count.add(1));
  }

  // Circuit C: full verification used by the integrated workflow.
  async verifyFull(
    commitment,
    drugId,
    batchId,
    manufacturerId,
    expiryDate,
    quantity,
    nonce,
    ciphertextHash,
    cidDigest,
    expirySlot,
    manufacturerWitness,
    nullifierWitness,
  ) {
    // Check the committed transaction fields.
    const computed = Poseidon.hash([
      drugId.value,
      batchId.value,
      manufacturerId.value,
      expiryDate.value,
      quantity.value,
      nonce,
      ciphertextHash,
      cidDigest,
      DOMAIN_SEPARATOR,
    ]);
    computed.assertEquals(commitment);

    // Reject stale expiry slots.
    const currentSlot = this.network.globalSlotSinceGenesis.getAndRequireEquals();
    expirySlot.assertGreaterThan(currentSlot);

    // Make sure expiryDate belongs to expirySlot.
    const { genesisTimestamp, slotTime } = getGenesisConstants();
    assertExpirySlotConsistentWithDate(expiryDate, expirySlot, genesisTimestamp, slotTime);

    // Bind the reporting entity to the wallet signing this call.
    const signerPubKey = this.sender.getAndRequireSignatureV2();
    const storedRoot = this.manufacturerRoot.getAndRequireEquals();
    const leaf = Poseidon.hash([manufacturerId.value, signerPubKey.x, signerPubKey.isOdd.toField()]);
    const computedRoot = manufacturerWitness.calculateRoot(leaf);
    computedRoot.assertEquals(storedRoot);

    // Nullifier prevents replay of the same commitment and nonce.
    const nullifier = Poseidon.hash([commitment, nonce]);
    const currentNullifierRoot = this.nullifierRoot.getAndRequireEquals();

    // The nullifier must still be unused.
    const [rootBefore, key] = nullifierWitness.computeRootAndKeyV2(Field(0));
    rootBefore.assertEquals(currentNullifierRoot);
    key.assertEquals(nullifier);

    // Mark it spent and store the new root.
    const [newRoot] = nullifierWitness.computeRootAndKeyV2(Field(1));
    this.nullifierRoot.set(newRoot);

    const count = this.transactionCount.getAndRequireEquals();
    this.transactionCount.set(count.add(1));
  }
}

// o1js metadata for state and method arguments.

declareState(PharmaTraceContract, {
  manufacturerRoot: Field,
  nullifierRoot: Field,
  owner: PublicKey,
  transactionCount: Field,
  productionMode: Bool,
});

declareMethods(PharmaTraceContract, {
  initNullifierRoot: [Field],
  updateManufacturerRoot: [Field],
  lockToProductionMode: [],
  verifyCommitment: [
    Field,    // commitment
    UInt64,   // drugId
    UInt64,   // batchId
    UInt64,   // manufacturerId
    UInt64,   // expiryDate
    UInt64,   // quantity
    Field,    // nonce
    Field,    // ciphertextHash
    Field,    // cidDigest
  ],
  verifyCommitmentAndExpiry: [
    Field,    // commitment
    UInt64,   // drugId
    UInt64,   // batchId
    UInt64,   // manufacturerId
    UInt64,   // expiryDate
    UInt64,   // quantity
    Field,    // nonce
    Field,    // ciphertextHash
    Field,    // cidDigest
    UInt32,   // expirySlot
  ],
  verifyFull: [
    Field,                        // commitment
    UInt64,                       // drugId
    UInt64,                       // batchId
    UInt64,                       // manufacturerId
    UInt64,                       // expiryDate
    UInt64,                       // quantity
    Field,                        // nonce
    Field,                        // ciphertextHash
    Field,                        // cidDigest
    UInt32,                       // expirySlot
    ManufacturerMerkleWitness,    // manufacturerWitness
    MerkleMapWitness,             // nullifierWitness
  ],
});
