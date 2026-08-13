// End-to-end ZK-PharmaTrace benchmark.

import 'dotenv/config';
import fs from 'fs';
import crypto from 'crypto';
import {
  Mina,
  PrivateKey,
  PublicKey,
  AccountUpdate,
  UInt64,
  UInt32,
  Field,
  Poseidon,
  MerkleTree,
  MerkleMap,
  fetchAccount
} from 'o1js';

import { encryptAES256GCM, decryptAES256GCM } from '../encryption/aes-benchmark.js';
import { uploadToPinata, retrieveFromPinata, PINATA_JWT } from '../ipfs/pinata-upload.js';
import {
  PharmaTraceContract,
  MERKLE_TREE_HEIGHT,
  ManufacturerMerkleWitness,
  computeCommitment
} from '../../contracts/PharmaTraceContract.js';
import { median, mean, stddev, mb } from '../../lib/stats.js';
import {
  loadTransactionSource,
  mapARCOSToPharmaTraceTransaction,
  buildAuthorizedManufacturerSet,
  buildAuthorizedManufacturerLeaf,
  encodeToUInt64Safe,
  generateNonce,
  deriveExpirySlot,
  hashToField
} from '../../data/arcosLoader.js';

const REPEATS = 5;

if (!PINATA_JWT) {
  console.error('PINATA_JWT not found in .env file.');
  process.exit(1);
}

const USE_DEVNET = !!process.env.MINA_DEVNET_KEY;


// Build the same wallet-bound enrollment tree used by the contract benchmark.
function buildAuthorizedManufacturersTree(sourceRecords, signerAccounts, maxManufacturers = 10) {
  const tree = new MerkleTree(MERKLE_TREE_HEIGHT);
  const enrollmentLimit = signerAccounts.length > 1
    ? Math.min(maxManufacturers, signerAccounts.length)
    : maxManufacturers; // Devnet reuses its single funded key
  const authorizedDeaNos = buildAuthorizedManufacturerSet(sourceRecords, enrollmentLimit);
  const authorizedManufacturerIds = authorizedDeaNos.map((dea) => encodeToUInt64Safe(`DEA:${dea}`));

  const manufacturerKeys = new Map(); // DEA number -> signing key pair
  authorizedManufacturerIds.forEach((id, index) => {
    const { privateKey, publicKey } = signerAccounts[index % signerAccounts.length];
    manufacturerKeys.set(authorizedDeaNos[index], { privateKey, publicKey });
    const leaf = buildAuthorizedManufacturerLeaf(Field(id), publicKey);
    tree.setLeaf(BigInt(index), leaf);
  });

  return { tree, authorizedManufacturerIds, authorizedDeaNos, manufacturerKeys };
}

// Canonical record used for both encrypted plaintext and the proof witness.
function buildTraceRecordV1(record, mapped, expiryDateMs, nonce) {
  return {
    schemaVersion: 'TraceRecordV1',
    drugId: mapped.drugId.toString(),
    batchId: mapped.batchId.toString(),
    manufacturerId: mapped.manufacturerId.toString(),
    expiryDate: expiryDateMs.toString(),
    quantity: mapped.quantity.toString(),
    nonce: nonce.toString(),
    ndc: record.ndc,
    reporterDeaNo: record.reporterDeaNo,
    transactionId: record.transactionId,
    metadata: {
      recordedAt: new Date().toISOString(),
      note: 'ZK-PharmaTrace end-to-end integration test record',
    },
  };
}

// Network setup.
async function selectNetwork() {
  let deployerKey, deployerAccount, signerAccounts;

  if (USE_DEVNET) {
    console.log('🌐 Configuring Mina Devnet...');
    const network = Mina.Network({
      mina: 'https://api.minascan.io/node/devnet/v1/graphql',
      archive: 'https://api.minascan.io/archive/devnet/v1/graphql'
    });
    Mina.setActiveInstance(network);

    deployerKey = PrivateKey.fromBase58(process.env.MINA_DEVNET_KEY);
    deployerAccount = deployerKey.toPublicKey();
    // Devnet uses the one funded key for all enrolled entities.
    signerAccounts = [{ privateKey: deployerKey, publicKey: deployerAccount }];

    console.log(`Fetching account for ${deployerAccount.toBase58()}...`);
    await fetchAccount({ publicKey: deployerAccount });
  } else {
    console.log('💻 Configuring LocalBlockchain...');
    const Local = await Mina.LocalBlockchain({ proofsEnabled: true });
    Mina.setActiveInstance(Local);

    deployerKey = Local.testAccounts[0].key;
    deployerAccount = Local.testAccounts[0];
    // Account 0 is the deployer; later accounts are entity wallets.
    signerAccounts = Local.testAccounts.slice(1).map((a) => ({ privateKey: a.key, publicKey: a }));
  }

  return { deployerKey, deployerAccount, signerAccounts };
}

async function setupNetworkAndDeploy(verificationKey, manufacturerRoot, deployerKey, deployerAccount) {
  const zkAppPrivateKey = PrivateKey.random();
  const zkAppAddress = zkAppPrivateKey.toPublicKey();
  const zkApp = new PharmaTraceContract(zkAppAddress);

  console.log('Deploying contract...');
  const deployTxn = await Mina.transaction({
    sender: deployerAccount,
    fee: USE_DEVNET ? 100_000_000 : 0
  }, async () => {
    AccountUpdate.fundNewAccount(deployerAccount);
    await zkApp.deploy({ verificationKey });
  });
  await deployTxn.prove();
  const pendingDeploy = await deployTxn.sign([deployerKey, zkAppPrivateKey]).send();
  if (USE_DEVNET) {
    console.log('Waiting for deployment block inclusion (this may take a few minutes)...');
    await pendingDeploy.wait();
  }

  console.log('Setting manufacturer root...');
  if (USE_DEVNET) await fetchAccount({ publicKey: deployerAccount });
  const setRootTxn = await Mina.transaction({
    sender: deployerAccount,
    fee: USE_DEVNET ? 100_000_000 : 0
  }, async () => {
    await zkApp.updateManufacturerRoot(manufacturerRoot);
  });
  await setRootTxn.prove();
  const pendingRoot = await setRootTxn.sign([deployerKey]).send();
  if (USE_DEVNET) await pendingRoot.wait();

  console.log('Initializing nullifier root...');
  const nullifierMap = new MerkleMap();
  const emptyNullifierRoot = nullifierMap.getRoot();

  if (USE_DEVNET) await fetchAccount({ publicKey: deployerAccount });
  const initNullTxn = await Mina.transaction({
    sender: deployerAccount,
    fee: USE_DEVNET ? 100_000_000 : 0
  }, async () => {
    await zkApp.initNullifierRoot(emptyNullifierRoot);
  });
  await initNullTxn.prove();
  const pendingNull = await initNullTxn.sign([deployerKey]).send();
  if (USE_DEVNET) await pendingNull.wait();

  console.log('Contract deployed and configured.');

  return { zkApp, deployerKey, deployerAccount, nullifierMap };
}

// Run one complete transaction.

async function runOneIteration(rep, record, key, tree, authorizedDeaNos, manufacturerKeys, zkApp, deployerKey, deployerAccount, nullifierMap) {
  // Build one record and reuse it for encryption and proof inputs.
  const mapped = mapARCOSToPharmaTraceTransaction(record);
  const manufacturerIndex = authorizedDeaNos.indexOf(record.reporterDeaNo);
  const expiryDateMs = BigInt(Date.now()) + 730n * 86400n * 1000n; // future benchmark expiry
  const nonce = generateNonce();
  const drugRecord = buildTraceRecordV1(record, mapped, expiryDateMs, nonce);

  // Encrypt the canonical record.
  const plaintext = JSON.stringify(drugRecord);

  const encT0 = performance.now();
  const { iv, encrypted, authTag } = encryptAES256GCM(plaintext, key);
  const encT1 = performance.now();
  const encryptedBlob = Buffer.concat([iv, encrypted, authTag]);

  // Upload and retrieve the ciphertext.
  const { cid, uploadTimeMs } = await uploadToPinata(encryptedBlob, `pharmatrace_e2e_rep${rep}.bin`);
  const { blob: retrievedBlob, retrievalTimeMs } = await retrieveFromPinata(cid);

  // Check the retrieved bytes before decrypting them.
  const retrievedCiphertextHash = hashToField(retrievedBlob);
  const retrievalIntegrityOk = retrievedCiphertextHash.equals(hashToField(encryptedBlob)).toBoolean();
  const retrievedIv = retrievedBlob.subarray(0, 12);
  const retrievedAuthTag = retrievedBlob.subarray(retrievedBlob.length - 16);
  const retrievedCiphertext = retrievedBlob.subarray(12, retrievedBlob.length - 16);
  const decryptedPlaintext = decryptAES256GCM(retrievedCiphertext, key, retrievedIv, retrievedAuthTag);
  const decryptedRecord = JSON.parse(decryptedPlaintext);
  // Confirm the decrypted record is exactly what the proof will use.
  const recordIntegrityOk = JSON.stringify(decryptedRecord) === JSON.stringify(drugRecord);

  // Build proof inputs from the same record.
  const drugId = UInt64.from(mapped.drugId);
  const batchId = UInt64.from(mapped.batchId);
  const manufacturerId = UInt64.from(mapped.manufacturerId);
  const expiryDate = UInt64.from(expiryDateMs);
  const expirySlot = UInt32.from(deriveExpirySlot(expiryDateMs, Mina.getNetworkConstants()));
  const quantity = UInt64.from(mapped.quantity);
  // Reuse the nonce that was encrypted in TraceRecordV1.

  // Bind the actual ciphertext and returned CID.
  const ciphertextHash = hashToField(encryptedBlob);
  const cidDigest = hashToField(Buffer.from(cid));

  const commitT0 = performance.now();
  const commitment = computeCommitment(
    drugId, batchId, manufacturerId, expiryDate, quantity, nonce, ciphertextHash, cidDigest
  );
  const rawWitness = tree.getWitness(BigInt(manufacturerIndex));
  const manufacturerWitness = new ManufacturerMerkleWitness(rawWitness);

  const nullifier = Poseidon.hash([commitment, nonce]);
  const nullifierWitness = nullifierMap.getWitness(nullifier);
  const commitT1 = performance.now();

  // Build and prove Circuit C.
  if (USE_DEVNET) {
    await fetchAccount({ publicKey: deployerAccount });
    await fetchAccount({ publicKey: zkApp.address });
  }

  // Sign with the wallet enrolled for this reporter.
  const { privateKey: signerKey, publicKey: signerAccount } = manufacturerKeys.get(record.reporterDeaNo);

  const proofT0 = performance.now();
  const txn = await Mina.transaction({
    sender: signerAccount,
    fee: USE_DEVNET ? 100_000_000 : 0
  }, async () => {
    await zkApp.verifyFull(
      commitment, drugId, batchId, manufacturerId, expiryDate, quantity, nonce,
      ciphertextHash, cidDigest, expirySlot,
      manufacturerWitness, nullifierWitness
    );
  });
  await txn.prove();
  const proofT1 = performance.now();

  // Submit the proved transaction.
  const inclusionT0 = performance.now();
  const pendingTx = await txn.sign([signerKey]).send();

  if (USE_DEVNET && pendingTx.status === 'pending') {
    process.stdout.write('  [Waiting for block inclusion...] ');
    await pendingTx.wait();
  }
  const inclusionT1 = performance.now();

  // Keep the local nullifier map in sync for the next run.
  nullifierMap.set(nullifier, Field(1));

  const stageTimings = {
    encryption_ms: +(encT1 - encT0).toFixed(1),
    ipfs_upload_ms: +uploadTimeMs.toFixed(1),
    ipfs_retrieval_ms: +retrievalTimeMs.toFixed(1),
    commitment_ms: +(commitT1 - commitT0).toFixed(1),
    proof_generation_ms: +(proofT1 - proofT0).toFixed(1),
    network_inclusion_ms: +(inclusionT1 - inclusionT0).toFixed(1),
  };
  stageTimings.total_ms = +Object.values(stageTimings)
    .reduce((a, b) => a + b, 0)
    .toFixed(1);
  stageTimings.cid = cid;
  stageTimings.status = (pendingTx.hash !== undefined) ? 'success' : 'failed';
  // A run succeeds only when both integrity checks pass.
  stageTimings.retrieval_ciphertext_integrity_ok = retrievalIntegrityOk;
  stageTimings.decrypted_record_matches_witness = recordIntegrityOk;
  if (!retrievalIntegrityOk || !recordIntegrityOk) {
    stageTimings.status = 'failed';
    console.warn(`  Warning: [rep ${rep}] E2E integrity check failed: ciphertext=${retrievalIntegrityOk} record=${recordIntegrityOk}`);
  }

  return stageTimings;
}

// Benchmark runner.

async function runExperiment() {
  console.log('--------------------------------------------------');
  console.log(' Experiment 5: End-to-End Integration Test');
  console.log(' AES-256-GCM → IPFS(Pinata) → Poseidon → ZK Proof → Mina Network');
  console.log(` Network: ${USE_DEVNET ? 'DEVNET' : 'LOCAL_BLOCKCHAIN'}`);
  console.log('--------------------------------------------------\n');

  const key = crypto.randomBytes(32);
  const { records: sourceRecords, dataSource, sourcePath } = loadTransactionSource({ count: 50 });

  // Keep output separate for each dataset.
  const isDataset2 = /sample2|hydrocodone|west_?virginia|_wv/i.test(sourcePath || dataSource || '');
  const defaultRawDir = isDataset2 ? 'results/runs/arcos2_hydrocodone_wv' : 'results/runs/arcos1_oxycodone_vt';

  // Choose the network before building wallet-bound leaves.
  const { deployerKey, deployerAccount, signerAccounts } = await selectNetwork();

  const { tree, authorizedDeaNos, manufacturerKeys } = buildAuthorizedManufacturersTree(sourceRecords, signerAccounts, 10);
  const manufacturerRoot = tree.getRoot();
  const eligibleRecords = sourceRecords.filter((r) => authorizedDeaNos.includes(r.reporterDeaNo));

  console.log('Compiling PharmaTraceContract (once, outside the measurement loop)...');
  const compileT0 = performance.now();
  const { verificationKey } = await PharmaTraceContract.compile();
  const compileT1 = performance.now();
  console.log(`Compile time: ${((compileT1 - compileT0) / 1000).toFixed(2)}s\n`);

  const { zkApp, nullifierMap } = await setupNetworkAndDeploy(verificationKey, manufacturerRoot, deployerKey, deployerAccount);

  const iterations = [];
  for (let rep = 0; rep < REPEATS; rep++) {
    try {
      const record = eligibleRecords[rep % eligibleRecords.length];
      const result = await runOneIteration(
        rep, record, key, tree, authorizedDeaNos, manufacturerKeys, zkApp, deployerKey, deployerAccount, nullifierMap
      );
      iterations.push(result);
      console.log(
        `\n  [rep ${rep + 1}/${REPEATS}] enc=${result.encryption_ms}ms upload=${result.ipfs_upload_ms}ms ` +
          `retrieval=${result.ipfs_retrieval_ms}ms commit=${result.commitment_ms}ms ` +
          `proof=${result.proof_generation_ms}ms inclusion=${result.network_inclusion_ms}ms ` +
          `total=${result.total_ms}ms status=${result.status}`
      );
    } catch (err) {
      console.error(`  Warning: Failed on rep ${rep + 1}:`, err.message);
    }
    await new Promise((r) => setTimeout(r, 1500)); // brief pause between Pinata calls
  }

  if (iterations.length === 0) {
    console.error('\nAll iterations failed — no results to summarize.');
    process.exit(1);
  }

  const field = (name) => iterations.map((it) => it[name]);
  const summary = {
    repeats: iterations.length,
    data_source: dataSource,
    network: USE_DEVNET ? 'devnet' : 'local',
    encryption_ms_median: +median(field('encryption_ms')).toFixed(1),
    ipfs_upload_ms_median: +median(field('ipfs_upload_ms')).toFixed(1),
    ipfs_retrieval_ms_median: +median(field('ipfs_retrieval_ms')).toFixed(1),
    commitment_ms_median: +median(field('commitment_ms')).toFixed(1),
    proof_generation_ms_median: +median(field('proof_generation_ms')).toFixed(1),
    network_inclusion_ms_median: +median(field('network_inclusion_ms')).toFixed(1),
    total_latency_ms_median: +median(field('total_ms')).toFixed(1),
    total_latency_ms_stddev: +stddev(field('total_ms')).toFixed(1),
    success_rate: `${iterations.filter((it) => it.status === 'success').length}/${iterations.length}`,
  };

  console.log('\n=== Summary — Experiment 5 (End-to-End) ===');
  console.table([summary]);

  const RESULTS_DIR = process.env.RESULTS_DIR || defaultRawDir;
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  fs.writeFileSync(`${RESULTS_DIR}/end_to_end_results.json`, JSON.stringify({ iterations, summary }, null, 2));
  console.log(`\nResults saved to ${RESULTS_DIR}/end_to_end_results.json`);
}

runExperiment().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
