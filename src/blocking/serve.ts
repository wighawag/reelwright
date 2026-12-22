import { createServer, type Server } from 'node:http';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { parseDocument } from 'yaml';
import { blockingDuration } from './motion.ts';
import { encodePng } from './raster.ts';
import { renderBlocking } from './render.ts';
import { Blocking } from './schema.ts';

/**
 * A small local editor for one blocking file (`reel block --serve`): the YAML on the left, the shot view and the plan
 * on the right, a time slider for moving blockings. Drag a figure or the camera in the plan to move it; edit the
 * text and save. The file is the only state: edits from elsewhere (an agent, an editor) show up within a second, and
 * drags are written back with the YAML's comments and layout kept. Binds to 127.0.0.1 only.
 */
export interface BlockingServer {
  url: string;
  close(): Promise<void>;
}

export async function serveBlocking(file: string, opts: { port?: number; width?: number; height?: number; prepare?: (b: Blocking) => Blocking } = {}): Promise<BlockingServer> {
  const width = opts.width ?? 1280, height = opts.height ?? 720;
  const load = async () => {
    const text = await readFile(file, 'utf8');
    const r = Blocking.safeParse(parseDocument(text).toJS() ?? {});
    return { text, spec: r.success ? (opts.prepare ? opts.prepare(r.data) : r.data) : undefined, issues: r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) };
  };
  const json = (res: import('node:http').ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const body = async (req: import('node:http').IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  };
  const server: Server = createServer(async (req, res) => {
    try {
      const u = new URL(req.url ?? '/', 'http://localhost');
      if (u.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(PAGE);
      } else if (u.pathname === '/state') {
        const { text, spec, issues } = await load();
        const mtime = (await stat(file)).mtimeMs;
        const xz = (a: number[]) => [a[0]!, a.length === 3 ? a[2]! : a[1]!];
        json(res, 200, { file, text, issues, mtime, duration: spec ? blockingDuration(spec) : 0, figures: spec?.figures.map((f) => xz(f.at)) ?? [], camera: spec ? xz(spec.camera.position) : null });
      } else if (u.pathname === '/render') {
        const { spec, issues } = await load();
        if (!spec) return json(res, 400, { issues });
        const t = Number(u.searchParams.get('t') ?? 0);
        const r = renderBlocking(spec, width, height, { t, ss: 1 });
        if (u.searchParams.get('view') === 'meta') return json(res, 200, r.planView);
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
        res.end(encodePng(u.searchParams.get('view') === 'plan' ? r.plan : r.shot));
      } else if (u.pathname === '/save' && req.method === 'POST') {
        const text = await body(req);
        const r = Blocking.safeParse(parseDocument(text).toJS() ?? {});
        if (!r.success) return json(res, 400, { issues: r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
        await writeFile(file, text);
        json(res, 200, { ok: true });
      } else if (u.pathname === '/move' && req.method === 'POST') {
        // { target: 'camera' | 'lookAt' | <figure index>, x, z }: writes the base position (t = 0), comments kept.
        const m = JSON.parse(await body(req)) as { target: string | number; x: number; z: number };
        const round = (v: number) => Math.round(v * 20) / 20;
        const doc = parseDocument(await readFile(file, 'utf8'));
        if (m.target === 'camera' || m.target === 'lookAt') {
          const key = m.target === 'camera' ? 'position' : 'lookAt';
          const y = (doc.toJS().camera?.[key] as number[] | undefined)?.[1] ?? 1.6;
          doc.setIn(['camera', key], doc.createNode([round(m.x), y, round(m.z)], { flow: true }));
        } else {
          const i = Number(m.target);
          const at = doc.toJS().figures?.[i]?.at as number[] | undefined;
          if (!at) return json(res, 400, { issues: [`no figure ${i}`] });
          doc.setIn(['figures', i, 'at'], doc.createNode(at.length === 3 ? [round(m.x), at[1], round(m.z)] : [round(m.x), round(m.z)], { flow: true }));
        }
        const text = doc.toString({ lineWidth: 0, flowCollectionPadding: false });
        const r = Blocking.safeParse(parseDocument(text).toJS() ?? {});
        if (!r.success) return json(res, 400, { issues: r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) });
        await writeFile(file, text);
        json(res, 200, { ok: true });
      } else {
        res.writeHead(404);
        res.end();
      }
    } catch (e) {
      json(res, 500, { issues: [(e as Error).message] });
    }
  });
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(opts.port ?? 0, '127.0.0.1', () => ok());
  });
  const addr = server.address() as { port: number };
  return { url: `http://127.0.0.1:${addr.port}/`, close: () => new Promise((ok) => server.close(() => ok())) };
}

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>reel block</title><style>
body{margin:0;font:14px system-ui,sans-serif;background:#1e1e1e;color:#ddd;display:flex;height:100vh}
#left{width:38%;display:flex;flex-direction:column;padding:8px;box-sizing:border-box;gap:6px}
textarea{flex:1;background:#111;color:#ddd;border:1px solid #444;font:13px ui-monospace,monospace;padding:6px}
#right{flex:1;padding:8px;display:flex;flex-direction:column;gap:6px;overflow:auto}
img{display:block;border:1px solid #333} #shot{max-width:100%;max-height:52vh;width:auto;height:auto} #plan{cursor:crosshair;height:40vh;width:40vh}
#issues{color:#f88;white-space:pre-wrap} button{background:#2d5;border:0;padding:6px 12px;font-weight:600;cursor:pointer}
.dim{color:#888}
</style></head><body>
<div id="left"><div class="dim" id="file"></div><textarea id="text" spellcheck="false"></textarea>
<div><button id="save">Save</button> <span class="dim">Ctrl+S. Drag in the plan: a figure (nearest), the camera (red dot) or, with Shift, the look-at point.</span></div><div id="issues"></div></div>
<div id="right"><div><input type="range" id="t" min="0" max="0" step="0.05" value="0" style="width:60%"> <span id="tl" class="dim">t = 0s</span></div>
<img id="shot"><img id="plan" draggable="false"></div>
<script>
let dirty=false, mtime=0, meta=null, figs=[], state=null, drag=null;
const $=id=>document.getElementById(id);
$('text').oninput=()=>{dirty=true};
async function refresh(force){
  const s=await (await fetch('/state')).json(); state=s;
  if(force||(!dirty&&s.mtime!==mtime)){ if(!dirty) $('text').value=s.text; mtime=s.mtime; render(); }
  $('file').textContent=s.file; $('t').max=s.duration; $('issues').textContent=s.issues.join('\\n');
}
async function render(){
  const t=$('t').value; $('tl').textContent='t = '+t+'s'; const q='?t='+t+'&v='+Date.now();
  $('shot').src='/render'+q; $('plan').src='/render'+q+'&view=plan';
  const r=await fetch('/render'+q+'&view=meta'); meta=r.ok?await r.json():null;
}
$('t').oninput=render;
async function save(){ const r=await fetch('/save',{method:'POST',body:$('text').value}); const j=await r.json();
  $('issues').textContent=(j.issues||[]).join('\\n'); if(r.ok){dirty=false; await refresh(true);} }
$('save').onclick=save; document.onkeydown=e=>{ if((e.ctrlKey||e.metaKey)&&e.key==='s'){e.preventDefault();save();} };
function world(e){ const b=$('plan').getBoundingClientRect(); return {x:meta.cx+((e.clientX-b.left)/b.width-0.5)*meta.span, z:meta.cz+((e.clientY-b.top)/b.height-0.5)*meta.span}; }
$('plan').onmousedown=async e=>{ if(!meta||dirty) return; const w=world(e);
  let best={d:1e9};
  state.figures.forEach((f,i)=>{ const d=Math.hypot(f[0]-w.x,f[1]-w.z); if(d<best.d) best={d,target:i}; });
  if(state.camera){ const dc=Math.hypot(state.camera[0]-w.x,state.camera[1]-w.z); if(dc<best.d) best={d:dc,target:'camera'}; }
  drag={target:e.shiftKey?'lookAt':best.target}; };
document.onmouseup=async e=>{ if(!drag) return; const w=world(e); const t=drag.target; drag=null;
  const r=await fetch('/move',{method:'POST',body:JSON.stringify({target:t,x:w.x,z:w.z})}); const j=await r.json();
  $('issues').textContent=(j.issues||[]).join('\\n'); await refresh(true); };
refresh(true); setInterval(()=>refresh(false),1000);
</script></body></html>`;
