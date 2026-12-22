// Serialized into the isolated world. Offsets count UTF-16 units for compatibility.
// Count JSON escapes as well as UTF-8 bytes, without allocating an encoded copy.
export function textWindow(offset, maxChars, maxBytes) {
  let total = 0;
  let used = 0;
  let bytes = 0;
  let full = false;
  const parts = [];
  function append(value) {
    const start = Math.max(0, offset - total);
    total += value.length;
    if (full || start >= value.length) return;
    if (
      start &&
      value.charCodeAt(start - 1) >= 0xd800 &&
      value.charCodeAt(start - 1) <= 0xdbff &&
      value.charCodeAt(start) >= 0xdc00 &&
      value.charCodeAt(start) <= 0xdfff
    )
      throw Error("Offset splits a Unicode character. Use the returned continuation offset.");
    let i = start;
    while (i < value.length) {
      const c = value.codePointAt(i);
      const width = c > 0xffff ? 2 : 1;
      let size = c < 128 ? 1 : c < 2048 ? 2 : width === 2 ? 4 : 3;
      if (c === 34 || c === 92) size = 2;
      if (c < 32) size = [8, 9, 10, 12, 13].includes(c) ? 2 : 6;
      // A one-unit request still consumes one complete scalar.
      if ((used && used + width > maxChars) || bytes + size > maxBytes) {
        full = true;
        break;
      }
      bytes += size;
      used += width;
      i += width;
    }
    if (i > start) parts.push(value.slice(start, i));
  }
  return {
    append,
    finish() {
      const end = offset + used;
      const text =
        offset && offset >= total
          ? `(Offset ${offset} is past the end: this outline has ${total} characters. Read without offset.)`
          : parts.join("").replace(/[\ud800-\udfff]/gu, "\ufffd");
      return { text, total, nextOffset: end < total ? end : null };
    },
  };
}
