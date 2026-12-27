// Canonicalize only for Mandarin verification. Keep the original script in
// the bubble and let Vox pronounce the unexpanded text.
import { simplifyMandarin } from './vox.js';

const digits = '零一二三四五六七八九';
const digitString = (/** @type {string} */ value) =>
  Array.from(value, (d) => digits[Number(d)]).join('');

/** Use Mandarin's four-digit groups. Only the leading tens can omit 一.
 * @param {string} value @param {boolean} [leading] @returns {string} */
function integer(value, leading = true) {
  if (value.startsWith('0') || value.length > 12) return digitString(value);
  if (value.length > 4) {
    const size = value.length > 8 ? 8 : 4;
    const top = integer(value.slice(0, -size), leading) + (size === 8 ? '亿' : '万');
    const rest = value.slice(-size).replace(/^0+/, '');
    if (!rest) return top;
    return top + (rest.length < size ? '零' : '') + integer(rest, false);
  }
  let spoken = '',
    gap = false;
  for (const [i, d] of Array.from(value).entries()) {
    if (d === '0') {
      gap = true;
      continue;
    }
    if (gap) spoken += '零';
    gap = false;
    const power = value.length - i - 1;
    if (!(leading && !i && d === '1' && power === 1)) spoken += digits[Number(d)];
    if (power) spoken += ' 十百千'[power];
  }
  return spoken;
}

/** @param {string} value */
function number(value) {
  const [whole, part] = value.split('.');
  return integer(whole) + (part ? '点' + digitString(part) : '');
}

/** @param {string} text */
function normalize(text) {
  return (
    simplifyMandarin(text)
      .toLowerCase()
      // Qwen can spell the same spoken word differently.
      .replaceAll('字型', '字形')
      .replaceAll('两', '二')
      .replaceAll('〇', '零')
      // Only allow omission of an idiomatic 一 after a conversational verb.
      // Counts such as 敲一下 and the key in 按 1 下載 remain significant.
      .replace(/(查|看|试|想|确认|等|核对|测|了解|比较|验证|问)一下(?!载)/g, '$1下')
      .replaceAll('零下', '负')
      .replace(/百分之百(?![一二三四五六七八九十])/g, '百分之一百')
      .replace(/(?<=\d),(?=\d{3}\b)/g, '')
      .replace(/(?<!\w)[−-](?=\.?\d)/g, '负')
      .replace(/(?<![\d.])\.(?=\d)/g, '0.')
      .replace(/(\d+(?:\.\d+)?)\s*%/g, '百分之$1')
      .replace(/°\s*c\b/g, '摄氏度')
      .replace(/°\s*f\b/g, '华氏度')
      // Group long counts and their digit-by-digit readings identically.
      // Leading zeros remain significant for identifiers.
      // Years may be read digit by digit or as a duration ("1000 年" / 一千年).
      .replace(
        /(?<![点零一二三四五六七八九])[零一二三四五六七八九]{4}(?=\s*年)|(?<![点零一二三四五六七八九])[零一二三四五六七八九]{5,}/g,
        (s) => Array.from(s, (d) => digits.indexOf(d)).join('')
      )
      .replace(/\d+(?:\.\d+)?/g, number)
      .replace(/([零一二三四五六七八九十百千万亿])\s*个(?=\s*小时)/g, '$1')
      .replace(
        /(摄氏|华氏)\s*(负?[零一二三四五六七八九十百千万亿]+(?:点[零一二三四五六七八九]+)?)\s*度/g,
        '$2$1度'
      )
      .replace(/tail[\s-]*scale/g, 'tailscale')
  );
}

const clean = (/** @type {string} */ s) => s.replace(/[^\p{Script=Han}a-z0-9]/gu, '');
const amount =
  /(?:负)?(?:百分之)?[零一二三四五六七八九十百千万亿]+(?:点[零一二三四五六七八九]+)?(?:摄氏度|华氏度|毫秒|秒|分钟|小时|[kmgt]b)?/g;
/** @param {string} text */
const figures = (text) => (text.replace(/\s/g, '').match(amount) ?? []).join('|');

const negations = (/** @type {string} */ text) => text.match(/[没不未]/g)?.length ?? 0;

/** @param {string} input @param {string} heard @param {number} minCoverage */
export function checkMandarin(input, heard, minCoverage) {
  // Check for digits after compatibility folding, before converting them to Han.
  input = input.normalize('NFKC');
  heard = heard.normalize('NFKC');
  const expected = normalize(input),
    actual = normalize(heard);
  const want = clean(expected);
  const got = clean(actual);
  if (!got || got.length < want.length * minCoverage) return false;
  // Count an unambiguous Han quantity even without Arabic digits, but
  // do not treat a conversational filler like 一下 as a reported count.
  const quantity =
    /[零一二三四五六七八九十百千万亿]{2,}|[零一二三四五六七八九十百千万亿]\s*(?:个|项|条|次|笔|名|份|件|张|百分|秒|分钟|小时|摄氏度|华氏度)/;
  if (
    (/\d/.test(input + heard) || quantity.test(expected) || quantity.test(actual)) &&
    figures(expected) !== figures(actual)
  )
    return false;
  const sentences = expected
    .split(/[。！？!?]|\.(?=\s|$)/u)
    .map(clean)
    .filter(Boolean);
  let offset = 0;
  for (const sentence of sentences) {
    const end = sentence.match(/(?:\p{Script=Han}{1,2}|[a-z]+)$/u)?.[0];
    if (!end) continue;
    // Accept common ASR substitutions only on the last character of an ending.
    const particle = /** @type {Record<string,string>} */ ({
      了: '啦',
      啦: '了',
      喔: '哦',
      哦: '喔',
    })[end.slice(-1)];
    const alt = particle ? end.slice(0, -1) + particle : '';
    // ASR can merge punctuation. Count repeated endings as well as checking their order:
    // a later "等测试通过之后" cannot stand in for a dropped "这次没有通过。".
    const count = (/** @type {string} */ text) =>
      text.split(end).length - 1 + (alt ? text.split(alt).length - 1 : 0);
    if (sentences.length > 1 && count(want) > count(got)) return false;

    // Match the last occurrence within this sentence ("原本通过，现在没通过").
    // Punctuation may be missing in the transcript, so do not split it on stops.
    let cursor = offset;
    for (let left = count(sentence); left > 0; left--) {
      let pos = got.indexOf(end, cursor);
      if (alt) {
        const other = got.indexOf(alt, cursor);
        if (other !== -1 && (pos === -1 || other < pos)) pos = other;
      }
      if (pos < 0) return false;
      cursor = pos + end.length;
    }
    // Each span must stand on its own. Length alone misses a dropped negative,
    // e.g. 不会删除 becoming 会删除.
    if (cursor - offset < sentence.length * minCoverage) return false;
    if (negations(sentence) !== negations(got.slice(offset, cursor))) return false;
    offset = cursor;
  }
  return true;
}
