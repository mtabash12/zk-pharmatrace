// Functional adversarial regression tests.

import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import {
  Mina,
  PrivateKey,
  AccountUpdate,
  Field,
  UInt64,
  UInt32,
  MerkleTree,
  MerkleMap,
  Poseidon,
  ZkProgram,
  Struct,
  verify,
} from 'o1js';

import {
  PharmaTraceContract,
  ManufacturerMerkleWitness,
  MERKLE_TREE_HEIGHT,
  computeCommitment,
} from '../../contracts/PharmaTraceContract.js';

import {
  loadTransactionSource,
  mapARCOSToPharmaTraceTransaction,
  buildAuthorizedManufacturerSet,
  buildAuthorizedManufacturerLeaf,
  encodeToUInt64Safe,
  generateNonce,
  deriveExpirySlot,
  hashToField,
} from '../../data/arcosLoader.js';

const results = [];

// JSON.stringify does not handle BigInt values.
function stableStringify(obj) {
  return JSON.stringify(obj, (_key, value) => (typeof value === 'bigint' ? value.toString() : value));
}

function record(attack, mechanism, expected, passed, detail) {
  const entry = {
    attack,
    mechanism,
    expected,
    result: passed ? `${expected} \u2705` : `NOT ${expected} \u274c`,
    passed,
    detail: detail?.slice(0, 200),
  };
  results.push(entry);
  console.log(`  [${passed ? 'PASS' : 'FAIL'}] ${attack} -- ${entry.result}`);
  return entry;
}

// Run an action and report whether it was rejected.
async function expectRejected(fn) {
  try {
    await fn();
    return { rejected: false, message: null };
  } catch (err) {
    return { rejected: true, message: err.message || String(err) };
  }
}

async function main() {
  console.log('--------------------------------------------------');
  console.log(' Experiment 4: Security Validation (real contract)');
  console.log('--------------------------------------------------\n');

  {
    class WrongKeyPublicInput extends Struct({ commitment: Field }) {}

    const ProgramX = ZkProgram({
      name: 'security-test-program-x',
      publicInput: WrongKeyPublicInput,
      methods: {
        verifySecret: {
          privateInputs: [UInt64],
          async method(publicInput, secret) {
            Poseidon.hash([secret.value]).assertEquals(publicInput.commitment);
          },
        },
      },
    });

    // ProgramY has a different circuit, so it gets a different verification key.
    const ProgramY = ZkProgram({
      name: 'security-test-program-y',
      publicInput: WrongKeyPublicInput,
      methods: {
        verifySecret: {
          privateInputs: [UInt64, UInt64],
          async method(publicInput, secret, salt) {
            Poseidon.hash([secret.value, salt.value]).assertEquals(publicInput.commitment);
          },
        },
      },
    });

    const { verificationKey: vkX } = await ProgramX.compile();
    const { verificationKey: vkY } = await ProgramY.compile();

    const secret = UInt64.from(123456789n);
    const commitment = Poseidon.hash([secret.value]);
    const validProof = await ProgramX.verifySecret({ commitment }, secret);

    // First make sure the proof is valid under the matching key.
    const sanityOk = await verify(validProof, vkX);
    if (!sanityOk) throw new Error('Sanity check failed: a genuinely valid proof did not verify under its own key.');

    const acceptedUnderWrongKey = await verify(validProof, vkY);
    const correctlyRejected = acceptedUnderWrongKey === false;
    record(
      'Wrong Verification Key',
      'Verify a real, valid proof from ProgramX against ProgramY\u2019s (structurally different circuit) verification key',
      'Rejected',
      correctlyRejected,
      correctlyRejected ? 'verify() returned false for the mismatched key, as required' : 'verify() returned true -- accepted a proof under the WRONG key'
    );
  }

  // Shared setup for the contract-level scenarios.
  const { records: sourceRecords, sourcePath } = loadTransactionSource({ count: 1000 });
  const authorizedDeaNos = buildAuthorizedManufacturerSet(sourceRecords, 3);
  const authorizedManufacturerIds = authorizedDeaNos.map((dea) => encodeToUInt64Safe(`DEA:${dea}`));

  const Local = await Mina.LocalBlockchain({ proofsEnabled: false });
  Mina.setActiveInstance(Local);

  const deployerKey = Local.testAccounts[0].key;
  const deployerAccount = Local.testAccounts[0];

  // Enrollment leaves bind reporter IDs to their signing wallets.
  const tree = new MerkleTree(MERKLE_TREE_HEIGHT);
  const manufacturerKeys = new Map(); // DEA number -> signing key pair
  authorizedManufacturerIds.forEach((id, i) => {
    const account = Local.testAccounts[i + 1]; // account 0 is the deployer
    manufacturerKeys.set(authorizedDeaNos[i], { privateKey: account.key, publicKey: account });
    tree.setLeaf(BigInt(i), buildAuthorizedManufacturerLeaf(Field(id), account));
  });
  const manufacturerRoot = tree.getRoot();

  // Pick a spare account for unauthorized-wallet checks.
  const attackerIndex = Math.min(authorizedDeaNos.length + 1, Local.testAccounts.length - 1);
  const attackerAccount = Local.testAccounts[attackerIndex];
  const attackerKey = attackerAccount.key;

  const eligibleRecords = sourceRecords.filter((r) => authorizedDeaNos.includes(r.reporterDeaNo));
  const unauthorizedRecords = sourceRecords.filter((r) => !authorizedDeaNos.includes(r.reporterDeaNo));
  if (eligibleRecords.length === 0) throw new Error('No eligible (authorized) records found in sample.');

  console.log('Compiling PharmaTraceContract (proofsEnabled: false -- logic-only)...');
  await PharmaTraceContract.compile({ proofsEnabled: false });

  const zkAppPrivateKey = PrivateKey.random();
  const zkAppAddress = zkAppPrivateKey.toPublicKey();
  const zkApp = new PharmaTraceContract(zkAppAddress);

  console.log('Deploying contract + setting manufacturer root + nullifier root...\n');
  const deployTxn = await Mina.transaction(deployerAccount, async () => {
    AccountUpdate.fundNewAccount(deployerAccount);
    await zkApp.deploy();
  });
  await deployTxn.prove();
  await deployTxn.sign([deployerKey, zkAppPrivateKey]).send();

  const setRootTxn = await Mina.transaction(deployerAccount, async () => {
    await zkApp.updateManufacturerRoot(manufacturerRoot);
  });
  await setRootTxn.prove();
  await setRootTxn.sign([deployerKey]).send();

  const nullifierMap = new MerkleMap();
  const initNullTxn = await Mina.transaction(deployerAccount, async () => {
    await zkApp.initNullifierRoot(nullifierMap.getRoot());
  });
  await initNullTxn.prove();
  await initNullTxn.sign([deployerKey]).send();

  function buildTx(record, { expiredOffsetDays = null } = {}) {
    const mapped = mapARCOSToPharmaTraceTransaction(record);
    const drugId = UInt64.from(mapped.drugId);
    const batchId = UInt64.from(mapped.batchId);
    const manufacturerId = UInt64.from(mapped.manufacturerId);
    const expiryDateMs =
      expiredOffsetDays !== null
        ? BigInt(Date.now()) - BigInt(expiredOffsetDays) * 86400n * 1000n
        : BigInt(Date.now()) + 730n * 86400n * 1000n;
    const expiryDate = UInt64.from(expiryDateMs < 0n ? 0n : expiryDateMs);
    const expirySlot = UInt32.from(deriveExpirySlot(expiryDateMs, Mina.getNetworkConstants()));
    const quantity = UInt64.from(mapped.quantity);
    const nonce = generateNonce();
    // Derive reference fields from the current source record.
    const canonicalPayload = Buffer.from(
      JSON.stringify(
        { ...mapped, ndc: record.ndc, reporterDeaNo: record.reporterDeaNo },
        (_key, value) => (typeof value === 'bigint' ? value.toString() : value)
      )
    );
    const ciphertextHash = hashToField(canonicalPayload);
    const cidDigest = hashToField(Buffer.from(`stand-in-cid:${canonicalPayload.toString('hex')}`));
    const commitment = computeCommitment(drugId, batchId, manufacturerId, expiryDate, quantity, nonce, ciphertextHash, cidDigest);
    return { drugId, batchId, manufacturerId, expiryDate, expirySlot, quantity, nonce, ciphertextHash, cidDigest, commitment };
  }

  function signerForRecord(record) {
    const signer = manufacturerKeys.get(record.reporterDeaNo);
    if (!signer) throw new Error(`No enrolled wallet for ${record.reporterDeaNo}`);
    return signer;
  }

  {
    const tx = buildTx(eligibleRecords[0]);
    const forgedCommitment = tx.commitment.add(1);
    const { rejected, message } = await expectRejected(() =>
      Mina.transaction(deployerAccount, async () => {
        await zkApp.verifyCommitment(
          forgedCommitment, tx.drugId, tx.batchId, tx.manufacturerId, tx.expiryDate, tx.quantity, tx.nonce, tx.ciphertextHash, tx.cidDigest
        );
      }).then((t) => t.prove()).then((t) => t?.sign?.([deployerKey]).send())
    );
    record('Tampered Commitment', 'Submit commitment != Poseidon(real fields) to verifyCommitment()', 'Rejected', rejected, message);
  }

  {
    const tx = buildTx(eligibleRecords[0], { expiredOffsetDays: 400 });
    const { rejected, message } = await expectRejected(() =>
      Mina.transaction(deployerAccount, async () => {
        await zkApp.verifyCommitmentAndExpiry(
          tx.commitment, tx.drugId, tx.batchId, tx.manufacturerId, tx.expiryDate, tx.quantity, tx.nonce, tx.ciphertextHash, tx.cidDigest, tx.expirySlot
        );
      }).then((t) => t.prove()).then((t) => t?.sign?.([deployerKey]).send())
    );
    record('Past / Stale Expiry Slot', 'expirySlot derived from a past expiryDate, passed to verifyCommitmentAndExpiry()', 'Rejected', rejected, message);
  }

  {
    const baseRecord = unauthorizedRecords[0] ?? sourceRecords[0];
    const mapped = mapARCOSToPharmaTraceTransaction(baseRecord);
    const drugId = UInt64.from(mapped.drugId);
    const batchId = UInt64.from(mapped.batchId);

    let unauthorizedManufacturerId;
    if (unauthorizedRecords.length > 0) {
      // Use a source record whose reporter is not enrolled.
      unauthorizedManufacturerId = UInt64.from(mapped.manufacturerId);
    } else {
      // If none exists, clone a record and replace only its reporter ID.
      let candidate;
      let attempt = 0;
      do {
        candidate = encodeToUInt64Safe(`DEA:UNAUTHORIZED-TEST-${attempt}`);
        attempt++;
      } while (authorizedManufacturerIds.includes(candidate) && attempt < 100);
      if (authorizedManufacturerIds.includes(candidate)) {
        throw new Error('Could not construct a manufacturerId guaranteed outside the authorized set.');
      }
      unauthorizedManufacturerId = UInt64.from(candidate);
    }

    const expiryDateMs = BigInt(Date.now()) + 730n * 86400n * 1000n;
    const expiryDate = UInt64.from(expiryDateMs);
    const expirySlot = UInt32.from(deriveExpirySlot(expiryDateMs, Mina.getNetworkConstants()));
    const quantity = UInt64.from(mapped.quantity);
    const nonce = generateNonce();
    const canonicalPayload = Buffer.from(
      JSON.stringify(
        { ...mapped, manufacturerId: unauthorizedManufacturerId.toString(), ndc: baseRecord.ndc, reporterDeaNo: baseRecord.reporterDeaNo },
        (_key, value) => (typeof value === 'bigint' ? value.toString() : value)
      )
    );
    const ciphertextHash = hashToField(canonicalPayload);
    const cidDigest = hashToField(Buffer.from(`stand-in-cid:${canonicalPayload.toString('hex')}`));
    const commitment = computeCommitment(drugId, batchId, unauthorizedManufacturerId, expiryDate, quantity, nonce, ciphertextHash, cidDigest);
    const forgedWitness = new ManufacturerMerkleWitness(tree.getWitness(0n));
    const nullifier = Poseidon.hash([commitment, nonce]);
    const nullifierWitness = nullifierMap.getWitness(nullifier);

    // Pair a valid enrolled wallet with the wrong reporter ID.
    const enrolledSigner = manufacturerKeys.get(authorizedDeaNos[0]);
    const { rejected, message } = await expectRejected(() =>
      Mina.transaction(enrolledSigner.publicKey, async () => {
        await zkApp.verifyFull(
          commitment, drugId, batchId, unauthorizedManufacturerId, expiryDate, quantity, nonce, ciphertextHash, cidDigest, expirySlot,
          forgedWitness, nullifierWitness
        );
      }).then((t) => t.prove()).then((t) => t?.sign?.([enrolledSigner.privateKey]).send())
    );
    record(
      'Unauthorized Manufacturer',
      unauthorizedRecords.length > 0
        ? 'Real ARCOS record whose actual manufacturer is outside the authorized Merkle tree, submitted with a mismatched witness'
        : 'Real ARCOS record with manufacturerId overridden to a verified-absent-from-tree identifier, submitted with a mismatched witness',
      'Rejected', rejected, message
    );
  }

  {
    const fakeRoot = Field(999999);
    const { rejected, message } = await expectRejected(() =>
      Mina.transaction(attackerAccount, async () => {
        await zkApp.updateManufacturerRoot(fakeRoot);
      }).then((t) => t.prove()).then((t) => t.sign([attackerKey]).send())
    );
    record('Unauthorized Root Update', 'Non-owner account calls updateManufacturerRoot() and signs with its own key', 'Rejected', rejected, message);
  }

  {
    const record0 = eligibleRecords[0];
    const idx = authorizedDeaNos.indexOf(record0.reporterDeaNo);
    const tx = buildTx(record0);
    const witness = new ManufacturerMerkleWitness(tree.getWitness(BigInt(idx)));
    const nullifier = Poseidon.hash([tx.commitment, tx.nonce]);
    const nullifierWitness = nullifierMap.getWitness(nullifier);

    const wrongDea = authorizedDeaNos.find((dea) => dea !== record0.reporterDeaNo);
    const wrongSigner = wrongDea ? manufacturerKeys.get(wrongDea) : { privateKey: attackerKey, publicKey: attackerAccount };

    const { rejected, message } = await expectRejected(() =>
      Mina.transaction(wrongSigner.publicKey, async () => {
        await zkApp.verifyFull(
          tx.commitment, tx.drugId, tx.batchId, tx.manufacturerId, tx.expiryDate, tx.quantity, tx.nonce, tx.ciphertextHash, tx.cidDigest, tx.expirySlot,
          witness, nullifierWitness
        );
      }).then((t) => t.prove()).then((t) => t?.sign?.([wrongSigner.privateKey]).send())
    );
    record(
      'Manufacturer / Wallet Mismatch',
      'Submit an authorized manufacturerId + its valid Merkle witness, but sign with a different wallet',
      'Rejected', rejected, message
    );
  }

  {
    const record0 = eligibleRecords[0];
    const idx = authorizedDeaNos.indexOf(record0.reporterDeaNo);
    const tx = buildTx(record0);
    const witness = new ManufacturerMerkleWitness(tree.getWitness(BigInt(idx)));
    const nullifier = Poseidon.hash([tx.commitment, tx.nonce]);
    const nullifierWitness = nullifierMap.getWitness(nullifier);

    const signer = signerForRecord(record0);
    const firstTxn = await Mina.transaction(signer.publicKey, async () => {
      await zkApp.verifyFull(
        tx.commitment, tx.drugId, tx.batchId, tx.manufacturerId, tx.expiryDate, tx.quantity, tx.nonce, tx.ciphertextHash, tx.cidDigest, tx.expirySlot,
        witness, nullifierWitness
      );
    });
    await firstTxn.prove();
    await firstTxn.sign([signer.privateKey]).send();
    nullifierMap.set(nullifier, Field(1));

    const staleWitnessForReplay = nullifierMap.getWitness(nullifier);
    const { rejected, message } = await expectRejected(() =>
      Mina.transaction(signer.publicKey, async () => {
        await zkApp.verifyFull(
          tx.commitment, tx.drugId, tx.batchId, tx.manufacturerId, tx.expiryDate, tx.quantity, tx.nonce, tx.ciphertextHash, tx.cidDigest, tx.expirySlot,
          witness, staleWitnessForReplay
        );
      }).then((t) => t.prove()).then((t) => t?.sign?.([signer.privateKey]).send())
    );
    record('Replay (Double-Spend)', 'Resubmit the exact same commitment+nonce (same nullifier) to verifyFull()', 'Rejected', rejected, message);
  }

  {
    const record1 = eligibleRecords[1 % eligibleRecords.length];
    const idx = authorizedDeaNos.indexOf(record1.reporterDeaNo);
    const tx = buildTx(record1);
    const witness = new ManufacturerMerkleWitness(tree.getWitness(BigInt(idx)));
    const nullifier = Poseidon.hash([tx.commitment, tx.nonce]);

    // Simulate a client holding a witness from an older root.
    const staleMap = new MerkleMap();
    const staleWitness = staleMap.getWitness(nullifier);

    const signer = signerForRecord(record1);
    const { rejected, message } = await expectRejected(() =>
      Mina.transaction(signer.publicKey, async () => {
        await zkApp.verifyFull(
          tx.commitment, tx.drugId, tx.batchId, tx.manufacturerId, tx.expiryDate, tx.quantity, tx.nonce, tx.ciphertextHash, tx.cidDigest, tx.expirySlot,
          witness, staleWitness
        );
      }).then((t) => t.prove()).then((t) => t?.sign?.([signer.privateKey]).send())
    );
    record('Stale Witness', 'nullifierWitness computed against an outdated root, used after the on-chain root moved', 'Rejected', rejected, message);
  }

  {
    const tx = buildTx(eligibleRecords[0]);
    const idx = authorizedDeaNos.indexOf(eligibleRecords[0].reporterDeaNo);
    const witness = new ManufacturerMerkleWitness(tree.getWitness(BigInt(idx)));

    // Substitute reference fields from another ARCOS record.
    const substitutedTx = buildTx(eligibleRecords[1 % eligibleRecords.length]);

    const nullifier = Poseidon.hash([tx.commitment, tx.nonce]);
    const nullifierWitness = nullifierMap.getWitness(nullifier);

    const signer = signerForRecord(eligibleRecords[0]);
    const { rejected, message } = await expectRejected(() =>
      Mina.transaction(signer.publicKey, async () => {
        await zkApp.verifyFull(
          tx.commitment, tx.drugId, tx.batchId, tx.manufacturerId, tx.expiryDate, tx.quantity, tx.nonce,
          substitutedTx.ciphertextHash, substitutedTx.cidDigest,
          tx.expirySlot, witness, nullifierWitness
        );
      }).then((t) => t.prove()).then((t) => t?.sign?.([signer.privateKey]).send())
    );
    record(
      'CID / Ciphertext Substitution',
      'Submit a genuine commitment/proof-input set with ciphertextHash/cidDigest swapped for a different real payload\u2019s values, to verifyFull()',
      'Rejected', rejected, message
    );
  }

  {
    const plaintext = Buffer.from(stableStringify(mapARCOSToPharmaTraceTransaction(eligibleRecords[0])));
    const correctKey = crypto.randomBytes(32);
    const wrongKey = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', correctKey, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();

    const { rejected, message } = await expectRejected(async () => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', wrongKey, iv);
      decipher.setAuthTag(tag);
      Buffer.concat([decipher.update(encrypted), decipher.final()]);
    });
    record('Wrong Encryption Key', 'Decrypt real AES-256-GCM ciphertext with an incorrect key', 'Decryption Failed Securely', rejected, message);
  }

  {
    const plaintext = Buffer.from(stableStringify(mapARCOSToPharmaTraceTransaction(eligibleRecords[0])));
    const key = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const corruptedTag = Buffer.from(tag);
    corruptedTag[0] ^= 0x01;

    const { rejected, message } = await expectRejected(async () => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(corruptedTag);
      Buffer.concat([decipher.update(encrypted), decipher.final()]);
    });
    record('Wrong Authentication Tag', 'Decrypt with correct key/IV but a single-bit-flipped GCM auth tag', 'Decryption Failed Securely', rejected, message);
  }

  {
    const { rejected, message } = await expectRejected(async () => {
      const overMax = (1n << 64n);
      UInt64.from(overMax);
    });
    record('Integer Boundary (UInt64 Overflow)', 'Construct UInt64.from(2^64) and expect the range-check to reject rather than silently wrap', 'Rejected', rejected, message);
  }

  // Summary.
  console.log('\n==================================================');
  console.table(results.map((r) => ({ Attack: r.attack, Expected: r.expected, Result: r.result })));
  const passedCount = results.filter((r) => r.passed).length;
  console.log(`\nSuccess Rate: ${passedCount}/${results.length}`);
  console.log(passedCount === results.length ? 'All scenarios behaved as expected.' : 'Review the failed scenarios above.');

  // Keep output separate for each dataset.
  const isDataset2 = /sample2|hydrocodone|west_?virginia|_wv/i.test(sourcePath || '');
  const defaultRawDir = isDataset2 ? 'results/runs/arcos2_hydrocodone_wv' : 'results/runs/arcos1_oxycodone_vt';
  const RESULTS_DIR = process.env.RESULTS_DIR || defaultRawDir;
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  fs.writeFileSync(`${RESULTS_DIR}/exp4_security_results.json`, JSON.stringify(results, null, 2));
  console.log(`\n\u2705 Results saved to ${RESULTS_DIR}/exp4_security_results.json`);

  if (passedCount !== results.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error('\u274c Fatal error running security suite:', err);
  process.exit(1);
});
