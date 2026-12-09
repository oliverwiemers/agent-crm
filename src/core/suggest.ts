/** Levenshtein distance between two strings. */
export function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row.push(Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    prev = row;
  }
  return prev[b.length]!;
}

/** The candidate closest to `word`, or null when none is close enough to be a plausible typo. A candidate that begins with `word` also counts. */
export function nearest(word: string, candidates: string[]): string | null {
  if (word.length > 100) return null;
  const limit = Math.max(2, Math.floor(word.length / 3));
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    const prefix = word.length >= 3 && candidate.startsWith(word);
    const distance = prefix ? 0 : editDistance(word, candidate);
    if (distance <= limit && (distance < bestDistance || (distance === bestDistance && best !== null && candidate.length < best.length))) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}
