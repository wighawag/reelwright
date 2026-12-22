import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

/**
 * Deterministic JSON: object keys sorted, `undefined` members dropped, no whitespace.
 * Two values that mean the same thing always serialise to the same string, which is
 * what makes asset keys insensitive to YAML key order or comments.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalise(value, []));
}

function normalise(value: unknown, path: string[]): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      if (!Number.isFinite(value)) throw new Error(`canonicalJson: non-finite number at ${path.join('.') || '<root>'}`);
      return Object.is(value, -0) ? 0 : value;
    case 'object': {
      if (value instanceof Uint8Array) throw new Error(`canonicalJson: raw bytes at ${path.join('.')}; hash them first`);
      if (Array.isArray(value)) return value.map((v, i) => normalise(v === undefined ? null : v, [...path, String(i)]));
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(value as object).sort()) {
        const v = (value as Record<string, unknown>)[k];
        if (v === undefined) continue;
        out[k] = normalise(v, [...path, k]);
      }
      return out;
    }
    case 'undefined':
      return null;
    default:
      throw new Error(`canonicalJson: unsupported ${typeof value} at ${path.join('.')}`);
  }
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

export function hashCanonical(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export async function sha256File(path: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest('hex');
}

/** A stable 31-bit seed derived from a hex digest. */
export function seedFromHex(hex: string): number {
  return Number.parseInt(hex.slice(0, 8), 16) & 0x7fffffff;
}
