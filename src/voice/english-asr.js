// Comparison only. Keep the exact text and punctuation for synthesis and display.
const small =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(
    ' '
  );
const tens = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const scales = /** @type {const} */ ([
  [1_000_000_000, 'billion'],
  [1_000_000, 'million'],
  [1000, 'thousand'],
  [100, 'hundred'],
]);

/** @param {number} n @returns {string} */
function cardinal(n) {
  if (n < 20) return small[n];
  for (const [base, word] of scales) {
    if (n >= base) {
      const rest = n % base;
      return cardinal(Math.floor(n / base)) + ' ' + word + (rest ? ' ' + cardinal(rest) : '');
    }
  }
  return tens[Math.floor(n / 10) - 2] + (n % 10 ? ' ' + small[n % 10] : '');
}

const digits = (/** @type {string} */ s) => [...s].map((d) => small[Number(d)]).join(' ');

/** @param {string} literal */
function numberWords(literal) {
  const [whole, fraction] = literal.replaceAll(',', '').split('.');
  const integer = whole.length > 12 || /^0\d/.test(whole) ? digits(whole) : cardinal(Number(whole));
  return integer + (fraction ? ' point ' + digits(fraction) : '');
}

const units = new Map(
  Object.entries({
    'km/h': 'kilometer per hour',
    'm/s': 'meter per second',
    mph: 'mile per hour',
    km: 'kilometer',
    kg: 'kilogram',
    cm: 'centimeter',
    mm: 'millimeter',
    ms: 'millisecond',
    s: 'second',
    sec: 'second',
    secs: 'second',
    h: 'hour',
    hr: 'hour',
    min: 'minute',
    mins: 'minute',
    hrs: 'hour',
    kb: 'kilobyte',
    mb: 'megabyte',
    gb: 'gigabyte',
    tb: 'terabyte',
    hz: 'hertz',
    khz: 'kilohertz',
    mhz: 'megahertz',
    ghz: 'gigahertz',
  })
);
const measures = new Set([...units.values(), 'percent', 'degree', 'meter', 'mile', 'second']);
const numbers = new Set([...small, ...tens, ...scales.map(([, word]) => word)]);

/** @param {string} text @returns {string[]} */
export function englishWords(text) {
  const words =
    text
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/\bit['’]s\b/g, 'it is')
      .replace(/['’]/g, '')
      .replace(/\bshino[whb]?\b/g, 'shino')
      .replace(/\btail[\s-]+scale\b/g, 'tailscale')
      .replace(/%|\bper cent\b/g, ' percent ')
      .replace(/(?:°|degrees?\b)\s*([cf])\b/g, (_, unit) =>
        unit === 'c' ? ' degree celsius ' : ' degree fahrenheit '
      )
      .replace(/°|\bdegrees\b/g, ' degree ')
      .replace(/\b(kilo|centi|milli)?metre(s?)\b/g, '$1meter$2')
      .replace(/(?<![\w.])\.(?=\d)/g, '0.')
      .replace(/(?<!\w)[−-](?=\d)|\bnegative\b/g, ' minus ')
      .replace(/\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g, (n) => ' ' + numberWords(n) + ' ')
      .match(/km\/h|m\/s|[a-z]+/g) ?? [];
  // Convert abbreviations after expansion so "3 GB" and "three GB" agree.
  return words.flatMap((word, i) => {
    if (numbers.has(words[i - 1]) && units.has(word)) return (units.get(word) ?? word).split(' ');
    const singular = word.slice(0, -1);
    return word.endsWith('s') && measures.has(singular) ? singular : word;
  });
}

/** Require the same amounts even when the sentence ends in an ordinary
 * word. Only treat signs, decimal points and units as numeric in context.
 * @param {string[]} words */
export function figures(words) {
  const amounts = [];
  let boundary = true;
  for (const [i, word] of words.entries()) {
    const previous = words[i - 1];
    if (word === 'and' && scales.some(([, name]) => previous === name) && numbers.has(words[i + 1]))
      continue;
    const numeric =
      numbers.has(word) ||
      ((word === 'minus' || word === 'point') && numbers.has(words[i + 1])) ||
      (measures.has(word) && numbers.has(previous)) ||
      ((word === 'celsius' || word === 'fahrenheit') && previous === 'degree') ||
      (previous === 'per' && measures.has(words[i - 2]) && measures.has(word));
    if (numeric) {
      if (boundary) amounts.push('|');
      amounts.push(word);
    }
    boundary = !numeric;
  }
  return amounts.join(' ');
}
