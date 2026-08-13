// Regression check: ARCOS-derived expiry values stay in Unix milliseconds.
import assert from 'node:assert/strict';
import { parseArcosDate, deriveExpiryDate } from '../data/arcosLoader.js';

const jan1 = Date.UTC(2016, 0, 1);
assert.equal(parseArcosDate('20160101'), jan1);
assert.equal(parseArcosDate('01/01/2016'), jan1);
assert.equal(deriveExpiryDate('20160101'), jan1 + 730 * 86400 * 1000);
console.log('expiry unit regression: PASS');
