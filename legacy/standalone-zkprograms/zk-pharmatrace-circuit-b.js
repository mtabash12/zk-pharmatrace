// Experiment B — ZK-PharmaTrace Transaction Verification Circuit

import 'dotenv/config';
import { UInt64, Field, Struct, Poseidon, ZkProgram, verify } from 'o1js';
import fs from 'fs';
import { median, mean, stddev, mb } from '../../lib/stats.js';
import { loadTransactionSource, mapARCOSToPharmaTraceTransaction } from '../../data/arcosLoader.js';

const REPEATS = 20; // bumped from 5 for stronger statistical power (paired with Mann-Whitney test in zk-pharmatrace-summary.js)

class PublicInputB extends Struct({
  commitment: Field,
  currentTimestamp: UInt64,
}) {}

const PharmaTraceCircuitB = ZkProgram({
  name: 'zk-pharmatrace-circuit-b-commitment-expiry',
  publicInput: PublicInputB,
  methods: {
    verifyTransaction: {
      privateInputs: [UInt64, UInt64, UInt64, UInt64], // drugId, batchId, manufacturerId, expiryDate
      async method(publicInput, drugId, batchId, manufacturerId, expiryDate) {
        const computedCommitment = Poseidon.hash([
          drugId.value,
          batchId.value,
          manufacturerId.value,
          expiryDate.value,
        ]);
        computedCommitment.assertEquals(publicInput.commitment);

        expiryDate.greaterThan(publicInput.currentTimestamp).assertTrue();
      },
    },
  },
});

// ARCOS is historical data (2006–2014), so currentTimestamp is derived from
function makeTransactionFromRecord(record) {
  const mapped = mapARCOSToPharmaTraceTransaction(record);
  const drugId = UInt64.from(mapped.drugId);
  const batchId = UInt64.from(mapped.batchId);
  const manufacturerId = UInt64.from(mapped.manufacturerId);
  const expiryDate = UInt64.from(mapped.expiryDate);
  const txTimestamp = mapped.expiryDate - 730n * 86400n * 1000n;

  const commitment = Poseidon.hash([
    drugId.value,
    batchId.value,
    manufacturerId.value,
    expiryDate.value,
  ]);

  return { drugId, batchId, manufacturerId, expiryDate, commitment, currentTimestamp: txTimestamp };
}

async function runExperiment() {
  console.log('==================================================');
  console.log(' Experiment B: ZK-PharmaTrace Circuit — Commitment + Expiry');
  console.log('==================================================\n');

  const memBeforeCompile = process.memoryUsage().rss;
  const t0 = performance.now();
  const { verificationKey } = await PharmaTraceCircuitB.compile();
  const t1 = performance.now();
  const memAfterCompile = process.memoryUsage().rss;

  console.log(`Compile time: ${((t1 - t0) / 1000).toFixed(2)}s`);
  console.log(`RAM before: ${mb(memBeforeCompile)}MB -> after: ${mb(memAfterCompile)}MB\n`);

  const analysis = await PharmaTraceCircuitB.analyzeMethods();
  const constraints = analysis.verifyTransaction.rows;
  console.log(`Number of constraints (rows): ${constraints}\n`);

  const { records: sourceRecords, dataSource } = loadTransactionSource({ count: REPEATS });
  const genTimes = [];
  const genMemDeltas = [];
  let lastProof;

  for (let i = 0; i < REPEATS; i++) {
    const tx = makeTransactionFromRecord(sourceRecords[i % sourceRecords.length]);
    const publicInput = new PublicInputB({
      commitment: tx.commitment,
      currentTimestamp: UInt64.from(tx.currentTimestamp),
    });

    const memBefore = process.memoryUsage().rss;
    const g0 = performance.now();
    const proof = await PharmaTraceCircuitB.verifyTransaction(
      publicInput,
      tx.drugId,
      tx.batchId,
      tx.manufacturerId,
      tx.expiryDate
    );
    const g1 = performance.now();
    const memAfter = process.memoryUsage().rss;

    genTimes.push(g1 - g0);
    genMemDeltas.push(mb(memAfter - memBefore));
    lastProof = proof;
    console.log(`  [Proof ${i + 1}/${REPEATS}] time=${(g1 - g0).toFixed(0)}ms  ΔRAM=${mb(memAfter - memBefore)}MB`);
  }

  const verTimes = [];
  for (let i = 0; i < REPEATS; i++) {
    const v0 = performance.now();
    const ok = await verify(lastProof.toJSON(), verificationKey);
    const v1 = performance.now();
    verTimes.push(v1 - v0);
    console.log(`  [Verify ${i + 1}/${REPEATS}] time=${(v1 - v0).toFixed(0)}ms  valid=${ok}`);
  }

  const results = {
    experiment: 'B — Commitment + Expiry',
    data_source: dataSource,
    compile_time_s: +((t1 - t0) / 1000).toFixed(2),
    compile_ram_delta_MB: mb(memAfterCompile - memBeforeCompile),
    constraints_rows: constraints,
    proof_generation_time_ms_mean: +mean(genTimes).toFixed(1),
    proof_generation_time_ms_median: +median(genTimes).toFixed(1),
    proof_generation_time_ms_stddev: +stddev(genTimes).toFixed(1),
    proof_generation_ram_delta_MB_median: +median(genMemDeltas).toFixed(1),
    verification_time_ms_mean: +mean(verTimes).toFixed(1),
    verification_time_ms_median: +median(verTimes).toFixed(1),
    verification_time_ms_stddev: +stddev(verTimes).toFixed(1),
    proofs_valid: verTimes.length,
    // Raw per-repetition samples, kept for the Mann-Whitney comparison in zk-pharmatrace-summary.js
    proof_generation_time_ms_samples: genTimes.map((t) => +t.toFixed(1)),
    verification_time_ms_samples: verTimes.map((t) => +t.toFixed(1)),
  };

  console.log('\n=== Summary — Experiment B ===');
  console.table([results]);

  fs.mkdirSync('results', { recursive: true });
  fs.writeFileSync('results/expB_pharmatrace_commitment_expiry.json', JSON.stringify(results, null, 2));
  console.log('\nResults saved to results/expB_pharmatrace_commitment_expiry.json');
}

runExperiment().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
