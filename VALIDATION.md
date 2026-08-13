# Final package validation

Validation date: 2026-08-12

This archive was synchronized against the final manuscript, the frozen paper-result JSON files, and the Excel chart workbook.

Checks completed during packaging:

- All `.js` and `.mjs` files pass `node --check` syntax validation.
- All JSON files parse successfully.
- `figures/ZK_PharmaTrace_Figure_Data_and_Charts.xlsx` contains native Excel charts for Fig3--Fig6. Its imported values were cross-checked against the frozen JSON files; the chart-driving median/IQR formulas and end-to-end share formulas reproduce the underlying archived measurements used for the manuscript figures.
- The former Python figure-generation script and its NumPy/Matplotlib requirements file are intentionally absent; figure editing/export is handled through the Excel workbook.
- `scripts/recompute-dataset-stats.js` confirms the manuscript dataset counts: 1,889 records / 7 reporters / 10 buyers / 88 NDCs / 50 products for ARCOS-1, and 6,278 records / 18 reporters / 49 buyers / 159 NDCs for ARCOS-2.
- The manuscript compiles to an 18-page PDF with BibTeX; no undefined citations or undefined cross-references remain.
- The compiled PDF was rendered for visual inspection; no clipping or page-level overlap was observed.
- The final manuscript explicitly documents the functional security suite's `proofsEnabled:false` execution mode and the standalone IPFS same-blob/same-CID cache caveat.
- Historical ARCOS expiry mapping is normalized to Unix milliseconds; `tests/expiry-units.test.mjs` is included as a runtime regression guard.

Runtime reproduction of o1js experiments requires `npm ci` on Node.js 22.23.1. Network-dependent IPFS/end-to-end experiments additionally require `PINATA_JWT` and outbound network access. The frozen measurements under `results/paper/` are preserved as read-only evidence and should not be overwritten by fresh runs.
