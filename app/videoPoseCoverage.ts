const normalize = (label: string) => label.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toUpperCase()
  .replace(/\.POSE$/i, "").replace(/\s*\((?:EXTERNO|SOLETRAR)\)$/i, "").replace(/[^A-Z0-9]/g, "");

export const PREVALIDATED_POSE_PREFIX = "@NEOTALK-GLOSAS@ ";

/** Keep work bounded at the pose service without splitting a catalog label or spelled word. */
export function planVideoPoseBatches(glosses: readonly string[]): string[][] {
  const batches: string[][] = [];
  let current: string[] = [], weight = 0, chars = 0;
  for (const gloss of glosses) {
    const cost = /\(SOLETRAR\)\s*$/i.test(gloss) ? normalize(gloss).length : 2;
    if (current.length && (weight + cost > 8 || PREVALIDATED_POSE_PREFIX.length + chars + gloss.length > 500)) {
      batches.push(current);
      current = [];
      weight = chars = 0;
    }
    current.push(gloss);
    weight += cost;
    chars += gloss.length + 1;
  }
  if (current.length) batches.push(current);
  return batches;
}

/** Match in order, including every letter when the pose API used datilologia. */
export function verifyVideoPoseCoverage(expected: string[], found: string[]) {
  const actual = found.map(normalize);
  let index = 0;
  let spelled = 0;
  for (const label of expected) {
    const word = normalize(label);
    if (word && !/\(SOLETRAR\)\s*$/i.test(label) && actual[index] === word) {
      index++;
      continue;
    }
    if (/^[A-Z]{2,32}$/.test(word) && [...word].every((letter, offset) => actual[index + offset] === letter)) {
      index += word.length;
      spelled++;
      continue;
    }
    return { complete: false, spelled };
  }
  return { complete: expected.length > 0 && index === actual.length, spelled };
}
