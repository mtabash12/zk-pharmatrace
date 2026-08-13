// Trivial-contract benchmark used to estimate the fixed proving floor.

import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { Mina, PrivateKey, AccountUpdate } from 'o1js';
import { TrivialContract } from '../contracts/TrivialContract.js';
import { median, mean, stddev, mannWhitneyU } from '../lib/stats.js';

const REPEATS = 20;
const WARMUPS = 1;

async function runExperiment() {
  console.log('--------------------------------------------------');
  console.log(' Experiment 6: Proof-Latency Decomposition');
  console.log(' (TrivialContract.ping() as the recursive/scaffolding floor)');
  console.log('--------------------------------------------------\n');

  console.log('Compiling TrivialContract...');
  const t0 = performance.now();
  const { verificationKey } = await TrivialContract.compile();
  const t1 = performance.now();
  const compileTimeS = +((t1 - t0) / 1000).toFixed(2);
  console.log(`Compile time: ${compileTimeS}s\n`);

  const analysis = await TrivialContract.analyzeMethods();
  const constraintsPing = analysis.ping.rows;
  console.log(`Constraints — ping(): ${constraintsPing}\n`);

  const Local = await Mina.LocalBlockchain({ proofsEnabled: true });
  Mina.setActiveInstance(Local);

  const deployerKey = Local.testAccounts[0].key;
  const deployerAccount = Local.testAccounts[0];
  const zkAppPrivateKey = PrivateKey.random();
  const zkAppAddress = zkAppPrivateKey.toPublicKey();
  const zkApp = new TrivialContract(zkAppAddress);

  console.log('Deploying TrivialContract...');
  const deployTxn = await Mina.transaction(deployerAccount, async () => {
    AccountUpdate.fundNewAccount(deployerAccount);
    await zkApp.deploy({ verificationKey });
  });
  await deployTxn.prove();
  await deployTxn.sign([deployerKey, zkAppPrivateKey]).send();
  console.log('Deployed.\n');

  const proveOnlyTimes = [];
  console.log(`Running ${WARMUPS} warmup + ${REPEATS} timed ping() calls...`);

  for (let i = 0; i < WARMUPS + REPEATS; i++) {
    const isWarmup = i < WARMUPS;
    const label = isWarmup ? '[Warmup]' : `[Timed ${i - WARMUPS + 1}/${REPEATS}]`;

    const txn = await Mina.transaction(deployerAccount, async () => {
      await zkApp.ping();
    });

    const p0 = performance.now();
    await txn.prove();
    const p1 = performance.now();

    await txn.sign([deployerKey]).send();

    const proveOnlyMs = p1 - p0;
    console.log(`${label} prove()=${proveOnlyMs.toFixed(1)}ms`);

    if (!isWarmup) proveOnlyTimes.push(proveOnlyMs);
  }

  const stat = (arr) => ({
    mean: +mean(arr).toFixed(1),
    median: +median(arr).toFixed(1),
    stddev: +stddev(arr).toFixed(1),
    samples: arr.map((t) => +t.toFixed(1)),
  });

  const pingStats = stat(proveOnlyTimes);

  console.log(`\nping() proof_generation_time_ms median: ${pingStats.median}`);
  console.log(`ping() constraints: ${constraintsPing}`);

  // Add A/B/C context when those result files are available.
  const comparison = {};
  const datasetDirs = fs.existsSync('results/runs') ? fs.readdirSync('results/runs') : [];
  for (const dir of datasetDirs) {
    const circuitFiles = {
      A: `results/runs/${dir}/contract_expA_commitment.json`,
      B: `results/runs/${dir}/contract_expB_commitment_expiry.json`,
      C: `results/runs/${dir}/contract_expC_full.json`,
    };
    comparison[dir] = {};
    for (const [circuit, file] of Object.entries(circuitFiles)) {
      if (!fs.existsSync(file)) continue;
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const circuitSamples = data.proof_generation_time_ms_samples;
      if (!Array.isArray(circuitSamples)) continue;

      const circuitMedian = data.proof_generation_time_ms_median;
      const marginalMs = +(circuitMedian - pingStats.median).toFixed(1);
      const fixedOverheadShare = +((pingStats.median / circuitMedian) * 100).toFixed(1);

      let test = null;
      try {
        test = mannWhitneyU(pingStats.samples, circuitSamples);
      } catch (e) {
        test = { error: e.message };
      }

      comparison[dir][circuit] = {
        circuit_constraints: data.constraints_rows,
        circuit_median_ms: circuitMedian,
        ping_median_ms: pingStats.median,
        marginal_ms_over_ping_floor: marginalMs,
        ping_share_of_total_latency_pct: fixedOverheadShare,
        mann_whitney_vs_ping: test,
      };
    }
  }

  const output = {
    experiment: 'proof_decomposition_ping_baseline',
    contract_type: 'SmartContract (TrivialContract)',
    method: 'ping (1 state read + 1 state write, no commitment/comparator/Merkle logic)',
    constraints_rows: constraintsPing,
    compile_time_s: compileTimeS,
    proof_generation_time_ms: pingStats,
    comparison_vs_circuits_ABC: comparison,
    interpretation_note:
      'ping_share_of_total_latency_pct estimates how much of each circuit\'s ' +
      'median proving latency is attributable to the shared recursive-proof/' +
      'scaffolding floor rather than that circuit\'s own application logic. ' +
      'This does not by itself separate Pickles recursion cost from generic ' +
      'SmartContract method scaffolding cost -- see the file header comment ' +
      'for the additional ZkProgram-baseline experiment that would be needed ' +
      'for that finer split.',
  };

  fs.mkdirSync('results/runs', { recursive: true });
  fs.writeFileSync('results/runs/proof_decomposition.json', JSON.stringify(output, null, 2));
  console.log('\nSaved: results/runs/proof_decomposition.json');
  console.log(JSON.stringify(comparison, null, 2));
}

runExperiment().catch((err) => {
  console.error('Experiment failed:', err);
  process.exit(1);
});
