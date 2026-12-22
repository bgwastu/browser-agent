// Last check on the actual envelope, including metadata accumulated by a batch.
export function encodeReply(id, result, offset, limit) {
  // JS strings can contain lone surrogates after truncation. Rust JSON strings cannot.
  const encode = () =>
    JSON.stringify({ id, result }, (_, value) =>
      typeof value === "string" ? value.replace(/[\ud800-\udfff]/gu, "\ufffd") : value,
    );
  const encoder = new TextEncoder();
  const size = (s) => encoder.encode(s).length;
  let data = encode();
  if (size(data) <= limit) return data;
  if (typeof result.text === "string" && Number.isInteger(result.total)) {
    // An unusually large opened_tabs list can consume the reserved metadata space.
    while (result.text.length > 2) {
      let end = Math.floor(result.text.length / 2);
      if (result.text.codePointAt(end - 1) > 0xffff) end++;
      result.text = result.text.slice(0, end);
      result.nextOffset = offset + end;
      data = encode();
      if (size(data) <= limit) return data;
    }
  }
  // Preserve the outcome of a mutation even if optional diagnostics are huge.
  if (result.changes || result.dialogs) {
    delete result.changes;
    delete result.dialogs;
    result.diagnostics_truncated = true;
    data = encode();
    if (size(data) <= limit) return data;
  }
  throw Error("Result too large. Check the tab before retrying with a narrower request.");
}
