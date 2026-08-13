// Combine A/B/C results into one summary.

import fs from 'fs';
import { mannWhitneyU, holmCorrection } from '../lib/stats.js';

const RESULTS_DIR = process.env.RESULTS_DIR || 'results';

const files = [
  { key: 'A', path: `${RESULTS_DIR}/contract_expA_commitment.json`, label: 'Commitment Only' },
  { key: 'B', path: `${RESULTS_DIR}/contract_expB_commitment_expiry.json`, label: '+ Expiry Validation' },
  { key: 'C', path: `${RESULTS_DIR}/contract_expC_full.json`, label: '+ Wallet Auth + Nullifier' },
];

const missing = files.filter((f) => !fs.existsSync(f.path));
if (missing.length > 0) {
  console.error('Missing result files — run the following experiments first:');
  missing.forEach((f) => console.error(`   - ${f.path} (${f.label})`));
  process.exit(1);
}

const data = files.map((f) => ({ ...JSON.parse(fs.readFileSync(f.path, 'utf8')), label: f.label }));

console.log('--------------------------------------------------');
console.log(' ZK-PharmaTrace Circuit — Incremental Complexity Summary (A → B → C)');
console.log('--------------------------------------------------\n');

const summary = data.map((d, i) => {
  const prevConstraints = i > 0 ? data[i - 1].constraints_rows : null;
  const prevProofTime = i > 0 ? data[i - 1].proof_generation_time_ms_median : null;

  return {
    Stage: d.label,
    Constraints: d.constraints_rows,
    'Δ Constraints': prevConstraints !== null ? d.constraints_rows - prevConstraints : '—',
    'Proof Gen (ms, median)': d.proof_generation_time_ms_median,
    'Δ Proof Gen (ms)': prevProofTime !== null ? +(d.proof_generation_time_ms_median - prevProofTime).toFixed(1) : '—',
    'Compile (s)': d.compile_time_s,
    N: d.proof_generation_time_ms_samples?.length ?? d.proofs_valid,
  };
});

console.table(summary);

// Skip significance tests when an older result file has no raw samples.
const pairs = [
  ['A', 'B'],
  ['B', 'C'],
  ['A', 'C'],
];

const byKey = Object.fromEntries(files.map((f, i) => [f.key, data[i]]));
const hasSamples = files.every((f) => Array.isArray(byKey[f.key].proof_generation_time_ms_samples));

let statisticalTests = null;

if (!hasSamples) {
  console.log('\nRaw per-repetition samples not found in one or more result files.');
  console.log('   Re-run npm run zk-pharmatrace-contract to regenerate the PharmaTraceContract');
  console.log('   A/B/C results with samples included, then re-run this summary.');
} else {
  console.log('\n==================================================');
  console.log(' Statistical Significance (Mann-Whitney U, two-sided, α = 0.05)');
  console.log(' Metric: proof generation time (txn.prove()), the paper\'s primary latency measure.');
  console.log('--------------------------------------------------\n');

  const rawTests = pairs.map(([keyA, keyB]) => {
    const a = byKey[keyA];
    const b = byKey[keyB];
    return {
      Comparison: `${keyA} vs ${keyB}`,
      n: a.proof_generation_time_ms_samples.length,
      genTest: mannWhitneyU(a.proof_generation_time_ms_samples, b.proof_generation_time_ms_samples),
    };
  });

  const genTests = rawTests.map(t => t.genTest);

  holmCorrection(genTests);

  statisticalTests = rawTests.map((t, i) => ({
    Comparison: t.Comparison,
    'n (each group)': t.n,
    'Proof Gen: U': genTests[i].U,
    'Proof Gen: p-value': genTests[i].pValue,
    'Proof Gen: Holm α': genTests[i].holmAlpha,
    'Proof Gen: significant?': genTests[i].holmSignificant ? 'Yes' : 'No',
  }));

  console.table(statisticalTests.map((t) => ({ ...t, 'Proof Gen: p-value': t['Proof Gen: p-value'].toPrecision(4) })));
  console.log('Interpretation: p < 0.05 means the timing difference between the two stages is');
  console.log('unlikely to be due to random noise given the sample size above (non-parametric test,');
  console.log('no assumption of a normal distribution — appropriate for latency measurements).');
}

fs.mkdirSync(RESULTS_DIR, { recursive: true });
fs.writeFileSync(
  `${RESULTS_DIR}/contract_pharmatrace_incremental_summary.json`,
  JSON.stringify({ summary, statisticalTests }, null, 2)
);
console.log(`\nSummary saved to ${RESULTS_DIR}/contract_pharmatrace_incremental_summary.json`);
console.log('Use the summary table in Section VI (Incremental Complexity Evaluation) of the paper,');
console.log('and the significance table to support any claim that added constraints meaningfully');
console.log('increased proof generation / verification time.');
