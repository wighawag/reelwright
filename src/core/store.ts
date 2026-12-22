import { mkdir, readFile, rename, stat, writeFile, copyFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { sha256Hex, sha256File } from './hash.ts';
import type { LicenceInfo } from './adapter.ts';

export interface BlobRef {
  sha256: string;
  ext: string;
  mime: string;
  size: number;
  role?: string;
}

export interface AssetManifest {
  schema: 'reelwright/asset@1';
  key: string;
  nodeId: string;
  step: string;
  scene?: string;
  take: number;
  adapter: { id: string; version: string; model?: string; modelVersion?: string };
  promptTemplate?: string;
  /** The request exactly as hashed (input files reduced to role + sha256). */
  request: unknown;
  outputs: BlobRef[];
  /** Media facts measured after generation (e.g. durationS). */
  media?: Record<string, number>;
  cost: { estimatedUsd: number; actualUsd: number; basis: string };
  licence: LicenceInfo;
  licenceOverride?: boolean;
  consents?: string[];
  provider?: { requestId?: string; voiceId?: string; latencyMs?: number };
  text?: string;
  createdAt: string;
  reelwrightVersion: string;
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function atomicWrite(path: string, data: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

/**
 * Content-addressed store. Blobs live at objects/<aa>/<sha256>.<ext> and are never
 * overwritten; manifests live at assets/<key>.json.
 */
export class Store {
  readonly root: string;
  constructor(root: string) {
    this.root = root;
  }

  blobPath(ref: Pick<BlobRef, 'sha256' | 'ext'>): string {
    return join(this.root, 'objects', ref.sha256.slice(0, 2), `${ref.sha256}.${ref.ext}`);
  }

  async putBytes(bytes: Uint8Array, ext: string, mime: string, role?: string): Promise<BlobRef> {
    const sha256 = sha256Hex(bytes);
    const ref: BlobRef = { sha256, ext, mime, size: bytes.byteLength, ...(role ? { role } : {}) };
    const p = this.blobPath(ref);
    if (!(await exists(p))) await atomicWrite(p, bytes);
    return ref;
  }

  async putFile(path: string, ext: string, mime: string, role?: string): Promise<BlobRef> {
    const sha256 = await sha256File(path);
    const size = (await stat(path)).size;
    const ref: BlobRef = { sha256, ext, mime, size, ...(role ? { role } : {}) };
    const p = this.blobPath(ref);
    if (!(await exists(p))) {
      await mkdir(dirname(p), { recursive: true });
      const tmp = `${p}.${randomBytes(6).toString('hex')}.tmp`;
      await copyFile(path, tmp);
      await rename(tmp, p);
    }
    return ref;
  }

  async hasBlob(ref: Pick<BlobRef, 'sha256' | 'ext'>): Promise<boolean> {
    return exists(this.blobPath(ref));
  }

  manifestPath(key: string): string {
    return join(this.root, 'assets', `${key}.json`);
  }

  /** A manifest counts as present only if all its blobs are present too. */
  async getManifest(key: string): Promise<AssetManifest | undefined> {
    const p = this.manifestPath(key);
    if (!(await exists(p))) return undefined;
    const m = JSON.parse(await readFile(p, 'utf8')) as AssetManifest;
    for (const o of m.outputs) if (!(await this.hasBlob(o))) return undefined;
    return m;
  }

  async putManifest(m: AssetManifest): Promise<void> {
    await atomicWrite(this.manifestPath(m.key), JSON.stringify(m, null, 2) + '\n');
  }

  memo() {
    const dir = join(this.root, 'memo');
    return {
      get: async <T,>(key: string): Promise<T | undefined> => {
        const p = join(dir, `${key}.json`);
        return (await exists(p)) ? (JSON.parse(await readFile(p, 'utf8')) as T) : undefined;
      },
      set: async (key: string, value: unknown) => atomicWrite(join(dir, `${key}.json`), JSON.stringify(value, null, 2)),
    };
  }

  jobPath(key: string): string {
    return join(this.root, 'jobs', `${key}.json`);
  }

  journal(key: string) {
    const p = this.jobPath(key);
    return {
      get: async () => ((await exists(p)) ? (JSON.parse(await readFile(p, 'utf8')) as { jobId: string }).jobId : undefined),
      set: async (jobId: string) => atomicWrite(p, JSON.stringify({ jobId, at: new Date().toISOString() })),
      clear: async () => rm(p, { force: true }),
    };
  }
}
