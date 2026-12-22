import { appendFile, mkdir, readFile, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface LedgerEntry {
  at: string;
  runId: string;
  key: string;
  nodeId: string;
  step: string;
  scene?: string;
  adapter: string;
  estimatedUsd: number;
  actualUsd: number;
}

/** Append-only JSONL record of every paid call. Cache hits are never recorded: they cost nothing. */
export class Ledger {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }

  async append(e: LedgerEntry): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await appendFile(this.path, JSON.stringify(e) + '\n');
  }

  async read(): Promise<LedgerEntry[]> {
    try {
      await stat(this.path);
    } catch {
      return [];
    }
    return (await readFile(this.path, 'utf8'))
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as LedgerEntry);
  }

  async summary(opts: { since?: string; runId?: string } = {}) {
    const entries = (await this.read()).filter((e) => (!opts.since || e.at >= opts.since) && (!opts.runId || e.runId === opts.runId));
    const by = (f: (e: LedgerEntry) => string) => {
      const m: Record<string, { calls: number; usd: number }> = {};
      for (const e of entries) {
        const k = f(e);
        m[k] ??= { calls: 0, usd: 0 };
        m[k].calls++;
        m[k].usd = round(m[k].usd + e.actualUsd);
      }
      return m;
    };
    return {
      calls: entries.length,
      totalUsd: round(entries.reduce((s, e) => s + e.actualUsd, 0)),
      byRun: by((e) => e.runId),
      byScene: by((e) => e.scene ?? '(project)'),
      byStep: by((e) => e.step),
      byAdapter: by((e) => e.adapter),
    };
  }
}

export const round = (n: number) => Math.round(n * 1e6) / 1e6;

/** Reserve-then-commit budget so parallel jobs cannot jointly overshoot the cap. */
export class Budget {
  readonly limitUsd: number | undefined;
  #committed = 0;
  #reserved = 0;
  constructor(limitUsd: number | undefined) {
    this.limitUsd = limitUsd;
  }
  get spentUsd() {
    return round(this.#committed);
  }
  get remainingUsd() {
    return this.limitUsd === undefined ? Infinity : round(this.limitUsd - this.#committed - this.#reserved);
  }
  /** Returns false (and reserves nothing) if the estimate does not fit. */
  reserve(usd: number): boolean {
    if (this.limitUsd !== undefined && this.#committed + this.#reserved + usd > this.limitUsd + 1e-9) return false;
    this.#reserved += usd;
    return true;
  }
  commit(reservedUsd: number, actualUsd: number): void {
    this.#reserved -= reservedUsd;
    this.#committed += actualUsd;
  }
  release(reservedUsd: number): void {
    this.#reserved -= reservedUsd;
  }
}
