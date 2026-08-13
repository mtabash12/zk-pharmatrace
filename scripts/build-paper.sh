#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/paper"
JOB="ZK_PharmaTrace_FINAL"
if command -v bibtex >/dev/null 2>&1; then
  BIBTEX=bibtex
elif command -v bibtex.original >/dev/null 2>&1; then
  BIBTEX=bibtex.original
else
  echo "BibTeX executable not found (tried bibtex and bibtex.original)." >&2
  exit 127
fi
pdflatex -interaction=nonstopmode -halt-on-error "$JOB.tex"
"$BIBTEX" "$JOB"
pdflatex -interaction=nonstopmode -halt-on-error "$JOB.tex"
pdflatex -interaction=nonstopmode -halt-on-error "$JOB.tex"
echo "Built $ROOT/paper/$JOB.pdf"
