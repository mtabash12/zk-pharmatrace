# Figures

`Fig1.png` is the conceptual requirements/technology diagram used in the manuscript.
`Fig3.png`--`Fig6.png` are the publication PNGs used by the LaTeX source. `Fig2` is
drawn directly in LaTeX/TikZ.

## Editable chart source

`ZK_PharmaTrace_Figure_Data_and_Charts.xlsx` is the editable source for Fig3--Fig6.
The workbook contains:

- Fig3 AES encryption medians imported from the frozen Dataset 1 and Dataset 2 JSON files.
- Fig4 and Fig5 raw 20-trial proof samples, with Excel formulas for the median, Q1, Q3, and custom IQR error bars.
- Fig6 raw five-run end-to-end stage timings, with Excel formulas for per-trial shares, mean shares, and stage medians.
- Native Excel charts linked directly to those cells.

To export a figure in Microsoft Excel, open the relevant worksheet, right-click the
chart, choose **Save as Picture**, select PNG, and save it as `Fig3.png`, `Fig4.png`,
`Fig5.png`, or `Fig6.png`.

The archived measurement JSON files under `results/paper/` remain the numerical
measurement record. There is intentionally no separate Python figure-generation
script in the final package; the Excel workbook is the human-editable chart source.
