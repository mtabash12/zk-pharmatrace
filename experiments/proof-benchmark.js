// Small standalone zk-SNARK benchmark.

import { Field, ZkProgram, verify } from 'o1js';
import fs from 'fs';
import { median, stddev, mb } from '../lib/stats.js';

const REPEATS = 20;

// Simple preimage-knowledge circuit.
const SupplyChainProof = ZkProgram({
  name: 'supply-chain-proof',
  publicInput: Field,
  methods: {
    verifyTransactionCommitment: {
      privateInputs: [Field],
      async method(publicCommitment, secretQuantity) {
        const computed = secretQuantity.mul(secretQuantity);
        computed.assertEquals(publicCommitment);
      },
    },
  },
});

async function runExperiment() {
  console.log('--------------------------------------------------');
  console.log(' Experiment 3: zk-SNARK Proof Generation & Verification');
  console.log('--------------------------------------------------\n');

  const memBeforeCompile = process.memoryUsage().rss;
  const t0 = performance.now();
  const { verificationKey } = await SupplyChainProof.compile();
  const t1 = performance.now();
  const memAfterCompile = process.memoryUsage().rss;

  console.log(`Compile time: ${((t1 - t0) / 1000).toFixed(2)}s`);
  console.log(`RAM before: ${mb(memBeforeCompile)}MB -> after: ${mb(memAfterCompile)}MB\n`);

  const analysis = await SupplyChainProof.analyzeMethods();
  const constraints = analysis.verifyTransactionCommitment.rows;
  console.log(`Number of constraints (rows): ${constraints}\n`);

  const genTimes = [];
  const genMemDeltas = [];
  let lastProof;

  for (let i = 0; i < REPEATS; i++) {
    const secret = Field(7 + i);
    const publicCommitment = secret.mul(secret);

    const memBefore = process.memoryUsage().rss;
    const g0 = performance.now();
    const proof = await SupplyChainProof.verifyTransactionCommitment(publicCommitment, secret);
    const g1 = performance.now();
    const memAfter = process.memoryUsage().rss;

    genTimes.push(g1 - g0);
    genMemDeltas.push(mb(memAfter - memBefore));
    // o1js has returned both direct and wrapped proof objects across versions.
    lastProof = typeof proof.toJSON === 'function' ? proof : proof.proof;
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
    compile_time_s: +((t1 - t0) / 1000).toFixed(2),
    compile_ram_delta_MB: mb(memAfterCompile - memBeforeCompile),
    constraints_rows: constraints,
    proof_generation_time_ms_median: +median(genTimes).toFixed(1),
    proof_generation_time_ms_stddev: +stddev(genTimes).toFixed(1),
    proof_generation_ram_delta_MB_median: +median(genMemDeltas).toFixed(1),
    verification_time_ms_median: +median(verTimes).toFixed(1),
    verification_time_ms_stddev: +stddev(verTimes).toFixed(1),
  };

  console.log('\n=== Summary ===');
  console.table([results]);

  fs.mkdirSync('results', { recursive: true });
  fs.writeFileSync('results/exp3_zk_results.json', JSON.stringify(results, null, 2));
  console.log('\nResults saved to results/exp3_zk_results.json');
  console.log('\nNote: this is local verification, for performance measurement only.');
  console.log('For actual verification on Mina Devnet, see the "Devnet Verification" section in README.md');
}

runExperiment().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
