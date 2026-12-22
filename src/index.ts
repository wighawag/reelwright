/** Public library API. The CLI (`reel`) is built on exactly these pieces. */
export * from './core/adapter.ts';
export { Engine, assetKey, checkPolicy, hashableRequest, type GenerateOptions, type GenerateReport, type NodeState } from './core/engine.ts';
export { ReelError, ExitCode } from './core/errors.ts';
export { buildGraph, nodeId, STEPS, type Step, type NodeDef } from './core/graph.ts';
export { canonicalJson, hashCanonical, sha256File } from './core/hash.ts';
export { Ledger, Budget } from './core/ledger.ts';
export { PickBook } from './core/picks.ts';
export { loadProject, type Project } from './core/project.ts';
export * as schema from './core/schema.ts';
export { Store, type AssetManifest, type BlobRef } from './core/store.ts';
export { defaultRegistry } from './adapters/index.ts';
export { FakeAdapter } from './adapters/fake.ts';
export { roughCut, exportScene } from './assemble/assemble.ts';
export { lookFilters, PRESETS } from './look/presets.ts';
export { buildReview, GATES } from './review/pages.ts';
