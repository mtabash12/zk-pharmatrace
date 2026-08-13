// AES-256-GCM microbenchmark.

import 'dotenv/config';
import crypto from 'crypto';
import { pathToFileURL } from 'url';
import fs from 'fs';
import { loadTransactionSource, mapARCOSToPharmaTraceTransaction } from '../../data/arcosLoader.js';
import { median, stddev } from '../../lib/stats.js';

const RECORD_COUNTS = [100, 500, 1000];
const REPEATS = 5;

export function buildRecordFromSource(record, dataSource) {
  if (dataSource === 'synthetic_fallback') {
    return JSON.stringify({
      transaction_id: record.transactionId,
      drug_ndc: record.ndc,
      quantity: record.quantity,
      sender: record.reporterDeaNo,
      receiver: record.buyerDeaNo,
      date: record.transactionDate,
      dosage_units: record.quantity,
    });
  }
  const mapped = mapARCOSToPharmaTraceTransaction(record);
  return JSON.stringify({
    transaction_id: record.transactionId,
    drug_ndc: record.ndc,
    drug_name: record.drugName,
    quantity: record.quantity,
    reporter_dea_no: record.reporterDeaNo,
    buyer_dea_no: record.buyerDeaNo,
    transaction_date: record.transactionDate,
    derived_batch_id: mapped.batchId.toString(),
    // Keep this payload schema unchanged so archived byte counts remain comparable.
    derived_expiry_date: (mapped.expiryDate / 1000n).toString(),
  });
}

export function encryptAES256GCM(plaintext, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { iv, encrypted, authTag: cipher.getAuthTag() };
}

export function decryptAES256GCM(encrypted, key, iv, authTag) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

async function runExperiment() {
  const key = crypto.randomBytes(32);
  const results = [];

  console.log('--------------------------------------------------');
  console.log(' Experiment 1: AES-256-GCM Encryption Performance');
  console.log('--------------------------------------------------\n');

  // Load once and cycle if the sample is smaller than the requested batch.
  const maxCount = Math.max(...RECORD_COUNTS);
  const { records: sourceRecords, dataSource, sourcePath } = loadTransactionSource({ count: maxCount });

  // Write results under the selected dataset's run directory.
  const isDataset2 = /sample2|hydrocodone|west_?virginia|_wv/i.test(sourcePath || '');
  const defaultRawDir = isDataset2 ? 'results/runs/arcos2_hydrocodone_wv' : 'results/runs/arcos1_oxycodone_vt';

  for (const count of RECORD_COUNTS) {
    const records = Array.from({ length: count }, (_, i) =>
      buildRecordFromSource(sourceRecords[i % sourceRecords.length], dataSource)
    );
    const plaintextSizeBytes = records.reduce((sum, r) => sum + Buffer.byteLength(r, 'utf8'), 0);

    const encTimes = [];
    const decTimes = [];
    let ciphertextSizeBytes = 0;

    for (let rep = 0; rep < REPEATS; rep++) {
      const t0 = performance.now();
      const encryptedRecords = records.map((r) => encryptAES256GCM(r, key));
      const t1 = performance.now();
      encTimes.push(t1 - t0);

      if (rep === 0) {
        ciphertextSizeBytes = encryptedRecords.reduce(
          (sum, e) => sum + e.iv.length + e.encrypted.length + e.authTag.length,
          0
        );
      }

      const t2 = performance.now();
      encryptedRecords.forEach((e) => decryptAES256GCM(e.encrypted, key, e.iv, e.authTag));
      const t3 = performance.now();
      decTimes.push(t3 - t2);
    }

    const overheadBytes = ciphertextSizeBytes - plaintextSizeBytes;
    const overheadPercent = (overheadBytes / plaintextSizeBytes) * 100;

    const row = {
      records: count,
      data_source: dataSource,
      encryption_time_ms_median: +median(encTimes).toFixed(3),
      encryption_time_ms_stddev: +stddev(encTimes).toFixed(3),
      decryption_time_ms_median: +median(decTimes).toFixed(3),
      decryption_time_ms_stddev: +stddev(decTimes).toFixed(3),
      plaintext_size_KB: +(plaintextSizeBytes / 1024).toFixed(2),
      ciphertext_size_KB: +(ciphertextSizeBytes / 1024).toFixed(2),
      overhead_KB: +(overheadBytes / 1024).toFixed(2),
      overhead_percent: +overheadPercent.toFixed(2),
    };

    results.push(row);
    console.table([row]);
  }

  const RESULTS_DIR = process.env.RESULTS_DIR || defaultRawDir;
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  fs.writeFileSync(`${RESULTS_DIR}/exp1_encryption_results.json`, JSON.stringify(results, null, 2));
  console.log(`\nResults saved to ${RESULTS_DIR}/exp1_encryption_results.json`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  runExperiment().catch(console.error);
}
