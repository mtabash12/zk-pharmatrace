// ARCOS loader and transaction mapper.

import fs from 'fs';
import crypto from 'crypto';
import { Field, Poseidon } from 'o1js';

// Domain tag keeps these commitments separate from unrelated Poseidon hashes.
export const DOMAIN_SEPARATOR = Poseidon.hash([Field(BigInt('0x' + Buffer.from('ZK-PharmaTrace-v1').toString('hex')))]);

// Map arbitrary bytes into one field element for the commitment.
export function hashToField(buffer) {
  const digestHex = crypto.createHash('sha256').update(buffer).digest('hex');
  const digestBigInt = BigInt('0x' + digestHex) % Field.ORDER;
  return Field(digestBigInt);
}

// Fresh nonce used in the commitment and replay nullifier.
export function generateNonce() {
  return Field.random();
}

// Stable UInt64-safe encoding for ARCOS text fields.
export function encodeToUInt64Safe(str) {
  const hash = crypto.createHash('sha256').update(String(str)).digest();
  let value = 0n;
  for (let i = 0; i < 6; i++) value = (value << 8n) | BigInt(hash[i]);
  return value;
}

// ARCOS transaction IDs are not globally unique, so batchId uses a composite key.
export function deriveBatchId(record) {
  const key = [
    'BATCH',
    record.transactionId,
    record.reporterDeaNo,
    record.ndc,
    record.transactionDate,
    record.quantity,
  ].join(':');
  return encodeToUInt64Safe(key);
}

// Parse ARCOS dates as Unix milliseconds.
export function parseArcosDate(raw) {
  const s = String(raw).trim();
  if (/^\d{8}$/.test(s)) {
    const year = +s.slice(0, 4);
    const month = +s.slice(4, 6);
    const day = +s.slice(6, 8);
    return Date.UTC(year, month - 1, day);
  }
  const parts = s.split('/');
  if (parts.length === 3) {
    const [mm, dd, yyyy] = parts.map(Number);
    return Date.UTC(yyyy, mm - 1, dd);
  }
  const parsed = Date.parse(s);
  if (!Number.isNaN(parsed)) return parsed;
  throw new Error(`Could not parse ARCOS date: "${raw}"`);
}

const EXPIRY_VALIDITY_DAYS = 730; // prototype assumption: two years from transaction date

// Historical fallback expiry, also in milliseconds.
export function deriveExpiryDate(transactionDateRaw) {
  const txTimestamp = parseArcosDate(transactionDateRaw);
  return txTimestamp + EXPIRY_VALIDITY_DAYS * 86400 * 1000;
}

// Convert a millisecond timestamp to the corresponding Mina slot.
export function deriveExpirySlot(expiryDateMs, networkConstants) {
  const { genesisTimestamp, slotTime } = networkConstants;
  const genesisMs = genesisTimestamp.toBigInt();
  const slotMs = slotTime.toBigInt();
  const expiryMs = BigInt(expiryDateMs);
  if (expiryMs <= genesisMs) return 0n; // before genesis
  const slot = (expiryMs - genesisMs) / slotMs; // integer division floors to the slot start
  return slot;
}

// In-circuit link between the committed expiryDate and the public expirySlot.
export function assertExpirySlotConsistentWithDate(expiryDate, expirySlot, genesisTimestampMs, slotTimeMs) {
  const slotAsUInt64 = expirySlot.toUInt64();
  const lowerBound = genesisTimestampMs.add(slotTimeMs.mul(slotAsUInt64));
  const upperBound = lowerBound.add(slotTimeMs);
  expiryDate.assertGreaterThanOrEqual(lowerBound);
  expiryDate.assertLessThan(upperBound);
}

// Remove one pair of surrounding CSV quotes.
function stripQuotes(cell) {
  const trimmed = cell.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  return trimmed;
}

// Split one CSV row without breaking quoted fields.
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
          i++; // skip the second quote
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

function parseDelimited(content, delimiter) {
  const lines = content.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length === 0) return [];
  const headers = splitCsvLine(lines[0], delimiter).map((h) => stripQuotes(h));
  const rows = [];
  const droppedLines = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = splitCsvLine(lines[i], delimiter);
    if (cols.length !== headers.length) {
      droppedLines.push(i + 1);
      continue;
    }
    const row = {};
    headers.forEach((h, idx) => (row[h] = cols[idx] !== undefined ? stripQuotes(cols[idx]) : ''));
    rows.push(row);
  }
  if (droppedLines.length > 0) {
    console.warn(
      `parseDelimited: dropped ${droppedLines.length} malformed line(s) ` +
        `(column count mismatch even after quote-aware parsing): lines ${droppedLines.slice(0, 10).join(', ')}` +
        (droppedLines.length > 10 ? ', ...' : '')
    );
  }
  return rows;
}

// ARCOS exports use slightly different column names depending on the source.
const COLUMN_ALIASES = {
  transactionId: ['TRANSACTION_ID', 'transaction_id'],
  reporterDeaNo: ['REPORTER_DEA_NO', 'reporter_dea_no'],
  buyerDeaNo: ['BUYER_DEA_NO', 'buyer_dea_no'],
  ndc: ['NDC_NO', 'ndc_no'],
  drugName: ['DRUG_NAME', 'drug_name'],
  quantity: ['QUANTITY', 'quantity'],
  transactionDate: ['TRANSACTION_DATE', 'transaction_date'],
};

function resolveColumnMap(actualHeaders) {
  const lowerToActual = new Map(actualHeaders.map((h) => [h.toLowerCase(), h]));
  const resolved = {};
  for (const [field, aliases] of Object.entries(COLUMN_ALIASES)) {
    const match = aliases.find((a) => lowerToActual.has(a.toLowerCase()));
    if (match) resolved[field] = lowerToActual.get(match.toLowerCase());
  }
  return resolved;
}

// Some exports write transaction IDs as decimal-looking strings such as 58108.0.
function cleanNumericString(raw) {
  const s = String(raw).trim();
  return /^\d+\.0+$/.test(s) ? s.split('.')[0] : s;
}

export function loadArcosSample(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`ARCOS data file not found: ${filePath}`);
  }
  const content = fs.readFileSync(filePath, 'utf8');
  const delimiter = filePath.endsWith('.tsv') ? '\t' : ',';
  const rawRows = parseDelimited(content, delimiter);
  if (rawRows.length === 0) return [];

  const colMap = resolveColumnMap(Object.keys(rawRows[0]));
  const required = ['transactionId', 'reporterDeaNo', 'ndc', 'transactionDate'];
  const missing = required.filter((f) => !colMap[f]);
  if (missing.length > 0) {
    throw new Error(
      `ARCOS file is missing required columns (${missing.join(', ')}). ` +
        `Columns found: ${Object.keys(rawRows[0]).join(', ')}`
    );
  }

  return rawRows.map((row) => ({
    transactionId: cleanNumericString(row[colMap.transactionId]),
    reporterDeaNo: row[colMap.reporterDeaNo],
    buyerDeaNo: colMap.buyerDeaNo ? row[colMap.buyerDeaNo] : null,
    ndc: row[colMap.ndc],
    drugName: colMap.drugName ? row[colMap.drugName] : null,
    quantity: colMap.quantity && row[colMap.quantity] ? +row[colMap.quantity] : null,
    transactionDate: row[colMap.transactionDate],
  }));
}

// The prototype enrolls the first N unique reporter DEA numbers from the sample.
// Each leaf also includes the wallet key used to sign contract calls.
export function buildAuthorizedManufacturerLeaf(manufacturerIdField, publicKey) {
  return Poseidon.hash([manufacturerIdField, publicKey.x, publicKey.isOdd.toField()]);
}

export function buildAuthorizedManufacturerSet(records, maxCount = 10) {
  const seen = [];
  for (const r of records) {
    if (!seen.includes(r.reporterDeaNo)) {
      seen.push(r.reporterDeaNo);
      if (seen.length >= maxCount) break;
    }
  }
  return seen;
}

export function mapARCOSToPharmaTraceTransaction(record) {
  return {
    drugId: encodeToUInt64Safe(`NDC:${record.ndc}`),
    batchId: deriveBatchId(record),
    manufacturerId: encodeToUInt64Safe(`DEA:${record.reporterDeaNo}`),
    expiryDate: BigInt(Math.floor(deriveExpiryDate(record.transactionDate))),
    // Some ARCOS exports omit quantity; use 1 in that case.
    quantity: BigInt(record.quantity != null && record.quantity !== '' ? Math.max(1, Math.floor(+record.quantity)) : 1),
    _raw: record,
  };
}

function resolveDefaultDataPath() {
  const candidates = ['data/arcos_raw_sample.csv', 'data/arcos_raw_sample.tsv'];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}

// Load ARCOS records, with a small synthetic fallback for local testing.
export function loadTransactionSource({
  dataPath = process.env.ARCOS_DATA_PATH || resolveDefaultDataPath(),
  count = 50,
  syntheticGenerator,
} = {}) {
  try {
    const records = loadArcosSample(dataPath);
    if (records.length === 0) {
      throw new Error('ARCOS file exists but is empty or unparseable.');
    }
    console.warn(`[data_source=arcos_real] Loaded ${records.length} real records from ${dataPath}`);
    return { records: records.slice(0, count), dataSource: 'arcos_real', sourcePath: dataPath };
  } catch (err) {
    console.warn(
      `[data_source=synthetic_fallback] Could not load ARCOS data (${err.message}). ` +
        `Using synthetic fallback data. Put the source file at ` +
        `"${dataPath}" or set ARCOS_DATA_PATH in .env.`
    );
    const gen = syntheticGenerator ?? defaultSyntheticGenerator;
    const records = Array.from({ length: count }, (_, i) => gen(i + 1));
    return { records, dataSource: 'synthetic_fallback', sourcePath: null };
  }
}

function defaultSyntheticGenerator(seed) {
  return {
    transactionId: `SYN-TXN-${seed}`,
    reporterDeaNo: `SYN${(seed % 10).toString().padStart(6, '0')}`,
    buyerDeaNo: `SYN-BUY-${seed}`,
    ndc: `00000-000${seed % 1000}`,
    drugName: 'SYNTHETIC',
    quantity: (seed * 37) % 500,
    transactionDate: '20250101', // fixed date for the synthetic fallback
  };
}
