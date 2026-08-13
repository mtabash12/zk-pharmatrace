#!/usr/bin/env bash
# Run the local ZK-PharmaTrace experiments for one or both ARCOS datasets.
#
# Usage:
#   npm run reproduce        # both datasets (ARCOS-1 then ARCOS-2)
#   npm run reproduce:d1     # ARCOS-1 (Vermont / oxycodone) only
#   npm run reproduce:d2     # ARCOS-2 (West Virginia / hydrocodone) only
#   DATASET=1 bash scripts/reproduce-all.sh   # equivalent to reproduce:d1
#
# Network-dependent IPFS/E2E runs are left out by default because they need
# PINATA_JWT and outbound network access. Local results go to results/runs/;
# archived paper results under results/paper/ are never overwritten.

set -euo pipefail
cd "$(dirname "$0")/.."

echo "=================================================="
echo " ZK-PharmaTrace — reproduction run"
echo " Node: $(node --version)   npm: $(npm --version)"
echo "=================================================="

echo -e "\n[1/7] Installing pinned dependencies (npm ci)..."
npm ci

echo -e "\n[2/7] Expiry-unit regression check..."
npm run test:expiry-units

run_dataset() {
  local n="$1"
  local path="$2"
  local dir="$3"
  export ARCOS_DATA_PATH="$path"
  export RESULTS_DIR="$dir"

  echo -e "\n=================================================="
  echo " Dataset ARCOS-$n ($path)"
  echo "=================================================="

  echo -e "\n[3/7] Encryption benchmark (AES-256-GCM)..."
  npm run exp1-encryption

  echo -e "\n[4/7] Security attack suite (real contract)..."
  npm run exp4-security

  echo -e "\n[5/7] PharmaTraceContract benchmark (Circuits A/B/C, SmartContract)..."
  npm run zk-pharmatrace-contract

  echo -e "\n[6/7] No-ZK baseline (B0) — runs after the contract benchmark so it"
  echo "      can read this dataset's Circuit A result for the ZK premium multiplier..."
  node experiments/baseline-no-zk.js

  echo -e "\n[7/7] Summary statistics for ARCOS-$n..."
  node experiments/summary.js

  unset ARCOS_DATA_PATH
  unset RESULTS_DIR
}

DATASET="${DATASET:-both}"

case "$DATASET" in
  1)
    run_dataset 1 "data/arcos_raw_sample.csv" "results/runs/arcos1_oxycodone_vt"
    ;;
  2)
    run_dataset 2 "data/arcos_sample2_hydrocodone_wv.csv" "results/runs/arcos2_hydrocodone_wv"
    ;;
  both)
    run_dataset 1 "data/arcos_raw_sample.csv" "results/runs/arcos1_oxycodone_vt"
    run_dataset 2 "data/arcos_sample2_hydrocodone_wv.csv" "results/runs/arcos2_hydrocodone_wv"
    ;;
  *)
    echo "Unknown DATASET='$DATASET' (expected 1, 2, or both)" >&2
    exit 1
    ;;
esac

echo -e "\n=================================================="
echo " Done. Results written under results/runs/<dataset>/"
echo " (Optional, needs PINATA_JWT + network: npm run exp2-ipfs, npm run end-to-end)"
echo "=================================================="
