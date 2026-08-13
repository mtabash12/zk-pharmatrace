// B0 baseline: direct commitment verification without a ZK proof.

import 'dotenv/config';
import { UInt64, Poseidon } from 'o1js';
import fs from 'fs';
import { median, mean, stddev, mb } from '../lib/stats.js';
import { loadTransactionSource, mapARCOSToPharmaTraceTransaction, generateNonce, hashToField } from '../data/arcosLoader.js';
// Use the contract commitment function directly.
import { computeCommitment } from '../contracts/PharmaTraceContract.js';

const REPEATS = 20;

function makeTransactionFromRecord(record) {
  const mapped = mapARCOSToPharmaTraceTransaction(record);
  const drugId = UInt64.from(mapped.drugId);
  const batchId = UInt64.from(mapped.batchId);
  const manufacturerId = UInt64.from(mapped.manufacturerId);
  // Match Circuit A's benchmark expiry convention.
  const expiryDateMs = BigInt(Date.now()) + 730n * 86400n * 1000n;
  const expiryDate = UInt64.from(expiryDateMs);
  const quantity = UInt64.from(mapped.quantity);
  const nonce = generateNonce();

  // Use the same stand-in ciphertext and CID fields as A/B/C.
  const canonicalPayload = Buffer.from(
    JSON.stringify(
      { ...mapped, ndc: record.ndc, reporterDeaNo: record.reporterDeaNo },
      (_key, value) => (typeof value === 'bigint' ? value.toString() : value)
    )
  );
  const ciphertextHash = hashToField(canonicalPayload);
  const cidDigest = hashToField(Buffer.from(`stand-in-cid:${canonicalPayload.toString('hex')}`));

  // Same predicate as Circuit A.
  const commitment = computeCommitment(drugId, batchId, manufacturerId, expiryDate, quantity, nonce, ciphertextHash, cidDigest);

  return { drugId, batchId, manufacturerId, expiryDate, quantity, nonce, ciphertextHash, cidDigest, commitment };
}

// B0 simply exposes the witness instead of proving it.
function discloseWitness(tx) {
  // Return the fields that Circuit A keeps private.
  return {
    drugId: tx.drugId,
    batchId: tx.batchId,
    manufacturerId: tx.manufacturerId,
    expiryDate: tx.expiryDate,
    quantity: tx.quantity,
    nonce: tx.nonce,
    ciphertextHash: tx.ciphertextHash,
    cidDigest: tx.cidDigest,
    commitment: tx.commitment,
  };
}

// Recompute the public commitment from the disclosed fields.
function verifyDirect(disclosed) {
  const recomputed = computeCommitment(
    disclosed.drugId,
    disclosed.batchId,
    disclosed.manufacturerId,
    disclosed.expiryDate,
    disclosed.quantity,
    disclosed.nonce,
    disclosed.ciphertextHash,
    disclosed.cidDigest
  );
  return recomputed.equals(disclosed.commitment).toBoolean();
}

async function runExperiment() {
  console.log('--------------------------------------------------');
  console.log(' Baseline B0: No-ZK Commitment Verification (non-private)');
  console.log('--------------------------------------------------\n');
  console.log('Note: this baseline discloses drugId/batchId/manufacturerId/expiryDate/');
  console.log('    quantity/nonce/ciphertextHash/cidDigest to the verifier in the clear,');
  console.log('    and checks the SAME 9-field Poseidon commitment as the deployed');
  console.log('    contract\'s Circuit A (computeCommitment() imported directly from');
  console.log('    PharmaTraceContract.js). It provides NO zero-knowledge guarantee');
  console.log('    and exists only as a same-machine, same-data performance reference point.\n');

  // There is no circuit compilation step in B0.
  const { records: sourceRecords, dataSource, sourcePath } = loadTransactionSource({ count: REPEATS });

  // Keep the output next to the matching dataset results.
  const isDataset2 = /sample2|hydrocodone|west_?virginia|_wv/i.test(sourcePath || '');
  const datasetLabel = isDataset2 ? 2 : 1;
  const datasetName = isDataset2 ? 'West Virginia / hydrocodone (ARCOS-2)' : 'Vermont / oxycodone (ARCOS-1)';
  const rawCircuitADir = isDataset2 ? 'results/runs/arcos2_hydrocodone_wv' : 'results/runs/arcos1_oxycodone_vt';

  console.log(`Dataset detected: ${datasetName} (from ARCOS_DATA_PATH=${sourcePath})\n`);

  const discloseTimes = [];
  const verifyTimes = [];
  let validCount = 0;

  for (let i = 0; i < REPEATS; i++) {
    const tx = makeTransactionFromRecord(sourceRecords[i % sourceRecords.length]);

    const d0 = performance.now();
    const disclosed = discloseWitness(tx);
    const d1 = performance.now();
    discloseTimes.push(d1 - d0);

    const v0 = performance.now();
    const ok = verifyDirect(disclosed);
    const v1 = performance.now();
    verifyTimes.push(v1 - v0);
    if (ok) validCount += 1;

    console.log(
      `  [Rep ${i + 1}/${REPEATS}] disclose=${(d1 - d0).toFixed(3)}ms  ` +
        `verify=${(v1 - v0).toFixed(3)}ms  valid=${ok}`
    );
  }

  // Read Circuit A from the same dataset run for the latency ratio.
  let zkPremium = null;
  const circuitAPath = `${rawCircuitADir}/contract_expA_commitment.json`;
  if (fs.existsSync(circuitAPath)) {
    const circuitA = JSON.parse(fs.readFileSync(circuitAPath, 'utf8'));
    // Compute each trial total first, then take the median.
    const perTrialSums = discloseTimes.map((d, i) => d + verifyTimes[i]);
    const nonZkTotalMedian = +median(perTrialSums).toFixed(4);
    // Circuit A uses the isolated txn.prove() median.
    const zkMedian = circuitA.proof_generation_time_ms_median;
    zkPremium = {
      circuit_a_source: circuitAPath,
      circuit_a_proof_generation_time_ms_median: zkMedian,
      non_zk_disclose_plus_verify_ms_median: nonZkTotalMedian,
      zk_premium_multiplier: +(zkMedian / nonZkTotalMedian).toFixed(1),
      note:
        'zk_premium_multiplier = Circuit A proof_generation_time_ms_median (txn.prove() only, ' +
        'see contract-bench.js) divided by this baseline\'s median-of-per-trial ' +
        '(disclosure_i+verification_i) sums (Table XIX footnote a). This is the concrete, ' +
        'same-machine, same-commitment-formula cost of the zero-knowledge property itself.',
    };
    console.log(
      `\nZK Premium vs deployed Circuit A: ${zkPremium.zk_premium_multiplier}x ` +
        `(${zkMedian}ms ZK vs ${nonZkTotalMedian.toFixed(2)}ms non-ZK)`
    );
  } else {
    console.log(
      `\nCould not find ${circuitAPath}; run "npm run zk-pharmatrace-contract" for this ` +
        'dataset first (ARCOS_DATA_PATH must match) to compute the ZK premium multiplier.'
    );
  }

  const results = {
    experiment: 'B0 — No-ZK Commitment Verification (baseline, non-private)',
    dataset: datasetLabel,
    dataset_name: datasetName,
    data_source: dataSource,
    source_path: sourcePath,
    privacy_preserving: false,
    privacy_note:
      'Verifier receives drugId, batchId, manufacturerId, expiryDate, quantity, and nonce in the ' +
      'clear; no zero-knowledge property holds. Checks the SAME 9-field Poseidon commitment (including ciphertextHash/cidDigest) ' +
      '(computeCommitment() from PharmaTraceContract.js) as the deployed contract\'s Circuit A, ' +
      'so this is a same-predicate, same-data, same-machine comparison, not merely a similar one.',
    compile_time_s: 0,
    compile_ram_delta_MB: 0,
    constraints_rows: 0,
    // Time the witness handoff.
    disclosure_time_ms_mean: +mean(discloseTimes).toFixed(4),
    disclosure_time_ms_median: +median(discloseTimes).toFixed(4),
    disclosure_time_ms_stddev: +stddev(discloseTimes).toFixed(4),
    // Time direct recomputation and comparison.
    verification_time_ms_mean: +mean(verifyTimes).toFixed(4),
    verification_time_ms_median: +median(verifyTimes).toFixed(4),
    verification_time_ms_stddev: +stddev(verifyTimes).toFixed(4),
    valid_count: validCount,
    total_reps: REPEATS,
    disclosure_time_ms_samples: discloseTimes.map((t) => +t.toFixed(4)),
    verification_time_ms_samples: verifyTimes.map((t) => +t.toFixed(4)),
    zk_premium: zkPremium,
  };

  console.log('\n=== Summary — Baseline B0 (No-ZK) ===');
  console.table([results]);

  const RESULTS_DIR = process.env.RESULTS_DIR || rawCircuitADir;
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const outputPath = `${RESULTS_DIR}/baseline_no_zk_results.json`;
  fs.writeFileSync(outputPath, JSON.stringify(results, null, 2));
  console.log(`\nResults saved to ${outputPath}`);
  if (zkPremium) {
    console.log(`   ZK premium (this dataset): ${zkPremium.zk_premium_multiplier}x`);
  }
}

runExperiment().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
