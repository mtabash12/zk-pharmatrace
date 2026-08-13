# ZK-PharmaTrace

Privacy-preserving pharmaceutical traceability on Mina Protocol using
zk-SNARKs (Kimchi/Pickles via o1js). Proves knowledge of a drug
transaction's identity, expiry validity, and reporting-entity
authorization without revealing the underlying fields — evaluated
against real ARCOS controlled-substance transaction data.

This repository is the synchronized reproducibility companion to the paper
*"ZK-PharmaTrace"*. The final manuscript source, bibliography, compiled PDF,
figures, code, datasets, and frozen measurements are included. It covers
encryption, IPFS storage, zk-SNARK proving/verification, the smart
contract, and the security attack suite — the core implementation,
experiment harnesses, archived measurements, and publication figures
supporting the paper's empirical evaluation.

## Status

Research prototype accompanying the ZK-PharmaTrace manuscript. The
repository contains the final `PharmaTraceContract` implementation,
benchmark harnesses, archived measurements, a functional adversarial
regression suite, and the ARCOS-derived datasets used in the
evaluation. It implements a single official contract with a real
in-circuit expiry check, wallet-bound reporting-entity authorization,
and real nullifier-based replay protection. Some scope items are
**not yet implemented** — see [Known limitations](#known-limitations) below
before citing or extending results from this code.

## Requirements

- Node.js `22.23.1` exactly (see `.nvmrc` / `package.json#engines`) —
  o1js's Kimchi/Pickles proving has shown version-sensitive behavior
  (see `docs/implementation-notes/network-timestamp.md`), so results
  are only guaranteed reproducible on the pinned version.
- npm (ships with Node)
- Optional, for `exp2-ipfs` and `end-to-end` only: a Pinata account and
  API JWT (see `.env.example`)

## Setup

```bash
nvm use              # or install Node 22.23.1 manually
npm ci                # installs the exact pinned dependency tree
cp .env.example .env  # then fill in PINATA_JWT if you need exp2-ipfs/end-to-end
```

## Reproducing the results

```bash
npm run reproduce        # both datasets (ARCOS-1 and ARCOS-2)
npm run reproduce:d1     # ARCOS-1 (oxycodone, VT) only
npm run reproduce:d2     # ARCOS-2 (hydrocodone, WV) only
```

Each of these calls `scripts/reproduce-all.sh` (with `DATASET=both|1|2`),
which installs the pinned dependencies, runs the expiry-unit regression,
then executes the fully local encryption, security, A/B/C contract, B0, and summary
steps per dataset. Fresh outputs are written under the correct
`results/runs/<dataset>/` folder (the archived measurements behind the paper's tables live separately, in `results/paper/<dataset>/`, and are never touched by this script). `exp2-ipfs` and
`end-to-end` are excluded from this default path because they need real
Pinata credentials and network access — run them individually once `.env`
is configured:

```bash
npm run exp2-ipfs
npm run end-to-end
```

### Running things individually

| Command | What it does |
|---|---|
| `npm run exp1-encryption` | AES-256-GCM encryption benchmark |
| `npm run exp2-ipfs` | IPFS upload/retrieval via Pinata (needs `PINATA_JWT`) |
| `npm run exp3-zk` | Standalone zk-SNARK proof benchmark |
| `npm run exp4-security` | Functional adversarial regression suite against the deployed contract — see below |
| `npm run legacy:zk-pharmatrace-a/b/c` | Historical standalone ablation circuits (Circuit A/B/C as separate `ZkProgram`s) — kept for reference only, **not** the source of the paper's A/B/C measurements; see `legacy/README.md` |
| `npm run zk-pharmatrace-contract` | `PharmaTraceContract` benchmark — the paper's primary source of timing data |
| `npm run zk-pharmatrace-summary` | Aggregate summary statistics from `results/runs/` |
| `npm run end-to-end` | Full pipeline: encrypt → IPFS → prove → verify (needs `PINATA_JWT`) |
| `npm run test` | Alias for `exp4-security` — fastest correctness check |
| `npm run test:expiry-units` | Regression check that ARCOS historical expiry timestamps are Unix milliseconds |
| `npm run experiment:all` | Every local + network experiment in sequence, single-dataset (whatever `ARCOS_DATA_PATH` points to) |
| `npm run reproduce` / `reproduce:d1` / `reproduce:d2` / `reproduce:all` | Full per-dataset reproduction pipeline (see above) |

### Docker

```bash
docker build -t zk-pharmatrace .
docker run --rm -v $(pwd)/results:/app/results zk-pharmatrace
```

Runs `npm run reproduce` (both datasets) by default; override the
command to run a single dataset or a single experiment (see the
comment in `Dockerfile`).

## Project structure

```
ZK_PharmaTrace/
├── contracts/                    # PharmaTraceContract + trivial proving-floor contract
├── data/                         # ARCOS CSVs + unit-consistent loader/mapper
├── experiments/                  # AES, IPFS, A/B/C, B0, end-to-end, security
├── figures/                      # Publication PNGs + native Excel chart workbook
├── legacy/                       # Historical standalone ZkProgram ablations
├── lib/                          # Shared statistics helpers
├── paper/                        # Final LaTeX, bibliography, compiled PDF
├── results/
│   ├── paper/                    # Frozen measurements used by the manuscript
│   └── runs/                     # Fresh reproduction outputs
├── scripts/
│   ├── build-paper.sh
│   ├── recompute-dataset-stats.js
│   └── reproduce-all.sh
├── tests/expiry-units.test.mjs   # Seconds/ms regression guard
├── package.json / package-lock.json
└── README.md
```

The authoritative paper numbers are under `results/paper/`; fresh runs write to
`results/runs/`. The publication PNGs are accompanied by `figures/ZK_PharmaTrace_Figure_Data_and_Charts.xlsx`, which contains the archived chart inputs, Excel formulas, and native editable charts for Fig3--Fig6. The frozen JSON files under `results/paper/` remain the measurement archive.


## Building the manuscript

```bash
bash scripts/build-paper.sh
```

To edit or re-export Fig3--Fig6, open `figures/ZK_PharmaTrace_Figure_Data_and_Charts.xlsx` in Microsoft Excel. Each chart is linked to the displayed archived values/formulas; right-click a chart and choose **Save as Picture** to export a PNG using the manuscript filename.

The build uses `paper/ZK_PharmaTrace_FINAL.tex`, `paper/references.bib`, and
`figures/Fig1.png`/`Fig3.png`--`Fig6.png`.

## Security testing (`npm run exp4-security`)

`experiments/security/attack-tests.js` is a **functional adversarial
regression suite**: it deploys the real `PharmaTraceContract` on
`Mina.LocalBlockchain` and submits genuinely malicious transactions
against it — it does **not** simulate attacks with in-memory
`Set`/string comparisons. Covered scenarios (same 12, same names, as
Table XVIII in the manuscript):

 1. Wrong Verification Key
 2. Tampered Commitment
 3. Past / Stale Expiry Slot
 4. Unauthorized Manufacturer
 5. Unauthorized Root Update
 6. Manufacturer / Wallet Mismatch
 7. Replay (Double-Spend)
 8. Stale Witness
 9. CID / Ciphertext Substitution
10. Wrong Encryption Key
11. Wrong Authentication Tag
12. Integer Boundary (UInt64 Overflow)

Each scenario is a single deterministic trial per selected dataset. The frozen
paper results contain one complete 12/12 run for ARCOS-1 and one 12/12 run for
ARCOS-2 (24 scenario executions total). This validates that each exercised
attack class is caught (functional correctness), not the proving-time cost or
a repeated-trial attack-detection rate; `contract-bench.js` measures proving
performance. The contract-level rejection scenarios intentionally run on
`Mina.LocalBlockchain({ proofsEnabled: false })` and compile the contract with
`proofsEnabled: false` to exercise state/precondition/authorization/replay logic
without making the suite a proving-time benchmark. The Wrong Verification Key
scenario separately constructs a real proof and checks it against a mismatched
verification key.

This suite covers the functional/correctness side of the security
design. Property-based fuzzing and a systematic STRIDE/LINDDUN threat
analysis are broader efforts not yet implemented.

## Terminology note: `manufacturerId`

In the ARCOS evaluation, `manufacturerId` is an encoded reporting-entity
identifier derived from `REPORTER_DEA_NO`; it should not be interpreted
as an ARCOS-provided manufacturer-role label. The variable/field name
`manufacturerId` is kept as-is throughout the code (contract, circuits,
experiment scripts) to avoid an unrelated rename — only the prose here
and in the paper describes it as reporting-entity authorization.

## Standalone A/B/C sampling note

`experiments/contract-bench.js` calls `loadTransactionSource({ count: 50 })`.
The standalone A/B/C benchmark therefore uses the first 50 parsed records from
the selected ARCOS file as its source pool, builds the authorized-entity set
from that pool, and cycles through eligible records during the randomized
60-transaction timed schedule. The full 1,889- and 6,278-record files are used
for dataset characterization; they are not 60 distinct timed A/B/C inputs.

## Known limitations

Being explicit about what this package does and doesn't do:

- **Expiry units are normalized to Unix milliseconds.** `parseArcosDate()` and
  `deriveExpiryDate()` now use the same millisecond unit as Mina's genesis
  timestamp and slot duration. `expirySlot` remains caller-derived off-circuit
  rather than arithmetically re-derived inside the circuit (see
  `docs/implementation-notes/network-timestamp.md`). The two values are cross-checked
  on-chain: `assertExpirySlotConsistentWithDate()` constrains
  `expirySlot` to the slot window implied by `expiryDate`
  (`verifyCommitmentAndExpiry` / `verifyFull` in
  `contracts/PharmaTraceContract.js`), so a caller cannot submit an
  `expirySlot` inconsistent with the committed `expiryDate`.
- **The commitment binds the off-chain ciphertext/CID.**
  `ciphertextHash` and `cidDigest` are part of the Poseidon preimage in
  `computeCommitment()` (`contracts/PharmaTraceContract.js`), so a
  substituted ciphertext or CID no longer matches the on-chain
  commitment. Exercised on-chain by the CID/Ciphertext Substitution
  test in `experiments/security/attack-tests.js`. `schemaVersion` is
  not part of the preimage.
- **Single-role authorization only** (one `owner` key). No
  Manufacturer/Distributor/Pharmacy/Regulator role separation yet.
- **Single Merkle depth (8)** and no cross-system ZK baseline
  (Circom/Groth16, Halo2) evaluated yet.
- **No Mina Devnet deployment yet** — all reported measurements
  (`results/runs/<dataset>/end_to_end_results.json`, `"network": "local"`)
  are from `Mina.LocalBlockchain`. Local-verification latency is not a
  proxy for transaction-inclusion latency on a live network.
  `experiments/integration/end-to-end-benchmark.js` does contain a
  Devnet code path (`MINA_DEVNET_KEY` env var), but it has not been
  exercised to produce any of the results in this package.
- `results/paper/` contains the frozen measurement JSONs used in the paper.
  `figures/ZK_PharmaTrace_Figure_Data_and_Charts.xlsx` provides the human-editable
  source for Fig3--Fig6: it includes the plotted archived values, formula-based
  summaries (median/IQR and mean per-trial shares), and native Excel charts.
  The publication PNGs in `figures/` correspond to those final chart values.
- **IPFS evaluation depends on a single gateway (Pinata).** The standalone
  benchmark uses synthetic, dataset-independent payload sizes and reuses the
  same encrypted blob across the three repetitions for each nominal size;
  the frozen runs therefore have one CID per size and retrieval timing may
  include gateway/cache effects. No multi-gateway fallback measurement is
  reported.

## License

MIT — see `LICENSE`.

## Citation

If you use this code, please cite it — see `CITATION.cff` for the
current citation metadata. `CITATION.cff` intentionally omits a
`repository-code` URL and a `preferred-citation` for the paper until
those are finalized; fill them in before publishing this repository.
