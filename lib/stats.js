// Statistics helpers shared by the benchmark scripts.

export function median(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function mean(arr) {
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

export function stddev(arr) {
  const m = mean(arr);
  // Sample standard deviation (n - 1).
  if (arr.length < 2) return 0;
  const variance = arr.reduce((a, b) => a + (b - m) ** 2, 0) / (arr.length - 1);
  return Math.sqrt(variance);
}

export function mb(bytes) {
  return +(bytes / 1024 / 1024).toFixed(1);
}

// Error-function approximation used for the normal CDF.
function erf(x) {
  const sign = x < 0 ? -1 : 1;
  x = Math.abs(x);
  const a1 = 0.254829592, a2 = -0.284496736, a3 = 1.421413741, a4 = -1.453152027, a5 = 1.061405429, p = 0.3275911;
  const t = 1 / (1 + p * x);
  const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-x * x);
  return sign * y;
}

function normalCdf(z) {
  return 0.5 * (1 + erf(z / Math.sqrt(2)));
}

// Two-sided Mann-Whitney U test with tie correction.
export function mannWhitneyU(sampleA, sampleB) {
  const n1 = sampleA.length;
  const n2 = sampleB.length;
  const combined = [
    ...sampleA.map((v) => ({ v, group: 'A' })),
    ...sampleB.map((v) => ({ v, group: 'B' })),
  ].sort((a, b) => a.v - b.v);

  // Average ranks for ties.
  const ranks = new Array(combined.length);
  const tieGroupSizes = [];
  let i = 0;
  while (i < combined.length) {
    let j = i;
    while (j + 1 < combined.length && combined[j + 1].v === combined[i].v) j++;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[k] = avgRank;
    tieGroupSizes.push(j - i + 1);
    i = j + 1;
  }

  let rankSumA = 0;
  combined.forEach((item, idx) => {
    if (item.group === 'A') rankSumA += ranks[idx];
  });

  const U1 = rankSumA - (n1 * (n1 + 1)) / 2;
  const U2 = n1 * n2 - U1;
  const U = Math.min(U1, U2);

  const N = n1 + n2;
  const tieCorrection = tieGroupSizes.reduce((acc, t) => acc + (t ** 3 - t), 0);
  const meanU = (n1 * n2) / 2;
  const sigmaU = Math.sqrt((n1 * n2 / 12) * (N + 1 - tieCorrection / (N * (N - 1))));

  // Continuity correction.
  const diff = U1 - meanU;
  const cc = diff > 0 ? 0.5 : diff < 0 ? -0.5 : 0;
  const z = sigmaU === 0 ? 0 : (diff - cc) / sigmaU;
  const pValue = 2 * (1 - normalCdf(Math.abs(z)));

  // Keep full precision; callers round only for display.
  return { U: U1, z: +z.toFixed(3), pValue, significant: pValue < 0.05 };
}

// Holm-Bonferroni step-down correction.
export function holmCorrection(tests, alpha = 0.05) {
  // Smallest p-value first.
  const sorted = [...tests].map((t, i) => ({ ...t, _originalIndex: i })).sort((a, b) => a.pValue - b.pValue);
  
  const m = sorted.length;
  let rejectNull = true;

  for (let k = 0; k < m; k++) {
    const test = sorted[k];
    const adjustedAlpha = alpha / (m - k);
    test.holmAlpha = +adjustedAlpha.toFixed(4);
    
    if (rejectNull && test.pValue < adjustedAlpha) {
      test.holmSignificant = true;
    } else {
      rejectNull = false;
      test.holmSignificant = false;
    }
  }

  // Return results in the input order.
  sorted.sort((a, b) => a._originalIndex - b._originalIndex);
  
  for (let i = 0; i < tests.length; i++) {
    tests[i].holmAlpha = sorted[i].holmAlpha;
    tests[i].holmSignificant = sorted[i].holmSignificant;
  }
}
