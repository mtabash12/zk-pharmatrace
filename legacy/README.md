# Legacy code

## `standalone-zkprograms/`

Historical standalone prototypes (`zk-pharmatrace-circuit-a.js`,
`-b.js`, `-c.js`), each a separate `ZkProgram` built and benchmarked on
its own. They predate the unified `PharmaTraceContract`: their
commitment is computed over a smaller field set, and their expiry logic
is an earlier version that does not use
`assertExpirySlotConsistentWithDate()`.

**They are not the source of the final A/B/C measurements reported in
the paper.** The paper's Circuit A/B/C results come from the three
verification methods (`verifyCommitment`, `verifyCommitmentAndExpiry`,
`verifyFull`) inside the single deployed `contracts/PharmaTraceContract.js`,
benchmarked by `experiments/contract-bench.js`
(`npm run zk-pharmatrace-contract`).

These files are kept only as a historical record of the earlier,
pre-unification design. They are not run by `npm run experiment:all` or
by `npm run reproduce`, and are not part of the reproducibility package
for the paper's results.
