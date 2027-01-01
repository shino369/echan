// The browser and the bridge must agree before a draft is locked for dispatch.
// eslint-disable-next-line no-control-regex
const NON_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;

/** @param {unknown} value @returns {value is string} */
export function validReplyText(value) {
  return (
    typeof value === 'string' &&
    value.length <= 2000 &&
    Boolean(value.trim()) &&
    value.isWellFormed() &&
    !NON_TEXT.test(value)
  );
}
