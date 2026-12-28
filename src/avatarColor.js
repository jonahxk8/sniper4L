import { inflateSync } from 'node:zlib';

// Dominant color of a member's avatar, ported from jonahxk8/guard
// (scripts/src/wild/avatar-color.ts): fetch a small static PNG and decode
// it by hand with zlib — no image library. Returns '#rrggbb' or null;
// callers fall back to DEFAULT_AVATAR_COLOR instead of failing.
export const DEFAULT_AVATAR_COLOR = '#5865f2';
const BUCKET_SHIFT = 5;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function decodePngDominantColor(buffer) {
  if (!buffer || buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  let offset = 8; let width = 0; let height = 0; let bitDepth = 0;
  let colorType = -1; let interlace = 0;
  const idat = []; let plte = null; let trns = null;
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    if (offset + 12 + length > buffer.length) return null;
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') plte = Buffer.from(data);
    else if (type === 'tRNS') trns = Buffer.from(data);
    else if (type === 'IDAT') idat.push(Buffer.from(data));
    else if (type === 'IEND') break;
    offset += 12 + length;
  }
  if (!width || !height || interlace !== 0) return null;
  if (bitDepth !== 8 && bitDepth !== 16) return null;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType] ?? 0;
  if (!channels || (colorType === 3 && !plte)) return null;
  let raw;
  try { raw = inflateSync(Buffer.concat(idat)); } catch { return null; }
  const bytesPerPixel = Math.max(1, channels * (bitDepth / 8));
  const stride = Math.ceil((width * channels * bitDepth) / 8);
  if (raw.length < height * (stride + 1)) return null;
  const pixels = Buffer.alloc(height * stride);
  let prev = Buffer.alloc(stride); let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    const row = raw.subarray(pos, pos + stride); pos += stride;
    const out = pixels.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bytesPerPixel ? out[x - bytesPerPixel] : 0;
      const b = prev[x];
      const c = x >= bytesPerPixel ? prev[x - bytesPerPixel] : 0;
      const v = row[x];
      if (filter === 0) out[x] = v;
      else if (filter === 1) out[x] = (v + a) & 0xff;
      else if (filter === 2) out[x] = (v + b) & 0xff;
      else if (filter === 3) out[x] = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) out[x] = (v + paeth(a, b, c)) & 0xff;
      else return null;
    }
    prev = Buffer.from(out);
  }
  const buckets = new Map();
  const sample = (i) => (bitDepth === 16 ? pixels[i * 2] : pixels[i]);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const base = (y * width + x) * channels;
      let r = 0; let g = 0; let b = 0; let alpha = 255;
      if (colorType === 0) { r = g = b = sample(base); }
      else if (colorType === 2) { r = sample(base); g = sample(base + 1); b = sample(base + 2); }
      else if (colorType === 3) {
        const idx = sample(base); const entry = idx * 3;
        if (entry + 2 >= plte.length) continue;
        r = plte[entry]; g = plte[entry + 1]; b = plte[entry + 2];
        if (trns && idx < trns.length) alpha = trns[idx];
      } else if (colorType === 4) { r = g = b = sample(base); alpha = sample(base + 1); }
      else { r = sample(base); g = sample(base + 1); b = sample(base + 2); alpha = sample(base + 3); }
      if (alpha < 128) continue;
      const key = `${r >> BUCKET_SHIFT},${g >> BUCKET_SHIFT},${b >> BUCKET_SHIFT}`;
      const bucket = buckets.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
      bucket.count += 1; bucket.r += r; bucket.g += g; bucket.b += b;
      buckets.set(key, bucket);
    }
  }
  let best = null;
  for (const bucket of buckets.values()) if (!best || bucket.count > best.count) best = bucket;
  if (!best?.count) return null;
  const hex = (v) => Math.round(v / best.count).toString(16).padStart(2, '0');
  return `#${hex(best.r)}${hex(best.g)}${hex(best.b)}`;
}

export async function getMemberAvatarDominantColor(member, fetchImpl = globalThis.fetch) {
  let url;
  try {
    url = member.displayAvatarURL({ extension: 'png', size: 128, forceStatic: true });
  } catch { return null; }
  try {
    const response = await fetchImpl(url);
    if (!response.ok) return null;
    return decodePngDominantColor(Buffer.from(await response.arrayBuffer()));
  } catch { return null; }
}
