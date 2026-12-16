// A fast synchronous content hash: two 32-bit lanes (a 31-multiplier string hash and FNV-1a, both
// with shifts only, which run much faster than Math.imul in the hook runtime), a final mix, and the
// length. Used for cache keys and block identity, not for security.

export function hashText(s: string): string {
  let h1 = 0x2545f491 | 0
  let h2 = 0x811c9dc5 | 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    h1 = ((h1 << 5) - h1 + c) | 0
    h2 ^= c
    h2 = (h2 + (h2 << 1) + (h2 << 4) + (h2 << 7) + (h2 << 8) + (h2 << 24)) | 0
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 0x85ebca6b) ^ h2
  h1 = Math.imul(h1 ^ (h1 >>> 13), 0xc2b2ae35)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 0x27d4eb2f) ^ h1
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0') + s.length.toString(36)
}
