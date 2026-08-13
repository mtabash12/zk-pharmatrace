# `results/` layout

- **`results/paper/<dataset>/`** contains the frozen archived measurements used
  by the manuscript. These JSON files are the numerical source of truth for the
  published tables and Fig3--Fig6. Do not overwrite them when reproducing the
  experiments.

- **`results/runs/<dataset>/`** is the destination for fresh reproduction runs.
  Timing measurements can drift across machines and sessions, so fresh runs are
  expected to be compared against, not substituted for, the frozen paper files.

The archive includes, for both ARCOS datasets, AES, standalone IPFS, A/B/C
SmartContract proving, B0 direct-verification, end-to-end, and 12-scenario
functional adversarial-regression results. `proof_decomposition1.json` is also
retained as supporting context for the proving-floor discussion.

The B0 `zk_premium` metadata describes an **implementation-level ZK
proving-latency premium** relative to direct plaintext verification of the same
nine-field commitment predicate; it must not be interpreted as a decomposition
of the pure cryptographic cost of privacy.
