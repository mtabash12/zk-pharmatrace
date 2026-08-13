# Paper source

This directory contains the manuscript source synchronized with the final
reproducibility package:

- `ZK_PharmaTrace_FINAL.tex`
- `references.bib`
- `ZK_PharmaTrace_FINAL.pdf` (compiled from the files above)

Publication figures are stored under `../figures/`. The LaTeX source includes a
`\graphicspath` entry so it can be compiled directly from this directory.

Build with:

```bash
bash ../scripts/build-paper.sh
```

Fig3--Fig6 are stored under `../figures/`. Their editable chart data and native
Excel charts are in `../figures/ZK_PharmaTrace_Figure_Data_and_Charts.xlsx`. To
change or re-export a chart, update the workbook and save the resulting image with
the corresponding manuscript filename before running the build command above.
