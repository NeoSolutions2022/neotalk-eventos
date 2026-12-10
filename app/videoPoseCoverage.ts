const normalize = (label: string) => label.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toUpperCase()
  .replace(/\.POSE$/i, "").replace(/\s*\((?:EXTERNO|SOLETRAR)\)$/i, "").replace(/[^A-Z0-9]/g, "");

/** Match in order, including every letter when the pose API used datilologia. */
export function verifyVideoPoseCoverage(expected: string[], found: string[]) {
  const actual = found.map(normalize);
  let index = 0;
  let spelled = 0;
  for (const label of expected) {
    const word = normalize(label);
    if (word && actual[index] === word) {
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
