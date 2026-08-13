// Pinata/IPFS latency benchmark.

import 'dotenv/config';
import fs from 'fs';
import crypto from 'crypto';
import axios from 'axios';
import FormData from 'form-data';
import { pathToFileURL } from 'url';
import { median } from '../../lib/stats.js';

const PINATA_JWT = process.env.PINATA_JWT;
const RECORD_COUNTS = [100, 500]; // keep the network test small
const REPEATS = 3;

// Only require credentials when this file is run directly.
if (import.meta.url === pathToFileURL(process.argv[1]).href && !PINATA_JWT) {
  console.error('PINATA_JWT not found in .env file');
  process.exit(1);
}

// Retry a few common transient network failures.
const RETRYABLE_CODES = new Set(['ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN']);

async function withRetry(fn, { retries = 3, delayMs = 2000, label = 'request' } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!RETRYABLE_CODES.has(err.code) || attempt === retries) throw err;
      console.warn(`  Warning: ${label} hit a transient network error (${err.code}), retrying (${attempt}/${retries - 1})...`);
      await new Promise((r) => setTimeout(r, delayMs * attempt));
    }
  }
  throw lastErr;
}

export async function uploadToPinata(buffer, filename) {
  return withRetry(
    async () => {
      const form = new FormData();
      form.append('file', buffer, filename);
      const t0 = performance.now();
      const res = await axios.post('https://api.pinata.cloud/pinning/pinFileToIPFS', form, {
        maxBodyLength: Infinity,
        headers: { Authorization: `Bearer ${PINATA_JWT}`, ...form.getHeaders() },
      });
      const t1 = performance.now();
      return { cid: res.data.IpfsHash, uploadTimeMs: t1 - t0 };
    },
    { label: 'Pinata upload' }
  );
}

// Return the bytes too, so integration tests can verify the download.
export async function retrieveFromPinata(cid) {
  return withRetry(
    async () => {
      const t0 = performance.now();
      const res = await axios.get(`https://gateway.pinata.cloud/ipfs/${cid}`, { responseType: 'arraybuffer' });
      const t1 = performance.now();
      return { retrievalTimeMs: t1 - t0, blob: Buffer.from(res.data) };
    },
    { label: 'Pinata retrieval' }
  );
}

export function makeEncryptedBlob(sizeMultiplier) {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  // Synthetic payload: 200 plaintext bytes per nominal record.
  const plaintext = 'x'.repeat(sizeMultiplier * 200);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, encrypted, cipher.getAuthTag()]);
}

async function runExperiment() {
  const results = [];

  console.log('--------------------------------------------------');
  console.log(' Experiment 2: IPFS Storage Evaluation (Pinata)');
  console.log('--------------------------------------------------\n');

  for (const count of RECORD_COUNTS) {
    const blob = makeEncryptedBlob(count);
    const uploadTimes = [];
    const retrievalTimes = [];
    const cids = new Set();

    for (let rep = 0; rep < REPEATS; rep++) {
      try {
        const { cid, uploadTimeMs } = await uploadToPinata(blob, `pharmatrace_batch_${count}_rep${rep}.bin`);
        uploadTimes.push(uploadTimeMs);
        cids.add(cid);

        const { retrievalTimeMs: retrievalMs } = await retrieveFromPinata(cid);
        retrievalTimes.push(retrievalMs);

        console.log(`  [${count} records | rep ${rep + 1}/${REPEATS}] upload=${uploadTimeMs.toFixed(0)}ms retrieval=${retrievalMs.toFixed(0)}ms cid=${cid}`);
      } catch (err) {
        console.error(`  Warning: Failed on rep ${rep + 1} for size ${count}:`, err.message);
      }

      await new Promise((r) => setTimeout(r, 1500)); // short pause between requests
    }

    const row = {
      records: count,
      upload_time_ms_median: +median(uploadTimes).toFixed(1),
      retrieval_time_ms_median: +median(retrievalTimes).toFixed(1),
      unique_cids_generated: cids.size,
    };

    results.push(row);
    console.table([row]);
  }

  // Respect RESULTS_DIR when the benchmark is launched from reproduce-all.sh.
  const RESULTS_DIR = process.env.RESULTS_DIR || 'results';
  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  fs.writeFileSync(`${RESULTS_DIR}/exp2_ipfs_results.json`, JSON.stringify(results, null, 2));
  console.log(`\nResults saved to ${RESULTS_DIR}/exp2_ipfs_results.json`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  runExperiment().catch(console.error);
}

export { PINATA_JWT };
