import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { ffmpeg } from '../media/ffmpeg.ts';
import type { Engine, NodeState } from '../core/engine.ts';
import { ReelError } from '../core/errors.ts';
import type { AssetManifest } from '../core/store.ts';
import { roughCut } from '../assemble/assemble.ts';

export const GATES = ['plan', 'cast', 'keyframes', 'takes', 'roughcut'] as const;
export type Gate = (typeof GATES)[number];

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const usd = (n: number) => `$${n.toFixed(n < 0.1 ? 4 : 2)}`;

const CSS = `
:root{color-scheme:dark;--bg:#14161a;--panel:#1e2128;--ink:#e8e6e1;--dim:#9a9890;--ok:#7fd18b;--warn:#e7b85a;--accent:#7aa7ff}
body{margin:0;font:14px/1.45 system-ui,sans-serif;background:var(--bg);color:var(--ink)}
header{padding:16px 24px;border-bottom:1px solid #333;position:sticky;top:0;background:var(--bg);z-index:2}
h1{margin:0 0 4px;font-size:20px} h2{margin:28px 0 8px;font-size:16px} .dim{color:var(--dim)}
main{padding:0 24px 48px} .row{display:flex;gap:12px;flex-wrap:wrap;align-items:flex-start}
.tile{background:var(--panel);border:2px solid transparent;border-radius:8px;padding:8px;width:360px}
.tile.sel{border-color:var(--ok)} .tile.ref{width:300px;opacity:.85}
.tile img,.tile video{width:100%;border-radius:4px;display:block;background:#000}
.tile audio{width:100%;margin-top:6px}
.meta{display:flex;justify-content:space-between;gap:8px;margin-top:6px;font-size:12px}
.badge{font-size:11px;padding:1px 6px;border-radius:9px;background:#333} .badge.ok{background:#25472b;color:var(--ok)} .badge.warn{background:#4a3a17;color:var(--warn)}
code.cmd{display:block;margin-top:6px;padding:6px;background:#0d0f12;border-radius:4px;font-size:12px;cursor:pointer;white-space:nowrap;overflow:auto}
code.cmd:hover{outline:1px solid var(--accent)}
details{margin-top:6px;font-size:12px} details pre{white-space:pre-wrap;color:var(--dim)}
table{border-collapse:collapse;width:100%;margin-top:8px} td,th{border-bottom:1px solid #2c2f36;padding:6px 8px;text-align:left;vertical-align:top} th{color:var(--dim);font-weight:500}
.empty{display:flex;align-items:center;justify-content:center;height:150px;border:1px dashed #444;border-radius:4px;color:var(--dim)}
`;
const JS = `document.addEventListener('click',e=>{const c=e.target.closest('code.cmd');if(!c)return;navigator.clipboard?.writeText(c.textContent).then(()=>{const t=c.textContent;c.textContent='copied';setTimeout(()=>c.textContent=t,700)})});`;

function page(title: string, subtitle: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${CSS}</style></head><body><header><h1>${esc(title)}</h1><div class="dim">${subtitle}</div></header><main>${body}</main><script>${JS}</script></body></html>\n`;
}

interface Ctx {
  engine: Engine;
  pageDir: string;
  /** Inline every media file as a data URI so the page is a single file that works anywhere (e.g. sent to a phone). */
  portable: boolean;
}

/** Stills above this size are inlined as a full-resolution JPEG preview instead of the original bytes. */
const PORTABLE_IMAGE_MAX = 1_500_000;

async function srcFor(ctx: Ctx, path: string, mime: string): Promise<string> {
  if (!ctx.portable) return relative(ctx.pageDir, path);
  if (mime.startsWith('image/') && (await stat(path)).size > PORTABLE_IMAGE_MAX) {
    const tmp = join(ctx.engine.d.tmpDir, `portable-${process.pid}-${Math.random().toString(36).slice(2)}.jpg`);
    await mkdir(dirname(tmp), { recursive: true });
    await ffmpeg(['-y', '-loglevel', 'error', '-i', path, '-q:v', '3', tmp]);
    try {
      return `data:image/jpeg;base64,${(await readFile(tmp)).toString('base64')}`;
    } finally {
      await rm(tmp, { force: true });
    }
  }
  return `data:${mime};base64,${(await readFile(path)).toString('base64')}`;
}

async function mediaTag(ctx: Ctx, m: AssetManifest): Promise<string> {
  const o = m.outputs[0]!;
  const src = esc(await srcFor(ctx, ctx.engine.d.store.blobPath(o), o.mime));
  if (o.mime.startsWith('image/')) return `<a href="${src}" target="_blank"><img loading="lazy" src="${src}" alt=""></a>`;
  if (o.mime.startsWith('video/')) return `<video src="${src}" controls loop muted preload="metadata"></video>`;
  if (o.mime.startsWith('audio/')) return `<audio src="${src}" controls preload="none"></audio>`;
  return `<a href="${src}">${esc(o.mime)}</a>`;
}

async function takeTiles(ctx: Ctx, st: NodeState): Promise<string> {
  if (st.status === 'blocked') {
    const why = st.waitingOn.map((w) => `${esc(w.nodeId)} (${w.reason})`).join(', ');
    return `<div class="tile"><div class="empty">waiting on ${why}</div></div>`;
  }
  const tiles: string[] = [];
  for (const t of st.takes) {
    const sel = st.selected?.take === t.take;
    if (!t.cached) {
      tiles.push(`<div class="tile"><div class="empty">take ${t.take} not generated</div><code class="cmd">reel generate ${st.node.step} ${st.node.scene ?? ''} --only ${esc(st.node.id)} --takes ${t.take + 1}</code></div>`);
      continue;
    }
    const m = (await ctx.engine.d.store.getManifest(t.key))!;
    const prompt = (m.request as { prompt?: string; text?: string }).prompt ?? (m.request as { text?: string }).text ?? '';
    tiles.push(
      `<div class="tile${sel ? ' sel' : ''}">${await mediaTag(ctx, m)}` +
        `<div class="meta"><span>take ${t.take} ${sel ? `<span class="badge ok">${st.selected!.source}</span>` : ''}</span><span class="dim">${esc(m.adapter.id)} · ${usd(m.cost.actualUsd)}${m.media?.durationS ? ` · ${m.media.durationS}s` : ''}</span></div>` +
        `<code class="cmd" title="click to copy">reel pick ${esc(st.node.id)} ${t.take}</code>` +
        `<details><summary>prompt and key</summary><pre>${esc(prompt)}\n\nkey ${esc(t.key)}</pre></details></div>`,
    );
  }
  return tiles.join('');
}

async function refTile(ctx: Ctx, st: NodeState | undefined, label: string): Promise<string> {
  if (!st?.selected) return '';
  const m = (await ctx.engine.d.store.getManifest(st.selected.key))!;
  return `<div class="tile ref">${await mediaTag(ctx, m)}<div class="meta"><span class="dim">${esc(label)} (picked)</span></div></div>`;
}

function header(st: NodeState): string {
  const stale = st.stalePick ? ' <span class="badge warn">previous pick is stale: inputs changed</span>' : '';
  const need = st.status === 'ready' && !st.selected && st.takes.some((t) => t.cached) ? ' <span class="badge warn">needs a pick</span>' : '';
  return `<h2>${esc(st.node.id)}${need}${stale}</h2>`;
}

/** The description of a plate node (`set:<set>/plate:<plate>`, or `set:<set>@<style>/plate:<plate>`). */
function platesDesc(project: Engine['d']['project'], nodeId: string): string {
  const m = /^set:([^/@]+)(?:@[^/]+)?\/plate:(.+)$/.exec(nodeId);
  const plate = m ? project.sets.get(m[1]!)?.plates[m[2]!] : undefined;
  return plate ? `${plate.description} (crop x ${plate.crop.x}, y ${plate.crop.y}, w ${plate.crop.w}, h ${plate.crop.h})` : '';
}

const HOW = `How to review: compare the takes, click the <code>reel pick …</code> line under the one you want (it is copied to the clipboard), and run it in the project directory, or tell your agent which take to pick. A green border marks the take currently feeding the next step. Need more options? Ask for more takes with <code>--takes N</code>: existing takes are kept and never paid for twice.`;

export async function buildReview(engine: Engine, gate: Gate, sceneId: string | undefined, opts: { portable?: boolean } = {}): Promise<{ path: string; summary: Record<string, unknown> }> {
  const project = engine.d.project;
  const scenes = sceneId ? [sceneId] : [...project.scenes.keys()];
  for (const s of scenes) if (!project.scenes.has(s)) throw new ReelError('invalidInput', `unknown scene '${s}'`);
  const portable = !!opts.portable;
  const path = join(project.root, '.reelwright', 'review', sceneId ?? '_project', `${gate}${portable ? '.portable' : ''}.html`);
  const ctx: Ctx = { engine, pageDir: dirname(path), portable };
  const states = await engine.resolve(scenes);
  const all = [...states.values()];
  const needsPick = all.filter((s) => s.status === 'ready' && !s.selected && s.takes.some((t) => t.cached)).map((s) => s.node.id);
  let body = '';
  let title = '';

  if (gate === 'plan') {
    title = `Plan: ${scenes.join(', ')}`;
    let total = 0;
    const rows = all.map((st) => {
      const want = st.node.defaultTakes;
      const missing = st.status === 'ready' ? st.takes.slice(0, want).filter((t) => !t.cached).length : want;
      const cost = (st.estimate?.usdPerTake ?? 0) * missing;
      total += cost;
      const req = st.node.placeholder() as { prompt?: string; text?: string; durationS?: number; audioDurationS?: number };
      const dur = req.durationS ?? req.audioDurationS;
      return `<tr><td>${esc(st.node.id)}</td><td>${esc(st.adapterId ?? 'none')}${st.policy.ok ? '' : ' <span class="badge warn">refused</span>'}</td><td>${st.status}${st.selected ? ' ✓' : ''}</td><td>${dur ? `${dur.toFixed(1)}s` : ''}</td><td>${missing}/${want}</td><td>${usd(cost)}${st.estimate?.provisional ? '*' : ''}</td><td><details><summary>prompt</summary><pre>${esc(req.prompt ?? req.text ?? '')}</pre></details></td></tr>`;
    });
    body = `<p class="dim">Gate 1: check the shot list, durations, prompts and cost before anything is generated. Edit the scene YAML to change anything, then re-run <code>reel review plan</code>. Costs marked * are provisional (they depend on earlier picks). Estimated cost of what is not generated yet: <b>${usd(total)}</b>.</p>
<table><tr><th>node</th><th>adapter</th><th>status</th><th>duration</th><th>takes to make</th><th>est. cost</th><th>prompt</th></tr>${rows.join('')}</table>`;
  } else if (gate === 'cast') {
    title = 'Cast and set sheets';
    for (const st of all.filter((s) => s.node.step === 'cast.sheet' || s.node.step === 'set.sheet' || s.node.step === 'set.plate')) {
      const plate = st.node.step === 'set.plate' ? platesDesc(project, st.node.id) : '';
      body += header(st) + (plate ? `<p class="dim">${esc(plate)}</p>` : '') + `<div class="row">${await takeTiles(ctx, st)}</div>`;
    }
    body =
      `<p class="dim">${HOW} These sheets are the identity references for every shot: pick the one that best matches the description. Set plates are cut from the picked set sheet (no pick needed): check that each one frames the part of the set its description names; adjust its <code>crop</code> in the set file if not.</p>` +
      body;
  } else if (gate === 'keyframes' || gate === 'takes') {
    title = `${gate === 'keyframes' ? 'Keyframes and lines' : 'Video takes'}: ${sceneId ?? scenes.join(', ')}`;
    for (const s of scenes) {
      const scene = project.scenes.get(s)!;
      for (const shot of scene.shots) {
        // A shot with continuity 'extend' has no keyframe: it continues the previous shot's take.
        const kf = states.get(`${s}/keyframe:${shot.id}`);
        const line = shot.kind === 'talking' ? scene.lines.find((l) => l.id === shot.line) : undefined;
        body += `<h2>${esc(s)} / ${esc(shot.id)} <span class="dim">${esc(shot.kind)}, ${esc(shot.framing)}, camera ${esc(shot.camera)}</span></h2>`;
        if (line) body += `<p>“${esc(line.text)}” <span class="dim">${esc(line.direction ?? '')}</span></p>`;
        else if (shot.kind === 'motion') body += `<p class="dim">${esc(shot.subject)} (${shot.durationS}s)</p>`;
        if (!kf) body += `<p class="dim">continues the picked take of the previous shot (extension: no keyframe)</p>`;
        if (gate === 'keyframes') {
          if (kf) {
            const refs = (await Promise.all(kf.node.deps.map((d) => refTile(ctx, states.get(d), d)))).join('');
            body += header(kf) + `<div class="row">${refs}${await takeTiles(ctx, kf)}</div>`;
          }
          if (line) {
            const ls = states.get(`${s}/line:${line.id}`)!;
            body += header(ls) + `<div class="row">${await takeTiles(ctx, ls)}</div>`;
          }
        } else {
          const v = states.get(`${s}/video:${shot.id}`)!;
          body += header(v) + `<div class="row">${await refTile(ctx, kf, 'keyframe')}${await takeTiles(ctx, v)}</div>`;
        }
      }
      const music = states.get(`${s}/music`);
      if (music && scene.music) body += `<h2>${esc(s)} / music <span class="dim">${esc(scene.music.at)}, ${esc(scene.music.cue)}</span></h2>` + header(music) + `<div class="row">${await takeTiles(ctx, music)}</div>`;
    }
    body = `<p class="dim">${HOW}</p>` + body;
  } else {
    if (!sceneId) throw new ReelError('invalidInput', 'the roughcut gate needs a scene');
    title = `Rough cut: ${sceneId}`;
    const rc = await roughCut(engine, sceneId);
    const src = esc(await srcFor(ctx, rc.previewPath, 'video/mp4'));
    const approved = engine.d.picks.get(`${sceneId}/roughcut`)?.key === rc.key;
    body = `<p class="dim">Gate 4: watch the assembled cut (shot ids top-left, subtitles burnt in; the exported clip has neither). ${approved ? '<span class="badge ok">approved</span>' : 'If it is right, approve it and export:'}</p>
<div class="tile" style="width:min(960px,100%)"><video src="${src}" controls preload="metadata"></video>
<div class="meta"><span>${rc.timeline.totalS}s, ${rc.timeline.clips.length} shots</span><span class="dim">key ${esc(rc.key.slice(0, 16))}…</span></div>
<code class="cmd">reel pick ${esc(sceneId)}/roughcut 0</code><code class="cmd">reel export ${esc(sceneId)}</code></div>
<table><tr><th>shot</th><th>start</th><th>duration</th><th>line</th></tr>${rc.timeline.clips.map((c) => `<tr><td>${esc(c.shotId)}</td><td>${c.start}s</td><td>${c.durationS}s</td><td>${esc(c.dialogue?.text ?? '')}</td></tr>`).join('')}</table>
<p class="dim">To change a shot, pick a different take (or edit the scene) and run <code>reel review roughcut ${esc(sceneId)}</code> again: only what changed is rebuilt.</p>`;
  }

  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, page(title, `reelwright review · gate <b>${gate}</b> · ${needsPick.length} node(s) need a pick`, body));
  return { path, summary: { gate, scenes, needsPick } };
}
