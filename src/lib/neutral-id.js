// Neutral addresses for sensitive listings (domestic violence): the page
// address shows up in browser history, shared links and QR codes, so it must
// not spell out the program's name. "catholic-charities-domestic-violence-program"
// used to get a short hash. Keep that algorithm only for existing links.

export function legacyNeutralId(id) {
  let h = 0x811c9dc5; // FNV-1a, 32-bit
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `h-${h.toString(36)}`;
}

export { legacyNeutralId as neutralId };

export function generatePublicId() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return 'h-' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
