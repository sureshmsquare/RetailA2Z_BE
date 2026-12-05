/**
 * Pure fuzzy string matching and ranking helpers used alongside MongoDB Atlas $search.
 */

export function normalizeText(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenizeText(value) {
  return normalizeText(value)
    .split(/[^a-z0-9]+/i)
    .filter(Boolean);
}

/**
 * Computes optimal string alignment (restricted Damerau-Levenshtein) distance.
 * Adjacent character swaps count as 1 edit.
 */
export function damerauLevenshtein(a, b) {
  const s1 = String(a || '');
  const s2 = String(b || '');
  const m = s1.length;
  const n = s2.length;

  if (m === 0) return n;
  if (n === 0) return m;

  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;

  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
      if (
        i > 1 &&
        j > 1 &&
        s1[i - 1] === s2[j - 2] &&
        s1[i - 2] === s2[j - 1]
      ) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
    }
  }

  return dp[m][n];
}

function scoreTokenAgainstItem(queryToken, itemWords, compactItemText) {
  let best = 0;

  for (const word of itemWords) {
    if (word === queryToken) {
      return 25;
    }
    if (queryToken.length >= 2 && word.startsWith(queryToken)) {
      best = Math.max(best, 16);
      continue;
    }
    if (queryToken.length >= 3 && word.includes(queryToken)) {
      best = Math.max(best, 12);
      continue;
    }
    if (queryToken.length >= 4 && word.length >= 3) {
      const dist = damerauLevenshtein(queryToken, word);
      if (dist === 1) {
        best = Math.max(best, 10);
      } else if (
        dist === 2 &&
        queryToken.length >= 6 &&
        word.length >= 5 &&
        queryToken[0] === word[0]
      ) {
        best = Math.max(best, 6);
      }
    }
  }

  if (best === 0 && queryToken.length >= 3 && compactItemText.includes(queryToken)) {
    best = 10;
  }

  return best;
}

/**
 * Scores a single Item document against a query string.
 * Returns { score, exactNameMatch, exactCodeMatch, matchedTokens, totalTokens }.
 */
export function scoreItemMatch(item, query) {
  const cleanQuery = normalizeText(query);
  if (!cleanQuery || !item) {
    return {
      score: 0,
      exactNameMatch: false,
      exactCodeMatch: false,
      matchedTokens: 0,
      totalTokens: 0,
    };
  }

  const itemCodeLower = normalizeText(item.productCode);
  const itemNameLower = normalizeText(item.name);
  const specParts = [item.classSeries, item.size, item.length, item.variant]
    .filter(Boolean)
    .join(' ');
  const fullNameWithSpec = normalizeText(`${item.name || ''} ${specParts}`);

  const exactCodeMatch = Boolean(itemCodeLower && itemCodeLower === cleanQuery);
  const exactNameMatch = Boolean(
    itemNameLower === cleanQuery || (fullNameWithSpec && fullNameWithSpec === cleanQuery)
  );

  const searchableText = [
    item.productCode,
    item.name,
    item.classSeries,
    item.size,
    item.length,
    item.variant,
  ]
    .filter(Boolean)
    .join(' ');
  const itemWords = tokenizeText(searchableText);
  const compactItemText = normalizeText(searchableText).replace(/\s+/g, '');
  const compactQuery = cleanQuery.replace(/\s+/g, '');
  const queryTokens = tokenizeText(cleanQuery);

  let matchedTokens = 0;
  let score = 0;

  for (const qt of queryTokens) {
    const tokenScore = scoreTokenAgainstItem(qt, itemWords, compactItemText);
    if (tokenScore > 0) {
      matchedTokens += 1;
      score += tokenScore;
    }
  }

  if (exactCodeMatch) score += 200;
  if (exactNameMatch) score += 120;
  if (compactQuery.length >= 3 && compactItemText.includes(compactQuery)) {
    score += 15;
  }
  if (typeof item.searchScore === 'number') {
    score += Math.min(20, item.searchScore);
  }

  return {
    score,
    exactNameMatch,
    exactCodeMatch,
    matchedTokens,
    totalTokens: queryTokens.length,
  };
}

/**
 * Ranks and filters candidate items into { state: 'perfect' | 'multiple' | 'none', items }.
 */
export function classifySearchCandidates(candidates, query, limit = 10) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { state: 'none', items: [] };
  }

  const scored = candidates
    .map((item) => ({ item, meta: scoreItemMatch(item, query) }))
    .filter(({ meta }) => meta.score > 0 || meta.exactCodeMatch || meta.exactNameMatch);

  if (scored.length === 0) {
    return { state: 'none', items: [] };
  }

  // 1. Exact productCode match (unique code)
  const exactCodeMatches = scored.filter(({ meta }) => meta.exactCodeMatch).map(({ item }) => item);
  if (exactCodeMatches.length === 1) {
    return { state: 'perfect', items: exactCodeMatches };
  }
  if (exactCodeMatches.length > 1) {
    return { state: 'multiple', items: exactCodeMatches.slice(0, limit) };
  }

  // 2. Exact full name match (if unique, treat as perfect; if multiple size/variants share exact name, return all variants)
  const exactNameMatches = scored.filter(({ meta }) => meta.exactNameMatch).map(({ item }) => item);
  if (exactNameMatches.length === 1) {
    return { state: 'perfect', items: exactNameMatches };
  }
  if (exactNameMatches.length > 1) {
    return { state: 'multiple', items: exactNameMatches.slice(0, limit) };
  }

  // 3. For multi-token queries, prefer candidates matching ALL query tokens
  const totalTokens = scored[0].meta.totalTokens;
  let relevant = scored;
  if (totalTokens >= 2) {
    const allMatched = scored.filter(({ meta }) => meta.matchedTokens === totalTokens);
    if (allMatched.length > 0) {
      relevant = allMatched;
    } else if (totalTokens >= 3) {
      const threshold = Math.ceil(totalTokens * 0.7);
      const mostlyMatched = scored.filter(({ meta }) => meta.matchedTokens >= threshold);
      relevant = mostlyMatched;
    } else {
      relevant = [];
    }
  }

  if (relevant.length === 0) {
    return { state: 'none', items: [] };
  }

  relevant.sort((a, b) => {
    if (b.meta.score !== a.meta.score) return b.meta.score - a.meta.score;
    return String(a.item.name || '').localeCompare(String(b.item.name || ''));
  });

  const resolvedItems = relevant.slice(0, limit).map(({ item }) => item);
  return {
    state: resolvedItems.length === 1 ? 'perfect' : 'multiple',
    items: resolvedItems,
  };
}

export default {
  normalizeText,
  tokenizeText,
  damerauLevenshtein,
  scoreItemMatch,
  classifySearchCandidates,
};

