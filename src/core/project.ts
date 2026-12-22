import { readFile, readdir, stat } from 'node:fs/promises';
import { join, relative, extname } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { ZodType } from 'zod';
import { invalid, type Issue } from './errors.ts';
import { sha256File, hashCanonical } from './hash.ts';
import { ProjectConfig, StyleBible, Character, SetDef, Scene, Consent } from './schema.ts';
import { EXTENDING_TALKING_ADAPTERS, LAST_FRAME_ADAPTERS, LAST_FRAME_TALKING_ADAPTERS, layoutKey, MOTION_REFERENCE_ADAPTERS } from './graph.ts';
import { isMoving } from '../blocking/motion.ts';
import { Blocking } from '../blocking/schema.ts';

export interface RefImage {
  path: string; // absolute
  sha256: string;
  mime: string;
}

export interface CharacterEntry {
  def: Character;
  file: string;
  refs: RefImage[];
  consent?: { def: Consent; hash: string };
}

/** A shot's layout reference (shot `layout`, ADR 0011): a picture used as is, or a blocking file rendered by reelwright. */
export type Layout = { kind: 'image'; file: RefImage } | { kind: 'blocking'; spec: Blocking; path: string };

export interface Project {
  root: string;
  config: ProjectConfig;
  styles: Map<string, StyleBible>;
  characters: Map<string, CharacterEntry>;
  sets: Map<string, SetDef>;
  scenes: Map<string, Scene>;
  /** Layout references by layoutKey(scene, shot). */
  layouts: Map<string, Layout>;
}

const IMAGE_MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function listDirs(p: string): Promise<string[]> {
  if (!(await exists(p))) return [];
  return (await readdir(p, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();
}

async function listFiles(p: string, ext: string[]): Promise<string[]> {
  if (!(await exists(p))) return [];
  return (await readdir(p, { withFileTypes: true }))
    .filter((d) => d.isFile() && ext.includes(extname(d.name).toLowerCase()))
    .map((d) => d.name)
    .sort();
}

async function readYaml<T>(root: string, file: string, schema: ZodType<T>, issues: Issue[]): Promise<T | undefined> {
  const rel = relative(root, file);
  let raw: unknown;
  try {
    raw = parseYaml(await readFile(file, 'utf8'));
  } catch (e) {
    issues.push({ file: rel, message: `cannot read or parse YAML: ${(e as Error).message}` });
    return undefined;
  }
  const r = schema.safeParse(raw ?? {});
  if (!r.success) {
    for (const i of r.error.issues) issues.push({ file: rel, path: i.path.join('.'), message: i.message });
    return undefined;
  }
  return r.data;
}

/** Load and fully validate a project directory. Throws ReelError(invalidInput) listing every issue found. */
export async function loadProject(root: string): Promise<Project> {
  const issues: Issue[] = [];
  const cfgFile = join(root, 'reelwright.yaml');
  if (!(await exists(cfgFile))) throw invalid(`no reelwright.yaml in ${root} (run 'reel init')`);
  const config = await readYaml(root, cfgFile, ProjectConfig, issues);

  const styles = new Map<string, StyleBible>();
  for (const f of await listFiles(join(root, 'styles'), ['.yaml', '.yml'])) {
    const s = await readYaml(root, join(root, 'styles', f), StyleBible, issues);
    if (s) styles.set(s.id, s);
  }

  const consents = new Map<string, { def: Consent; hash: string; file: string }>();
  for (const f of await listFiles(join(root, 'consent'), ['.yaml', '.yml'])) {
    const file = join(root, 'consent', f);
    const c = await readYaml(root, file, Consent, issues);
    if (c) {
      const evidence = join(root, 'consent', c.evidence);
      const evidenceHash = (await exists(evidence)) ? await sha256File(evidence) : undefined;
      if (!evidenceHash) issues.push({ file: relative(root, file), path: 'evidence', message: `evidence file not found: ${c.evidence}` });
      consents.set(relative(root, file), { def: c, file, hash: hashCanonical({ consent: c, evidenceHash }) });
    }
  }

  const characters = new Map<string, CharacterEntry>();
  for (const dir of await listDirs(join(root, 'cast'))) {
    const file = join(root, 'cast', dir, 'character.yaml');
    if (!(await exists(file))) continue;
    const def = await readYaml(root, file, Character, issues);
    if (!def) continue;
    const rel = relative(root, file);
    if (def.id !== dir) issues.push({ file: rel, path: 'id', message: `id '${def.id}' must match directory name '${dir}'` });
    const refs: RefImage[] = [];
    for (const img of await listFiles(join(root, 'cast', dir, 'refs'), Object.keys(IMAGE_MIME))) {
      const p = join(root, 'cast', dir, 'refs', img);
      refs.push({ path: p, sha256: await sha256File(p), mime: IMAGE_MIME[extname(img).toLowerCase()]! });
    }
    const entry: CharacterEntry = { def, file, refs };
    const needsConsent = def.realPerson || def.voice.mode === 'replicate';
    if (def.consent) {
      const c = consents.get(def.consent) ?? consents.get(join('consent', def.consent));
      if (!c) issues.push({ file: rel, path: 'consent', message: `consent file '${def.consent}' not found under consent/` });
      else entry.consent = { def: c.def, hash: c.hash };
    } else if (needsConsent) {
      issues.push({ file: rel, path: 'consent', message: 'realPerson or voice.mode=replicate requires a consent file (see ADR 0007)' });
    }
    if (entry.consent) {
      const scope = entry.consent.def.scope;
      if (def.realPerson && !scope.includes('face')) issues.push({ file: rel, path: 'consent', message: "consent scope must include 'face' for a real person" });
      if (def.voice.mode === 'replicate' && !scope.includes('voice')) issues.push({ file: rel, path: 'consent', message: "consent scope must include 'voice' to replicate a voice" });
    }
    if (def.publicFigure && !config?.overrides.allowPublicFigures)
      issues.push({ file: rel, path: 'publicFigure', message: 'public figures are refused unless reelwright.yaml sets overrides.allowPublicFigures: true (ADR 0007)' });
    characters.set(def.id, entry);
  }

  const sets = new Map<string, SetDef>();
  for (const dir of await listDirs(join(root, 'sets'))) {
    const file = join(root, 'sets', dir, 'set.yaml');
    if (!(await exists(file))) continue;
    const s = await readYaml(root, file, SetDef, issues);
    if (s) sets.set(s.id, s);
  }

  const scenes = new Map<string, Scene>();
  const layouts = new Map<string, Layout>();
  for (const dir of await listDirs(join(root, 'scenes'))) {
    const file = join(root, 'scenes', dir, 'scene.yaml');
    if (!(await exists(file))) continue;
    const s = await readYaml(root, file, Scene, issues);
    if (!s) continue;
    const rel = relative(root, file);
    if (s.id !== dir) issues.push({ file: rel, path: 'id', message: `id '${s.id}' must match directory name '${dir}'` });
    if (!styles.has(s.style)) issues.push({ file: rel, path: 'style', message: `unknown style '${s.style}'` });
    if (s.set && !sets.has(s.set)) issues.push({ file: rel, path: 'set', message: `unknown set '${s.set}'` });
    for (const c of s.cast) if (!characters.has(c)) issues.push({ file: rel, path: 'cast', message: `unknown character '${c}'` });
    const lineIds = new Set<string>();
    s.lines.forEach((l, i) => {
      if (lineIds.has(l.id)) issues.push({ file: rel, path: `lines.${i}.id`, message: `duplicate line id '${l.id}'` });
      lineIds.add(l.id);
      if (!s.cast.includes(l.speaker)) issues.push({ file: rel, path: `lines.${i}.speaker`, message: `speaker '${l.speaker}' is not in the scene cast` });
    });
    const shotIds = new Set<string>();
    const usedLines = new Set<string>();
    for (const [i, sh] of s.shots.entries()) {
      if (shotIds.has(sh.id)) issues.push({ file: rel, path: `shots.${i}.id`, message: `duplicate shot id '${sh.id}'` });
      shotIds.add(sh.id);
      if (sh.plate) {
        const set = s.set ? sets.get(s.set) : undefined;
        if (!s.set) issues.push({ file: rel, path: `shots.${i}.plate`, message: `plate '${sh.plate}' needs the scene to have a set` });
        else if (set && !set.plates[sh.plate])
          issues.push({ file: rel, path: `shots.${i}.plate`, message: `set '${s.set}' has no plate '${sh.plate}' (plates: ${Object.keys(set.plates).join(', ') || 'none'})` });
        if (!sh.setReference) issues.push({ file: rel, path: `shots.${i}.plate`, message: 'plate is a set reference; it cannot be combined with setReference: false' });
        if (sh.kind === 'talking' && (sh.continuity === 'cut-frame' || sh.continuity === 'extend'))
          issues.push({ file: rel, path: `shots.${i}.plate`, message: `continuity '${sh.continuity}' generates no keyframe, so a plate would have no effect` });
      }
      if (sh.layout) {
        const issue = (message: string) => issues.push({ file: rel, path: `shots.${i}.layout`, message });
        const file = join(root, sh.layout);
        const ext = extname(file).toLowerCase();
        if (sh.kind === 'talking' && (sh.continuity === 'cut-frame' || sh.continuity === 'extend')) issue(`continuity '${sh.continuity}' generates no keyframe, so a layout would have no effect`);
        if (!(await exists(file))) issue(`layout file not found: ${sh.layout}`);
        else if (IMAGE_MIME[ext]) layouts.set(layoutKey(s.id, sh.id), { kind: 'image', file: { path: file, sha256: await sha256File(file), mime: IMAGE_MIME[ext]! } });
        else if (ext === '.yaml' || ext === '.yml') {
          const spec = await readYaml(root, file, Blocking, issues);
          if (spec) {
            if (isMoving(spec)) {
              const motion = sh.kind === 'motion' ? (sh.adapter ?? config?.adapters['video.motion']) : undefined;
              if (sh.kind === 'talking') {
                const talking = config?.adapters['video.talking'];
                if (config && !LAST_FRAME_TALKING_ADAPTERS.has(talking ?? ''))
                  issue(`a blocking with moves on a talking shot needs a talking adapter that can end on a frame (${[...LAST_FRAME_TALKING_ADAPTERS].join(', ')}); this project uses '${talking ?? 'none'}'`);
              } else if (config && !LAST_FRAME_ADAPTERS.has(motion ?? '') && !MOTION_REFERENCE_ADAPTERS.has(motion ?? ''))
                issue(`a blocking with moves needs a motion adapter that can end on a frame or follow a reference clip (${[...LAST_FRAME_ADAPTERS, ...MOTION_REFERENCE_ADAPTERS.keys()].join(', ')}); this project uses '${motion ?? 'none'}'`);
            }
            spec.figures.forEach((f, j) => {
              if (f.character && !s.cast.includes(f.character))
                issues.push({ file: relative(root, file), path: `figures.${j}.character`, message: `character '${f.character}' is not in the cast of scene '${s.id}' (${s.cast.join(', ')})` });
            });
            // Figures that stand for a character take its proportions where they set none of their own.
            for (const f of spec.figures) {
              const pr = f.character ? characters.get(f.character)?.def.proportions : undefined;
              if (pr) for (const k of ['height', 'build', 'head'] as const) if (f[k] === undefined && pr[k] !== undefined) f[k] = pr[k];
              // Explicit defaults (not `head`, which came later): the render request, and its key, stay what they were.
              f.height ??= 1.8;
              f.build ??= 1;
            }
            layouts.set(layoutKey(s.id, sh.id), { kind: 'blocking', spec, path: file });
          }
        } else issue(`a layout is a blocking file (.yaml) or a picture (${Object.keys(IMAGE_MIME).join(', ')}), not '${ext || sh.layout}'`);
      }
      if (sh.kind === 'talking') {
        if (!lineIds.has(sh.line)) issues.push({ file: rel, path: `shots.${i}.line`, message: `unknown line '${sh.line}'` });
        if (usedLines.has(sh.line)) issues.push({ file: rel, path: `shots.${i}.line`, message: `line '${sh.line}' is used by two shots` });
        usedLines.add(sh.line);
        if ((sh.continuity === 'cut-frame' || sh.continuity === 'extend') && i === 0)
          issues.push({ file: rel, path: `shots.${i}.continuity`, message: `continuity '${sh.continuity}' needs a previous shot; the first shot of a scene starts from a keyframe` });
        if (sh.continuity === 'extend' && i > 0) {
          const prev = s.shots[i - 1]!;
          if (prev.kind !== 'talking') issues.push({ file: rel, path: `shots.${i}.continuity`, message: `continuity 'extend' continues a talking shot; shot '${prev.id}' is ${prev.kind}` });
          const talking = config?.adapters['video.talking'];
          if (config && !EXTENDING_TALKING_ADAPTERS.has(talking ?? ''))
            issues.push({ file: rel, path: `shots.${i}.continuity`, message: `continuity 'extend' needs a talking adapter that can extend a take (${[...EXTENDING_TALKING_ADAPTERS].join(', ')}); this project uses '${talking ?? 'none'}'` });
        }
      } else {
        for (const c of sh.characters) if (!s.cast.includes(c)) issues.push({ file: rel, path: `shots.${i}.characters`, message: `character '${c}' is not in the scene cast` });
      }
    }
    scenes.set(s.id, s);
  }

  // Sheets are per style: a character or set drawn in two styles needs one sheet per style. The project's main
  // `style` keeps the plain node ids (cast:<id>, set:<id>); every other style gets its own (cast:<id>@<style>).
  // Without a main style there would be no stable way to tell the two apart, so sharing across styles is refused.
  if (config?.style && !styles.has(config.style)) issues.push({ file: 'reelwright.yaml', path: 'style', message: `unknown style '${config.style}'` });
  if (config && !config.style) {
    const usedIn = new Map<string, Set<string>>();
    for (const s of scenes.values()) for (const key of [...s.cast.map((c) => `character '${c}'`), ...(s.set ? [`set '${s.set}'`] : [])]) {
      if (!usedIn.has(key)) usedIn.set(key, new Set());
      usedIn.get(key)!.add(s.style);
    }
    for (const [key, st] of usedIn)
      if (st.size > 1)
        issues.push({
          file: 'reelwright.yaml',
          path: 'style',
          message: `${key} appears in scenes of ${st.size} styles (${[...st].sort().join(', ')}): set the project's main style (style: <id>); its sheets keep the plain ids, the other styles get their own sheets`,
        });
  }

  if (issues.length || !config) throw invalid(`project has ${issues.length} problem(s)`, issues);
  return { root, config, styles, characters, sets, scenes, layouts };
}
