
// parseArgs otherwise silently takes the last occurrence of a string option.
export function requireUniqueReceiptOptions(tokens, fields) {
  const seen = new Set();
  for (const { name } of tokens) {
    if (!fields.includes(name)) continue;
    if (seen.has(name)) throw new Error('--' + name + ' 不可重複指定');
    seen.add(name);
  }
}
