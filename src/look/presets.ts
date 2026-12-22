import { invalid } from '../core/errors.ts';

/**
 * Deterministic "looks": FFmpeg video filter chains applied at assembly (ADR 0005).
 * Each preset has a version that is part of the rough-cut key.
 */
export interface LookContext {
  width: number;
  height: number;
  fps: number;
  seed: number;
}

type Params = Record<string, number | string | boolean>;

interface Preset {
  version: string;
  describe: string;
  params: Record<string, { default: number | string; doc: string }>;
  build(p: Params, ctx: LookContext): string[];
}

const num = (p: Params, k: string, d: number, min = 0, max = 1) => {
  const v = p[k];
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : d;
  if (!Number.isFinite(n)) throw invalid(`look param '${k}' must be a number`);
  return Math.min(max, Math.max(min, n));
};
const f = (n: number) => (Math.round(n * 1000) / 1000).toString();

/** Fit to the frame, optionally narrowing to 4:3 with black pillars. */
function framing(aspect: string, ctx: LookContext, inner: string[]): string[] {
  const { width: W, height: H } = ctx;
  if (aspect === '4:3-pillarbox') {
    const w43 = Math.round((H * 4) / 3 / 2) * 2;
    return [`scale=${w43}:${H}:force_original_aspect_ratio=increase`, `crop=${w43}:${H}`, ...inner, `pad=${W}:${H}:(ow-iw)/2:0:black`];
  }
  return [`scale=${W}:${H}:force_original_aspect_ratio=increase`, `crop=${W}:${H}`, ...inner];
}

export const PRESETS: Record<string, Preset> = {
  clean: {
    version: 'clean@1',
    describe: 'No treatment; fit to the delivery frame.',
    params: {},
    build: (_p, ctx) => [...framing('full', ctx, []), `fps=${ctx.fps}`, 'format=yuv420p'],
  },

  'fmv-1995': {
    version: 'fmv-1995@1',
    describe: 'Mid-1990s PC FMV off Betacam/VHS: soft horizontal resolution, chroma bleed, light grain, slightly lifted colour, optional 4:3 pillarbox.',
    params: {
      grain: { default: 0.25, doc: '0..1 luma/chroma noise strength' },
      chromaBleed: { default: 0.4, doc: '0..1 horizontal chroma offset' },
      softness: { default: 0.3, doc: '0..1 horizontal resolution loss and blur' },
      saturation: { default: 1.12, doc: 'colour saturation multiplier (0.5..1.6)' },
      aspect: { default: '4:3-pillarbox', doc: "'4:3-pillarbox' or 'full'" },
    },
    build(p, ctx) {
      const grain = num(p, 'grain', 0.25);
      const bleed = Math.round(num(p, 'chromaBleed', 0.4) * 4);
      const soft = num(p, 'softness', 0.3);
      const sat = num(p, 'saturation', 1.12, 0.5, 1.6);
      const hScale = 1 - soft * 0.55; // VHS-like horizontal resolution
      const inner = [
        `scale=trunc(iw*${f(hScale)}/2)*2:ih:flags=bilinear`,
        `scale=trunc(iw/${f(hScale)}/2)*2:ih:flags=bicubic`,
        ...(soft > 0 ? [`gblur=sigma=${f(0.3 + soft * 0.9)}:sigmaV=${f(0.2 + soft * 0.3)}`] : []),
        ...(bleed > 0 ? [`chromashift=cbh=${bleed}:crh=-${bleed}`] : []),
        `eq=saturation=${f(sat)}:contrast=1.04:gamma=1.03`,
        ...(grain > 0 ? [`noise=alls=${Math.round(grain * 28)}:allf=t+u:all_seed=${ctx.seed % 2147483647}`] : []),
      ];
      return [...framing(String(p.aspect ?? '4:3-pillarbox'), ctx, inner), `fps=${ctx.fps}`, 'format=yuv420p'];
    },
  },

  'found-footage': {
    version: 'found-footage@1',
    describe: 'Intercepted, damaged field footage: handheld shake, heavy grain, crushed and desaturated colour, brightness flicker, tear bands and vertical scratches.',
    params: {
      shake: { default: 0.6, doc: '0..1 handheld shake amplitude' },
      grain: { default: 0.8, doc: '0..1 noise strength' },
      crush: { default: 0.6, doc: '0..1 contrast crush' },
      desaturate: { default: 0.5, doc: '0..1 colour loss' },
      flicker: { default: 0.5, doc: '0..1 exposure flicker' },
      dropouts: { default: 0.4, doc: '0..1 frequency of horizontal tear bands' },
      scratches: { default: 0.5, doc: '0..1 frequency of vertical scratches' },
    },
    build(p, ctx) {
      const { width: W, height: H, seed } = ctx;
      const shake = num(p, 'shake', 0.6);
      const grain = num(p, 'grain', 0.8);
      const crush = num(p, 'crush', 0.6);
      const desat = num(p, 'desaturate', 0.5);
      const flick = num(p, 'flicker', 0.5);
      const drop = num(p, 'dropouts', 0.4);
      const scr = num(p, 'scratches', 0.5);
      const zoom = 1 - 0.09 * shake;
      const ph = (seed % 997) / 97; // phase offset per clip, deterministic
      const chain = [`scale=${W}:${H}:force_original_aspect_ratio=increase`, `crop=${W}:${H}`];
      if (shake > 0) {
        chain.push(
          `crop=w=trunc(iw*${f(zoom)}/2)*2:h=trunc(ih*${f(zoom)}/2)*2:` +
            `x='(iw-ow)/2*(1+0.55*sin(t*7.3+${f(ph)})+0.3*sin(t*13.1+${f(ph * 2)}))':` +
            `y='(ih-oh)/2*(1+0.55*cos(t*5.9+${f(ph)})+0.3*sin(t*11.7+${f(ph * 3)}))'`,
          `scale=${W}:${H}`,
        );
      }
      chain.push(`eq=contrast=${f(1 + 0.45 * crush)}:brightness='${f(-0.03 * crush)}+${f(0.045 * flick)}*sin(t*23+${f(ph)})*sin(t*3.1)':saturation=${f(1 - 0.75 * desat)}:eval=frame`);
      if (grain > 0) chain.push(`noise=alls=${Math.round(10 + grain * 40)}:allf=t+u:all_seed=${seed % 2147483647}`);
      chain.push(`vignette=PI/${f(5 - 1.5 * crush)}`);
      if (drop > 0) {
        const period = Math.max(11, Math.round(97 - drop * 70));
        chain.push(`drawbox=x=0:y=ih*0.${(seed % 7) + 2}:w=iw:h=ih*0.06:color=white@0.35:t=fill:enable='lt(mod(n*7919+${seed % 1000},${period}),2)'`);
        chain.push(`drawbox=x=0:y=ih*0.${(seed % 5) + 5}:w=iw:h=ih*0.03:color=black@0.6:t=fill:enable='lt(mod(n*104729+${seed % 997},${period + 13}),2)'`);
      }
      if (scr > 0) {
        const count = 1 + Math.round(scr * 3);
        for (let i = 0; i < count; i++) {
          const x = ((seed * (i + 3) * 2654435761) >>> 0) % W;
          chain.push(`drawbox=x=${x}:y=0:w=2:h=ih:color=white@0.45:t=fill:enable='lt(mod(n*${31 + i * 17}+${i * 5},${Math.round(40 - scr * 25)}),${3 + i})'`);
        }
      }
      chain.push(`fps=${ctx.fps}`, 'format=yuv420p');
      return chain;
    },
  },
};

export function lookFilters(preset: string, params: Params, ctx: LookContext): { version: string; filters: string[] } {
  const p = PRESETS[preset];
  if (!p) throw invalid(`unknown look preset '${preset}' (available: ${Object.keys(PRESETS).join(', ')})`);
  return { version: p.version, filters: p.build(params, ctx) };
}
