// Recompute the dataset counts reported in Tables IV-VI.

import fs from 'fs';

function stripQuotes(cell) {
  const trimmed = cell.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  return trimmed;
}

// Local CSV splitter so this script does not need o1js.
function splitCsvLine(line, delimiter) {
  const cols = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
          current += ch;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
      current += ch;
    } else if (ch === delimiter) {
      cols.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  cols.push(current);
  return cols;
}

function parseCsv(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const headers = splitCsvLine(lines[0], ',').map((h) => stripQuotes(h).toLowerCase());
  const rows = [];
  const dropped = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = splitCsvLine(lines[i], ',');
    if (cols.length !== headers.length) {
      dropped.push(i + 1);
      continue;
    }
    const row = {};
    headers.forEach((h, idx) => (row[h] = stripQuotes(cols[idx] ?? '')));
    rows.push(row);
  }
  return { rows, dropped, totalLines: lines.length - 1 };
}

function describeDataset(label, filePath) {
  const { rows, dropped, totalLines } = parseCsv(filePath);

  const reporterField = 'reporter_dea_no';
  const buyerField = 'buyer_dea_no';
  const ndcField = 'ndc_no';
  const productField = 'product_name';
  const drugField = 'drug_name';
  const stateField = 'buyer_state';

  const uniq = (field) => new Set(rows.map((r) => r[field]).filter(Boolean)).size;

  console.log(`\n=== ${label} (${filePath}) ===`);
  console.log(`Raw non-header lines in file: ${totalLines}`);
  console.log(`Rows parsed successfully:     ${rows.length}`);
  console.log(`Rows dropped (still malformed after quote-aware parsing): ${dropped.length}`);
  if (dropped.length > 0) console.log(`  Dropped line numbers: ${dropped.slice(0, 20).join(', ')}${dropped.length > 20 ? ', ...' : ''}`);
  console.log(`Reporting Entities (unique ${reporterField}): ${uniq(reporterField)}`);
  console.log(`Buyer Entities (unique ${buyerField}):        ${uniq(buyerField)}`);
  console.log(`NDC Identifiers (unique ${ndcField}):          ${uniq(ndcField)}`);
  console.log(`Pharmaceutical Products (unique ${productField}): ${uniq(productField)}`);
  console.log(`Distinct drug_name values: ${uniq(drugField)}`);
  console.log(`Distinct buyer_state values: ${uniq(stateField)}`);

  return { transactions: rows.length, reportingEntities: uniq(reporterField), buyerEntities: uniq(buyerField), ndcIdentifiers: uniq(ndcField), products: uniq(productField) };
}

const d1 = describeDataset('Dataset 1 (Vermont / oxycodone)', 'data/arcos_raw_sample.csv');
const d2 = describeDataset('Dataset 2 (West Virginia / hydrocodone)', 'data/arcos_sample2_hydrocodone_wv.csv');

console.log('\n=== Summary (compare against Tables IV–VI in the manuscript) ===');
console.table({
  'Dataset 1 (VT)': d1,
  'Dataset 2 (WV)': d2,
});
