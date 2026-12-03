const TEXT_TYPES = new Set(['str', 's', 'inlineStr']);

export function present(cell) {
  return cell && (cell.formula || (cell.value !== null && cell.value.trim() !== ''));
}

export function text(cell) {
  return present(cell) && !cell.formula && TEXT_TYPES.has(cell.type) ? cell.value : null;
}

// Excel numbers are XML lexemes. Accept only integers that can be recovered
// exactly without relying on Number or on a formatted cell display value.
export function integerLexeme(value, maxDigits = 15) {
  const match = /^\+?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(value);
  if (!match) return null;
  const fraction = match[2] ?? match[3] ?? '';
  const digits = ((match[1] ?? '') + fraction).replace(/^0+/, '');
  const exponent = Number(match[4] ?? 0);
  if (!digits) return '0';
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1024) return null;
  const shift = exponent - fraction.length;
  if (shift >= 0) return digits.length + shift <= maxDigits ? digits + '0'.repeat(shift) : null;
  const end = digits.length + shift;
  if (end < 1 || end > maxDigits || /[^0]/.test(digits.slice(end))) return null;
  return digits.slice(0, end);
}

export function identifier(cell) {
  if (!present(cell) || cell.formula) return null;
  if (cell.type === 'n') return integerLexeme(cell.value.trim());
  const value = text(cell)?.trim();
  return value && /^\d+$/.test(value) ? value : null;
}
