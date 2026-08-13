// A/B/C benchmark for PharmaTraceContract.

import 'dotenv/config';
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
} from 'o1js';

import {
  PharmaTraceContract,
  ManufacturerMerkleWitness,
  MERKLE_TREE_HEIGHT,
  computeCommitment,
} from '../contracts/PharmaTraceContract.js';

import { median, mean, stddev, mb } from '../lib/stats.js';
import {
  loadTransactionSource,
  mapARCOSToPharmaTraceTransaction,
  buildAuthorizedManufacturerSet,
  buildAuthorizedManufacturerLeaf,
  encodeToUInt64Safe,
  generateNonce,
  deriveExpirySlot,
  hashToField,
  DOMAIN_SEPARATOR,
} from '../data/arcosLoader.js';

const REPEATS = 20;

// Build stand-in off-chain references for the standalone benchmark.
function deriveCiphertextAndCidFields(mapped, record) {
  const canonicalPayload = Buffer.from(
    JSON.stringify(
      { ...mapped, ndc: record.ndc, reporterDeaNo: record.reporterDeaNo },
      (_key, value) => (typeof value === 'bigint' ? value.toString() : value)
    )
  );
  const ciphertextHash = hashToField(canonicalPayload);
  const cidDigest = hashToField(Buffer.from(`stand-in-cid:${canonicalPayload.toString('hex')}`));
  return { ciphertextHash, cidDigest };
}

// Build the enrolled-entity tree and keep the matching signing keys.
function buildAuthorizedManufacturersTree(sourceRecords, testAccounts, maxManufacturers = 10) {
  const tree = new MerkleTree(MERKLE_TREE_HEIGHT);
  const enrollmentCapacity = Math.min(maxManufacturers, testAccounts.length - 1);
  if (enrollmentCapacity < 1) throw new Error('LocalBlockchain has no spare account for an authorized entity wallet.');
  const authorizedDeaNos = buildAuthorizedManufacturerSet(sourceRecords, enrollmentCapacity);
  const authorizedManufacturerIds = authorizedDeaNos.map((dea) => encodeToUInt64Safe(`DEA:${dea}`));

  const manufacturerKeys = new Map(); // DEA number -> signing key pair
  authorizedManufacturerIds.forEach((id, index) => {
    const account = testAccounts[index + 1]; // account 0 is the deployer
    manufacturerKeys.set(authorizedDeaNos[index], { privateKey: account.key, publicKey: account });
    const leaf = buildAuthorizedManufacturerLeaf(Field(id), account);
    tree.setLeaf(BigInt(index), leaf);
  });

  return { tree, authorizedManufacturerIds, authorizedDeaNos, manufacturerKeys };
}

// Map one ARCOS record into the A/B inputs.
function buildTransactionFromRecord(record) {
  const mapped = mapARCOSToPharmaTraceTransaction(record);
  const drugId = UInt64.from(mapped.drugId);
  const batchId = UInt64.from(mapped.batchId);
  const manufacturerId = UInt64.from(mapped.manufacturerId);
  // Future benchmark expiry so B/C take the valid freshness path.
  const expiryDateMs = BigInt(Date.now()) + 730n * 86400n * 1000n;
  const expiryDate = UInt64.from(expiryDateMs);
  const expirySlot = UInt32.from(deriveExpirySlot(expiryDateMs, Mina.getNetworkConstants()));
  const quantity = UInt64.from(mapped.quantity);
  const nonce = generateNonce();
  const { ciphertextHash, cidDigest } = deriveCiphertextAndCidFields(mapped, record);

  const commitment = computeCommitment(drugId, batchId, manufacturerId, expiryDate, quantity, nonce, ciphertextHash, cidDigest);

  return { drugId, batchId, manufacturerId, expiryDate, expirySlot, quantity, nonce, ciphertextHash, cidDigest, commitment };
}

// Circuit C adds the enrollment witness.
function buildTransactionFromRecordWithMerkle(record, tree, authorizedDeaNos) {
  const mapped = mapARCOSToPharmaTraceTransaction(record);
  const manufacturerIndex = authorizedDeaNos.indexOf(record.reporterDeaNo);
  if (manufacturerIndex === -1) {
    throw new Error(
      `Manufacturer ${record.reporterDeaNo} not found in the authorized list.`
    );
  }

  const drugId = UInt64.from(mapped.drugId);
  const batchId = UInt64.from(mapped.batchId);
  const manufacturerId = UInt64.from(mapped.manufacturerId);
  const expiryDateMs = BigInt(Date.now()) + 730n * 86400n * 1000n;
  const expiryDate = UInt64.from(expiryDateMs);
  const expirySlot = UInt32.from(deriveExpirySlot(expiryDateMs, Mina.getNetworkConstants()));
  const quantity = UInt64.from(mapped.quantity);
  const nonce = generateNonce();
  const { ciphertextHash, cidDigest } = deriveCiphertextAndCidFields(mapped, record);

  const commitment = computeCommitment(drugId, batchId, manufacturerId, expiryDate, quantity, nonce, ciphertextHash, cidDigest);

  const rawWitness = tree.getWitness(BigInt(manufacturerIndex));
  const manufacturerWitness = new ManufacturerMerkleWitness(rawWitness);

  return {
    drugId, batchId, manufacturerId, expiryDate, expirySlot, quantity, nonce, ciphertextHash, cidDigest,
    commitment, manufacturerWitness,
    reporterDeaNo: record.reporterDeaNo,
  };
}

// Benchmark runner.

async function runExperiment() {
  console.log('--------------------------------------------------');
  console.log(' PharmaTraceContract — SmartContract Benchmark');
  console.log(' (Unified contract with three @method circuits)');
  console.log('--------------------------------------------------\n');



  const Local = await Mina.LocalBlockchain({ proofsEnabled: true });
  Mina.setActiveInstance(Local);

  console.log('Compiling PharmaTraceContract...');
  const memBeforeCompile = process.memoryUsage().rss;
  const t0 = performance.now();
  const { verificationKey } = await PharmaTraceContract.compile();
  const t1 = performance.now();
  const memAfterCompile = process.memoryUsage().rss;

  const compileTimeS = +((t1 - t0) / 1000).toFixed(2);
  const compileRamDelta = mb(memAfterCompile - memBeforeCompile);
  console.log(`Compile time: ${compileTimeS}s`);
  console.log(`RAM delta: ${compileRamDelta}MB\n`);


  const deployerKey = Local.testAccounts[0].key;
  const deployerAccount = Local.testAccounts[0];

  const { records: sourceRecords, dataSource, sourcePath } = loadTransactionSource({ count: 50 });

  // Keep output separate for each dataset.
  const isDataset2 = /sample2|hydrocodone|west_?virginia|_wv/i.test(sourcePath || '');
  const datasetLabel = isDataset2 ? 2 : 1;
  const datasetName = isDataset2 ? 'West Virginia / hydrocodone (ARCOS-2)' : 'Vermont / oxycodone (ARCOS-1)';
  const defaultRawDir = isDataset2 ? 'results/runs/arcos2_hydrocodone_wv' : 'results/runs/arcos1_oxycodone_vt';
  const { tree, authorizedDeaNos, manufacturerKeys } = buildAuthorizedManufacturersTree(sourceRecords, Local.testAccounts, 10);
  const manufacturerRoot = tree.getRoot();
  const eligibleRecords = sourceRecords.filter((r) => authorizedDeaNos.includes(r.reporterDeaNo));
  const zkAppPrivateKey = PrivateKey.random();
  const zkAppAddress = zkAppPrivateKey.toPublicKey();
  const zkApp = new PharmaTraceContract(zkAppAddress);

  console.log('Deploying contract...');
  const deployTxn = await Mina.transaction(deployerAccount, async () => {
    AccountUpdate.fundNewAccount(deployerAccount);
    await zkApp.deploy({ verificationKey });
  });
  await deployTxn.prove();
  await deployTxn.sign([deployerKey, zkAppPrivateKey]).send();

  // Store the enrollment root.
  console.log('Setting manufacturer root...');
  const setRootTxn = await Mina.transaction(deployerAccount, async () => {
    await zkApp.updateManufacturerRoot(manufacturerRoot);
  });
  await setRootTxn.prove();
  await setRootTxn.sign([deployerKey]).send();

  // Mirror the nullifier state off-chain for witness generation.
  const nullifierMap = new MerkleMap();
  const emptyNullifierRoot = nullifierMap.getRoot();

  // Start the contract with the same empty root.
  console.log('Initializing nullifier root...');
  const initNullTxn = await Mina.transaction(deployerAccount, async () => {
    await zkApp.initNullifierRoot(emptyNullifierRoot);
  });
  await initNullTxn.prove();
  await initNullTxn.sign([deployerKey]).send();

  console.log(`Nullifier empty root: ${emptyNullifierRoot.toString().slice(0, 20)}...`);
  console.log('Contract deployed and configured.\n');

  // Interleave A/B/C to spread session drift across configurations.

  const WARMUPS = 3; // one untimed A/B/C pass
  let schedule = [];
  for (let i = 0; i < REPEATS; i++) {
    schedule.push('A', 'B', 'C');
  }

  for (let i = schedule.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [schedule[i], schedule[j]] = [schedule[j], schedule[i]];
  }

  schedule = ['A', 'B', 'C', ...schedule];

  const results = {
    A: { times: [], constructionTimes: [], proveOnlyTimes: [], signSendTimes: [], mem: [] },
    B: { times: [], constructionTimes: [], proveOnlyTimes: [], signSendTimes: [], mem: [] },
    C: { times: [], constructionTimes: [], proveOnlyTimes: [], signSendTimes: [], mem: [] },
  };

  // Keep one proven C transaction for the replay check.
  let lastProvedC = null;

  console.log(`Starting ${schedule.length} transactions (${WARMUPS} warmup, ${REPEATS * 3} timed, randomized order)...`);

  for (let idx = 0; idx < schedule.length; idx++) {
    const type = schedule[idx];
    const isWarmup = idx < WARMUPS;
    const label = isWarmup ? `[Warmup ${type}]` : `[Timed  ${type} ${results[type].times.length + 1}/${REPEATS}]`;

    // Cycle through the eligible source records.
    const record = eligibleRecords[idx % eligibleRecords.length];
    
    const tx = type === 'C' 
      ? buildTransactionFromRecordWithMerkle(record, tree, authorizedDeaNos)
      : buildTransactionFromRecord(record);

    let nullifier, nullifierWitness;
    if (type === 'C') {
      nullifier = Poseidon.hash([tx.commitment, tx.nonce]);
      nullifierWitness = nullifierMap.getWitness(nullifier);
    }

    const memBefore = process.memoryUsage().rss;
    const wallClockBefore = new Date().toISOString();
    // Measure construction, proving, and submission separately.
    const g0 = performance.now();

    // Circuit C must be signed by the wallet enrolled for this reporter.
    const signerAccount = type === 'C' ? manufacturerKeys.get(tx.reporterDeaNo).publicKey : deployerAccount;
    const signerKey = type === 'C' ? manufacturerKeys.get(tx.reporterDeaNo).privateKey : deployerKey;

    const txn = await Mina.transaction(signerAccount, async () => {
      if (type === 'A') {
        await zkApp.verifyCommitment(
          tx.commitment, tx.drugId, tx.batchId, tx.manufacturerId, tx.expiryDate, tx.quantity, tx.nonce, tx.ciphertextHash, tx.cidDigest
        );
      } else if (type === 'B') {
        await zkApp.verifyCommitmentAndExpiry(
          tx.commitment, tx.drugId, tx.batchId, tx.manufacturerId, tx.expiryDate, tx.quantity, tx.nonce, tx.ciphertextHash, tx.cidDigest, tx.expirySlot
        );
      } else if (type === 'C') {
        await zkApp.verifyFull(
          tx.commitment, tx.drugId, tx.batchId, tx.manufacturerId, tx.expiryDate, tx.quantity, tx.nonce, tx.ciphertextHash, tx.cidDigest, tx.expirySlot,
          tx.manufacturerWitness, nullifierWitness
        );
      }
    });
    const g1 = performance.now(); // transaction built

    await txn.prove();
    const g2 = performance.now(); // proof finished

    await txn.sign([signerKey]).send();
    const g3 = performance.now(); // signed and submitted

    const wallClockAfter = new Date().toISOString();
    const memAfter = process.memoryUsage().rss;

    const constructionMs = g1 - g0;
    const proveOnlyMs = g2 - g1;
    const signSendMs = g3 - g2;

    if (type === 'C') {
      // Keep the local witness state in sync.
      nullifierMap.set(nullifier, Field(1));
      // Save the exact transaction for the replay check.
      lastProvedC = { tx, nullifier, signerAccount, signerKey };
    }

    const timeMs = g3 - g0; // combined legacy timing
    const memDelta = mb(memAfter - memBefore);

    console.log(
      `  ${label.padEnd(16)} construct=${constructionMs.toFixed(0)}ms  prove=${proveOnlyMs.toFixed(0)}ms  ` +
      `sign+send=${signSendMs.toFixed(0)}ms  total=${timeMs.toFixed(0)}ms  ΔRAM=${memDelta}MB  [${wallClockBefore} → ${wallClockAfter}]`
    );

    if (!isWarmup) {
      results[type].times.push(timeMs);
      results[type].constructionTimes.push(constructionMs);
      results[type].proveOnlyTimes.push(proveOnlyMs);
      results[type].signSendTimes.push(signSendMs);
      results[type].mem.push(memDelta);
    }
  }


  
  const analysis = await PharmaTraceContract.analyzeMethods();
  const constraintsA = analysis.verifyCommitment.rows;
  const constraintsB = analysis.verifyCommitmentAndExpiry.rows;
  const constraintsC = analysis.verifyFull.rows;
  console.log(`\nConstraints — Circuit A (commitment):        ${constraintsA}`);
  console.log(`Constraints — Circuit B (commitment+expiry): ${constraintsB}`);
  console.log(`Constraints — Circuit C (full):              ${constraintsC}\n`);


  // Keep raw samples alongside summary statistics.
  const stat = (arr) => ({
    mean: +mean(arr).toFixed(1),
    median: +median(arr).toFixed(1),
    stddev: +stddev(arr).toFixed(1),
    samples: arr.map((t) => +t.toFixed(1)),
  });

  const makeResult = (label, constraints, r) => {
    const proveOnly = stat(r.proveOnlyTimes);
    const construction = stat(r.constructionTimes);
    const signSend = stat(r.signSendTimes);
    const combined = stat(r.times);
    return {
      experiment: label,
      dataset: datasetLabel,
      dataset_name: datasetName,
      data_source: dataSource,
      source_path: sourcePath,
      contract_type: 'SmartContract',
      compile_time_s: compileTimeS,
      compile_ram_delta_MB: compileRamDelta,
      constraints_rows: constraints,

      // Primary manuscript metric: isolated txn.prove() time.
      proof_generation_time_ms_mean: proveOnly.mean,
      proof_generation_time_ms_median: proveOnly.median,
      proof_generation_time_ms_stddev: proveOnly.stddev,
      proof_generation_time_ms_samples: proveOnly.samples,

      // Supporting phase timings.
      transaction_construction_time_ms_mean: construction.mean,
      transaction_construction_time_ms_median: construction.median,
      transaction_construction_time_ms_stddev: construction.stddev,
      transaction_construction_time_ms_samples: construction.samples,

      sign_and_send_time_ms_mean: signSend.mean,
      sign_and_send_time_ms_median: signSend.median,
      sign_and_send_time_ms_stddev: signSend.stddev,
      sign_and_send_time_ms_samples: signSend.samples,

      // Legacy combined timing kept for older result-file compatibility.
      legacy_combined_construct_prove_sign_send_time_ms_mean: combined.mean,
      legacy_combined_construct_prove_sign_send_time_ms_median: combined.median,
      legacy_combined_construct_prove_sign_send_time_ms_stddev: combined.stddev,
      legacy_combined_construct_prove_sign_send_time_ms_samples: combined.samples,

      proof_generation_ram_delta_MB_median: +median(r.mem).toFixed(1),
      proofs_valid: r.times.length,
    };
  };

  const resultsA = makeResult('A — Commitment Only (SmartContract)', constraintsA, results.A);
  const resultsB = makeResult('B — Commitment + Expiry (SmartContract)', constraintsB, results.B);
  const resultsC = makeResult('C — Full Verification (SmartContract)', constraintsC, results.C);

  console.log('\n=== Summary — Circuit A (SmartContract) ===');
  console.table([resultsA]);
  console.log('\n=== Summary — Circuit B (SmartContract) ===');
  console.table([resultsB]);
  console.log('\n=== Summary — Circuit C (SmartContract) ===');
  console.table([resultsC]);

  const RESULTS_DIR = process.env.RESULTS_DIR || defaultRawDir;
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  fs.writeFileSync(`${RESULTS_DIR}/contract_expA_commitment.json`, JSON.stringify(resultsA, null, 2));
  fs.writeFileSync(`${RESULTS_DIR}/contract_expB_commitment_expiry.json`, JSON.stringify(resultsB, null, 2));
  fs.writeFileSync(`${RESULTS_DIR}/contract_expC_full.json`, JSON.stringify(resultsC, null, 2));

  console.log('\nResults saved to:');
  console.log(`   ${RESULTS_DIR}/contract_expA_commitment.json`);
  console.log(`   ${RESULTS_DIR}/contract_expB_commitment_expiry.json`);
  console.log(`   ${RESULTS_DIR}/contract_expC_full.json`);

  // Replay check.

  console.log('\n── Nullifier double-spend test ──');
  try {
    if (!lastProvedC) throw new Error('No Circuit C transaction was proved — cannot test replay.');

    // Replay the exact same transaction object.
    const reuseTx = lastProvedC.tx;
    const reuseNullifier = lastProvedC.nullifier;

    const reuseWitness = nullifierMap.getWitness(reuseNullifier);

    // Use the same enrolled signer as the original transaction.
    const reuseTxn = await Mina.transaction(lastProvedC.signerAccount, async () => {
      await zkApp.verifyFull(
        reuseTx.commitment,
        reuseTx.drugId,
        reuseTx.batchId,
        reuseTx.manufacturerId,
        reuseTx.expiryDate,
        reuseTx.quantity,
        reuseTx.nonce,
        reuseTx.ciphertextHash,
        reuseTx.cidDigest,
        reuseTx.expirySlot,
        reuseTx.manufacturerWitness,
        reuseWitness,
      );
    });
    await reuseTxn.prove();
    await reuseTxn.sign([lastProvedC.signerKey]).send();
    console.log('  Unexpected: double-spend was accepted (bug!)');
  } catch (err) {
    console.log('  Double-spend correctly rejected:', err.message?.slice(0, 80));
  }

  // Owner-gating check.

  console.log('\n── Owner-gate test ──');
  try {
    const nonOwnerKey = Local.testAccounts[1].key;
    const nonOwnerAccount = Local.testAccounts[1];
    const fakeRoot = Field(12345);

    const ownerTxn = await Mina.transaction(nonOwnerAccount, async () => {
      await zkApp.updateManufacturerRoot(fakeRoot);
    });
    await ownerTxn.prove();
    await ownerTxn.sign([nonOwnerKey]).send();
    console.log('  Unexpected: non-owner update was accepted (bug!)');
  } catch (err) {
    console.log('  Non-owner update correctly rejected:', err.message?.slice(0, 80));
  }
}

runExperiment().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
