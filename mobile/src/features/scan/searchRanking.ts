/**
 * Vietnamese text normalization and ranking helpers aligned with SRS §10:
 * - Preserves original product names for UI display.
 * - Normalizes Unicode NFD, strips diacritics, folds đ/Đ -> d, lowercases, and collapses whitespace.
 * - Ranks exact > prefix/phrase > token exact/prefix/fuzzy > trigram similarity.
 */
export function normalizeVietnameseText(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Optimal string alignment (restricted Damerau-Levenshtein) distance so adjacent
 * character transpositions such as "cacoa" <-> "cacao" cost 1 edit instead of 2.
 */
export function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;

  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
    }
  }
  return dp[m][n];
}

function buildTrigrams(text: string): Set<string> {
  const padded = `  ${text} `;
  const set = new Set<string>();
  for (let i = 0; i <= padded.length - 3; i += 1) {
    set.add(padded.slice(i, i + 3));
  }
  return set;
}

export function trigramSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  const triA = buildTrigrams(a);
  const triB = buildTrigrams(b);
  let intersection = 0;
  for (const tri of triA) {
    if (triB.has(tri)) {
      intersection += 1;
    }
  }
  const union = triA.size + triB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export interface SearchableFields {
  name: string;
  brand: string;
  variant: string;
  pack: string;
}

export function scoreProductQuery(query: string, fields: SearchableFields): number {
  const normQuery = normalizeVietnameseText(query);
  if (!normQuery) {
    return 0;
  }

  const normName = normalizeVietnameseText(fields.name);
  const normCombined = normalizeVietnameseText(
    `${fields.name} ${fields.brand} ${fields.variant} ${fields.pack}`,
  );

  let score = 0;
  if (normName === normQuery) {
    score += 200;
  } else if (normName.startsWith(normQuery)) {
    score += 120;
  } else if (normCombined.includes(normQuery)) {
    score += 90;
  }

  const queryTokens = normQuery.split(' ').filter(Boolean);
  const targetTokens = normCombined.split(' ').filter(Boolean);

  let matchedTokens = 0;
  for (const qTok of queryTokens) {
    let bestTokenScore = 0;
    for (const tTok of targetTokens) {
      if (tTok === qTok) {
        bestTokenScore = Math.max(bestTokenScore, 30);
        break;
      }
      if (tTok.startsWith(qTok) && qTok.length >= 2) {
        bestTokenScore = Math.max(bestTokenScore, 20);
      } else if (qTok.length >= 3 && tTok.length >= 3) {
        const dist = damerauLevenshtein(qTok, tTok);
        if (dist <= 1 && Math.max(qTok.length, tTok.length) >= 4) {
          bestTokenScore = Math.max(bestTokenScore, 22);
        } else if (dist <= 2 && Math.max(qTok.length, tTok.length) >= 6) {
          bestTokenScore = Math.max(bestTokenScore, 12);
        }
      }
    }
    if (bestTokenScore > 0) {
      matchedTokens += 1;
      score += bestTokenScore;
    }
  }

  // Only allow trigram fallback if at least one token matched or trigram similarity is meaningful
  const triSim = Math.max(
    trigramSimilarity(normQuery, normName),
    trigramSimilarity(normQuery, normCombined),
  );
  if (matchedTokens > 0 || triSim >= 0.18) {
    score += Math.round(triSim * 40);
  }

  return score;
}
