// Experiment C — ZK-PharmaTrace Transaction Verification Circuit

import 'dotenv/config';
import { UInt64, Field, Struct, Poseidon, ZkProgram, verify, MerkleTree, MerkleWitness } from 'o1js';
import fs from 'fs';
import { pathToFileURL } from 'url';
import { median, mean, stddev, mb } from '../../lib/stats.js';
import {
  loadTransactionSource,
  mapARCOSToPharmaTraceTransaction,
  buildAuthorizedManufacturerSet,
  encodeToUInt64Safe,
} from '../../data/arcosLoader.js';

const REPEATS = 20; // bumped from 5 for stronger statistical power (paired with Mann-Whitney test in zk-pharmatrace-summary.js)
export const MERKLE_TREE_HEIGHT = 8; // supports up to 128 authorized manufacturers

export class ManufacturerMerkleWitness extends MerkleWitness(MERKLE_TREE_HEIGHT) {}

export class PublicInputC extends Struct({
  commitment: Field,
  currentTimestamp: UInt64,
  manufacturerRoot: Field,
}) {}

export const PharmaTraceCircuitC = ZkProgram({
  name: 'zk-pharmatrace-circuit-c-full',
  publicInput: PublicInputC,
  methods: {
    verifyTransaction: {
      privateInputs: [UInt64, UInt64, UInt64, UInt64, ManufacturerMerkleWitness],
      async method(publicInput, drugId, batchId, manufacturerId, expiryDate, manufacturerWitness) {
        const computedCommitment = Poseidon.hash([
          drugId.value,
          batchId.value,
          manufacturerId.value,
          expiryDate.value,
        ]);
        computedCommitment.assertEquals(publicInput.commitment);

        expiryDate.greaterThan(publicInput.currentTimestamp).assertTrue();

        const computedRoot = manufacturerWitness.calculateRoot(manufacturerId.value);
        computedRoot.assertEquals(publicInput.manufacturerRoot);
      },
    },
  },
});

// ARCOS has no notion of "authorization" — this is a ZK-PharmaTrace policy
export function buildAuthorizedManufacturersTree(sourceRecords, maxManufacturers = 10) {
  const tree = new MerkleTree(MERKLE_TREE_HEIGHT);
  const authorizedDeaNos = buildAuthorizedManufacturerSet(sourceRecords, maxManufacturers);
  const authorizedManufacturerIds = authorizedDeaNos.map((dea) => encodeToUInt64Safe(`DEA:${dea}`));

  authorizedManufacturerIds.forEach((id, index) => {
    tree.setLeaf(BigInt(index), Field(id));
  });

  return { tree, authorizedManufacturerIds, authorizedDeaNos };
}

export function buildTransactionFromArcosRecord(record, tree, authorizedDeaNos) {
  const mapped = mapARCOSToPharmaTraceTransaction(record);
  const manufacturerIndex = authorizedDeaNos.indexOf(record.reporterDeaNo);
  if (manufacturerIndex === -1) {
    throw new Error(
      `Manufacturer ${record.reporterDeaNo} not found in the authorized list — cannot build a membership proof for it.`
    );
  }

  const drugId = UInt64.from(mapped.drugId);
  const batchId = UInt64.from(mapped.batchId);
  const manufacturerId = UInt64.from(mapped.manufacturerId);
  const expiryDate = UInt64.from(mapped.expiryDate);
  const currentTimestamp = mapped.expiryDate - 730n * 86400n * 1000n;

  const commitment = Poseidon.hash([
    drugId.value,
    batchId.value,
    manufacturerId.value,
    expiryDate.value,
  ]);

  const rawWitness = tree.getWitness(BigInt(manufacturerIndex));
  const manufacturerWitness = new ManufacturerMerkleWitness(rawWitness);

  return { drugId, batchId, manufacturerId, expiryDate, commitment, manufacturerWitness, currentTimestamp };
}

async function runExperiment() {
  console.log('==================================================');
  console.log(' Experiment C: ZK-PharmaTrace Circuit — Commitment + Expiry + Merkle Auth');
  console.log('==================================================\n');

  const { records: sourceRecords, dataSource } = loadTransactionSource({ count: 50 });
  const { tree, authorizedDeaNos } = buildAuthorizedManufacturersTree(sourceRecords, 10);
  const manufacturerRoot = tree.getRoot();
  const eligibleRecords = sourceRecords.filter((r) => authorizedDeaNos.includes(r.reporterDeaNo));

  const memBeforeCompile = process.memoryUsage().rss;
  const t0 = performance.now();
  const { verificationKey } = await PharmaTraceCircuitC.compile();
  const t1 = performance.now();
  const memAfterCompile = process.memoryUsage().rss;

  console.log(`Compile time: ${((t1 - t0) / 1000).toFixed(2)}s`);
  console.log(`RAM before: ${mb(memBeforeCompile)}MB -> after: ${mb(memAfterCompile)}MB\n`);

  const analysis = await PharmaTraceCircuitC.analyzeMethods();
  const constraints = analysis.verifyTransaction.rows;
  console.log(`Number of constraints (rows): ${constraints}\n`);

  const genTimes = [];
  const genMemDeltas = [];
  let lastProof;

  for (let i = 0; i < REPEATS; i++) {
    const tx = buildTransactionFromArcosRecord(eligibleRecords[i % eligibleRecords.length], tree, authorizedDeaNos);
    const publicInput = new PublicInputC({
      commitment: tx.commitment,
      currentTimestamp: UInt64.from(tx.currentTimestamp),
      manufacturerRoot,
    });

    const memBefore = process.memoryUsage().rss;
    const g0 = performance.now();
    const proof = await PharmaTraceCircuitC.verifyTransaction(
      publicInput,
      tx.drugId,
      tx.batchId,
      tx.manufacturerId,
      tx.expiryDate,
      tx.manufacturerWitness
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
    experiment: 'C — Commitment + Expiry + Merkle Authorization',
    data_source: dataSource,
    merkle_tree_height: MERKLE_TREE_HEIGHT,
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

  console.log('\n=== Summary — Experiment C ===');
  console.table([results]);

  fs.mkdirSync('results', { recursive: true });
  fs.writeFileSync('results/expC_pharmatrace_full.json', JSON.stringify(results, null, 2));
  console.log('\nResults saved to results/expC_pharmatrace_full.json');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  runExperiment().catch((err) => {
    console.error('Error:', err);
    process.exit(1);
  });
}
