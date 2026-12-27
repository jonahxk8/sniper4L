export function parseColor(input) {
  const hex = input.trim().replace(/^#/, '').replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return null;
  return parseInt(hex, 16);
}

export function toHex(int) {
  return `#${int.toString(16).padStart(6, '0')}`;
}
