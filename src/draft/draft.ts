import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import type { Engine } from '../core/engine.ts';
import { ReelError } from '../core/errors.ts';
import { hashCanonical, seedFromHex } from '../core/hash.ts';
import { Scene } from '../core/schema.ts';
import { TEMPLATE } from '../prompts/templates.ts';

const SYSTEM = `You are a cutscene director's assistant. You turn a brief or script into a scene file for the reelwright pipeline.
Answer with ONLY the YAML document, no commentary, no code fences.

Schema:
id: <scene id, given>
title: <short title>
style: <style id, given>
set: <set id or omit>
cast: [<character ids that appear>]
lines:            # every spoken line, in order
  - id: l1        # l1, l2, ...
    speaker: <character id from cast>
    text: <the exact words spoken>
    direction: <short acting note: emotion, pace>
shots:            # in screen order
  - id: s1        # s1, s2, ...
    kind: talking # a character speaks ONE line on screen; length comes from the audio
    line: l1
    framing: <wide | medium | medium close-up | close-up | extreme close-up | over-the-shoulder>
    camera: <static | slow push-in | slow pull-out | pan left | pan right | handheld | tilt up | tilt down>
    mood: <optional>
    action: <optional, what the speaker does while talking>
  - id: s2
    kind: motion  # no on-screen dialogue: inserts, establishing shots, reactions
    durationS: <2 to 8>
    framing: <as above>
    camera: <as above>
    subject: <one or two concrete visual sentences describing the shot>
    characters: [<character ids visible, if any>]
music:            # optional single cue
  cue: <instrumental description>
  at: <start | end | under>
  durationS: <seconds>

Rules: every line is used by exactly one talking shot. Prefer short shots (cut every 3 to 8 seconds). Vary framing between consecutive shots of the same speaker. Do not invent characters, sets or styles that are not listed. Keep the total duration near the target.`;

export interface DraftOptions {
  sceneId: string;
  brief: string;
  style: string;
  set?: string;
  cast: string[];
  targetS?: number;
  force?: boolean;
  dryRun?: boolean;
}

export async function draftScene(engine: Engine, o: DraftOptions) {
  const p = engine.d.project;
  const adapterId = p.config.adapters.llm ?? 'google/gemini-3.8-flash';
  const adapter = engine.d.registry.get(adapterId);
  if (!adapter || adapter.capability !== 'llm') throw new ReelError('invalidInput', `no llm adapter '${adapterId}' (set adapters.llm in reelwright.yaml)`);
  const style = p.styles.get(o.style);
  if (!style) throw new ReelError('invalidInput', `unknown style '${o.style}'`);
  const set = o.set ? p.sets.get(o.set) : undefined;
  if (o.set && !set) throw new ReelError('invalidInput', `unknown set '${o.set}'`);
  const castLines = o.cast.map((id) => {
    const c = p.characters.get(id);
    if (!c) throw new ReelError('invalidInput', `unknown character '${id}'`);
    return `- ${id}: ${c.def.name}. ${c.def.description}`;
  });
  const prompt = [
    `Scene id: ${o.sceneId}`,
    `Style: ${style.id} (${style.era})`,
    set ? `Set: ${set.id}: ${set.name}. ${set.description}` : 'Set: none',
    `Cast:\n${castLines.join('\n')}`,
    `Target duration: about ${o.targetS ?? 40} seconds.`,
    `Brief or script:\n${o.brief}`,
  ].join('\n\n');
  const req = { kind: 'llm' as const, system: SYSTEM, prompt, seed: seedFromHex(hashCanonical({ t: TEMPLATE.draft, prompt })) };
  const est = adapter.estimate(req as never);
  const file = join(p.root, 'scenes', o.sceneId, 'scene.yaml');
  if (o.dryRun) return { file, estimate: est, written: false };
  try {
    await stat(file);
    if (!o.force) throw new ReelError('invalidInput', `${file} exists; pass --force to overwrite`);
  } catch (e) {
    if (e instanceof ReelError) throw e;
  }
  const res = await adapter.run(req as never, {
    signal: new AbortController().signal,
    secret: (n) => {
      const v = engine.d.env[n];
      if (!v) throw new ReelError('invalidInput', `missing environment variable ${n}`);
      return v;
    },
    log: engine.d.log,
    tmpDir: engine.d.tmpDir,
    job: { get: async () => undefined, set: async () => {}, clear: async () => {} },
    options: p.config.adapterOptions[adapterId] ?? {},
    workers: {},
    memo: engine.d.store.memo(),
  });
  const text = (res.text ?? '').replace(/^```(?:yaml)?\s*|\s*```\s*$/g, '');
  let parsed: unknown;
  try {
    parsed = parseYaml(text);
  } catch (e) {
    throw new ReelError('providerFailure', `draft was not valid YAML: ${(e as Error).message}`, { details: { text } });
  }
  const r = Scene.safeParse({ ...(parsed as object), id: o.sceneId, style: o.style, ...(o.set ? { set: o.set } : {}) });
  if (!r.success) throw new ReelError('providerFailure', 'draft did not match the scene schema', { issues: r.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })), details: { text } });
  await mkdir(join(p.root, 'scenes', o.sceneId), { recursive: true });
  await writeFile(file, `# Drafted by \`reel draft\` (${adapterId}); edit freely, then run \`reel validate\` and \`reel review plan ${o.sceneId}\`.\n` + stringifyYaml(r.data));
  const cost = res.actualUsd ?? est.usd;
  await engine.d.ledger.append({ at: new Date().toISOString(), runId: `draft-${Date.now()}`, key: hashCanonical(req), nodeId: `${o.sceneId}/draft`, step: 'draft', scene: o.sceneId, adapter: adapterId, estimatedUsd: est.usd, actualUsd: cost });
  return { file, estimate: est, written: true, shots: r.data.shots.length, lines: r.data.lines.length };
}
