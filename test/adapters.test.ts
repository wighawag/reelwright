import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultRegistry } from '../src/adapters/index.ts';
import type { AdapterRequest, AnyAdapter, Capability, RunContext } from '../src/core/adapter.ts';
import { NanoBanana21, FlashTts38, OmniFlash11, OmniFlash12, OmniFlash12Talking, omniTalkingDurationS, omniTalkingPrompt } from '../src/adapters/google/adapters.ts';
import { SPEAKING_TALKING_ADAPTERS } from '../src/core/graph.ts';
import { pcmToWav } from '../src/adapters/google/gemini.ts';
import { Store } from '../src/core/store.ts';
import { Blocking } from '../src/blocking/schema.ts';

const img = { role: 'character-sheet-1', path: '', sha256: 'a'.repeat(64), mime: 'image/png' };
const SAMPLE: Record<Capability, AdapterRequest> = {
  image: { kind: 'image', prompt: 'p', negative: [], references: [img], aspect: '16:9', size: '2K', seed: 1 },
  tts: { kind: 'tts', text: 'Hello there, Commander.', voice: { mode: 'design', description: 'warm' }, direction: 'warm', seed: 1 },
  'video.talking': { kind: 'video.talking', prompt: 'p', image: img, audio: { ...img, mime: 'audio/wav' }, audioDurationS: 4, resolution: '720p', seed: 1 },
  'video.motion': { kind: 'video.motion', prompt: 'p', firstFrame: img, references: [], durationS: 3, resolution: '720p', aspect: '16:9', seed: 1 },
  music: { kind: 'music', prompt: 'p', durationS: 6, seed: 1 },
  llm: { kind: 'llm', system: 's', prompt: 'p', seed: 1 },
  frame: { kind: 'frame', video: { ...img, mime: 'video/mp4' }, offsetS: 0, tailS: 0.35, seed: 1 },
  crop: { kind: 'crop', image: img, rect: { x: 0.1, y: 0, w: 0.5, h: 0.5 }, seed: 1 },
  blocking: { kind: 'blocking', spec: Blocking.parse({ camera: { position: [0, 1.6, 5], lookAt: [0, 1.2, 0] }, figures: [{ at: [0, 0] }] }), width: 320, height: 180, seed: 1 },
};

describe('adapter interface conformance (every built-in adapter)', () => {
  for (const a of defaultRegistry().list() as AnyAdapter[]) {
    it(`${a.id} declares identity, licence, env and a pure, offline estimate`, () => {
      expect(a.id).toMatch(/^[a-z0-9-]+\/[a-z0-9.-]+$/);
      expect(a.version).toMatch(/\S/);
      expect(a.licence.termsUrl).toMatch(/^(https?:|about:)/);
      expect(a.licence.checked).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(['user', 'not-claimed', 'unclear']).toContain(a.licence.outputOwnership);
      for (const e of a.requiredEnv) expect(e).toMatch(/^[A-Z][A-Z0-9_]*$/);
      const req = SAMPLE[a.capability];
      const e1 = a.estimate(req as never);
      expect(e1).toEqual(a.estimate(req as never));
      expect(Number.isFinite(e1.usd) && e1.usd >= 0).toBe(true);
      expect(e1.basis).toMatch(/\S/);
    });
  }
  it('built-in adapters pass the clean licence policy, except the restricted tier, which declares its flags', () => {
    const restricted = new Set(['local/flux3-klein', 'local/ltx25-i2v', 'local/hyperflow-h3', 'local/hyperflow-h3-talking', 'byteplus/seedance-2.5']);
    for (const a of defaultRegistry().list()) {
      if (restricted.has(a.id)) expect(a.licence.flags.length).toBeGreaterThan(0);
      else expect(a.licence.flags).toEqual([]);
    }
  });
});

function ctx(store: Store, secrets: Record<string, string>, logs: string[]): RunContext {
  return {
    signal: new AbortController().signal,
    secret: (n) => {
      if (!secrets[n]) throw new Error('missing ' + n);
      return secrets[n]!;
    },
    log: { info: (m, d) => logs.push(m + JSON.stringify(d ?? {})), warn: (m, d) => logs.push(m + JSON.stringify(d ?? {})), debug: () => {} },
    tmpDir: tmpdir(),
    job: store.journal('k'),
    options: {},
    workers: {},
    memo: store.memo(),
  };
}

describe('Google adapters against a mocked API (no network, no spend)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const KEY = 'AIzaSy-test-secret-value-1234';

  it('nano banana sends references and seed, authenticates by header, and never leaks the key', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reel-ad-'));
    const ref = join(dir, 'ref.png');
    await writeFile(ref, 'PNGDATA');
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ id: 'i1', status: 'completed', model: 'gemini-nano-banana-2.1', steps: [{ type: 'model_output', content: [{ type: 'image', mime_type: 'image/png', data: Buffer.from('IMG').toString('base64') }] }], usage: { total_input_tokens: 1000, total_output_tokens: 1680 } }));
    });
    const logs: string[] = [];
    const store = new Store(dir);
    const res = await new NanoBanana21().run({ ...(SAMPLE.image as object), references: [{ ...img, path: ref }] } as never, ctx(store, { GEMINI_API_KEY: KEY }, logs));
    expect(new TextDecoder().decode(res.files[0]!.bytes)).toBe('IMG');
    expect(calls[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(calls[0]!.url).not.toContain(KEY);
    expect((calls[0]!.init.headers as Record<string, string>)['x-goog-api-key']).toBe(KEY);
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(body.model).toBe('gemini-nano-banana-2.1');
    expect(body.generation_config.seed).toBe(1);
    expect(body.response_format).toEqual({ type: 'image', mime_type: 'image/jpeg', aspect_ratio: '16:9', image_size: '2K' });
    expect(body.input[1]).toEqual({ type: 'image', mime_type: 'image/png', data: Buffer.from('PNGDATA').toString('base64') });
    expect(res.actualUsd).toBeCloseTo((1000 * 1.5 + 1680 * 30) / 1e6);
    expect(logs.join('\n')).not.toContain(KEY);
  });

  it('TTS designs a voice once, then reuses it; raw PCM is wrapped as WAV', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reel-ad-'));
    const store = new Store(dir);
    let voiceCreations = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/voices')) {
        voiceCreations++;
        return new Response(JSON.stringify({ name: 'voices/voice_abc' }));
      }
      const body = JSON.parse(init.body as string);
      expect(body.generation_config.speech_config).toEqual([{ voice: 'voice_abc' }]);
      expect(body.input[0].content[0].annotations[0]).toEqual({ type: 'speech_metadata', style: 'warm' });
      return new Response(JSON.stringify({ id: 't', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'audio', mime_type: 'audio/L16;rate=24000', data: Buffer.alloc(4800).toString('base64') }] }] }));
    });
    const tts = new FlashTts38();
    const c = ctx(store, { GEMINI_API_KEY: KEY }, []);
    // Two takes started together (as the engine does with --concurrency 2) must share one designed voice.
    const [r1, r2] = await Promise.all([tts.run(SAMPLE.tts as never, c), tts.run({ ...(SAMPLE.tts as object), seed: 2 } as never, c)]);
    await tts.run({ ...(SAMPLE.tts as object), text: 'Another line.' } as never, c);
    expect(voiceCreations).toBe(1);
    expect([r1.voiceId, r2.voiceId]).toEqual(['voice_abc', 'voice_abc']);
    expect(r1.files[0]!.ext).toBe('wav');
    expect(Buffer.from(r1.files[0]!.bytes).subarray(0, 4).toString()).toBe('RIFF');
  });

  it('long-running video jobs are journalled and resumed instead of re-submitted', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reel-ad-'));
    const ref = join(dir, 'f.png');
    await writeFile(ref, 'PNG');
    const store = new Store(dir);
    await store.journal('k').set('existing-job');
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      seen.push(`${init?.method ?? 'GET'} ${url}`);
      return new Response(JSON.stringify({ id: 'existing-job', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'video', mime_type: 'video/mp4', data: Buffer.from('MP4').toString('base64') }] }] }));
    });
    const r = await new OmniFlash11().run({ ...(SAMPLE['video.motion'] as object), firstFrame: { ...img, path: ref } } as never, ctx(store, { GEMINI_API_KEY: KEY }, []));
    expect(seen).toEqual(['GET https://generativelanguage.googleapis.com/v1beta/interactions/existing-job']);
    expect(new TextDecoder().decode(r.files[0]!.bytes)).toBe('MP4');
  });

  it('omni 1.2 motion asks for a whole-second duration on gemini-omni-1.2-flash and prices video and thinking tokens', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reel-ad-'));
    const ref = join(dir, 'f.png');
    await writeFile(ref, 'PNG');
    const store = new Store(dir);
    let body: Record<string, any> = {};
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      if (init?.body) body = JSON.parse(init.body as string);
      return new Response(JSON.stringify({ id: 'j', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'video', data: Buffer.from('MP4').toString('base64') }] }], usage: { total_input_tokens: 100, total_output_tokens: 17376, total_thought_tokens: 750 } }));
    });
    const r = await new OmniFlash12().run({ ...(SAMPLE['video.motion'] as object), durationS: 2.4, firstFrame: { ...img, path: ref } } as never, ctx(store, { GEMINI_API_KEY: KEY }, []));
    expect(body.model).toBe('gemini-omni-1.2-flash');
    expect(body.response_format).toEqual({ type: 'video', resolution: '720p', aspect_ratio: '16:9', duration: '3s' });
    expect(body.background).toBe(true);
    expect(r.actualUsd).toBeCloseTo((100 * 1.5 + 17376 * 12 + 750 * 9) / 1e6);
    // List price: about USD 0.07/s at 720p.
    expect(new OmniFlash12().estimate(SAMPLE['video.motion'] as never).usd).toBeCloseTo(3 * 0.0695 + 0.007, 2);
  });

  it('pcmToWav writes a valid header', () => {
    const w = Buffer.from(pcmToWav(new Uint8Array(100), 24000, 1));
    expect(w.length).toBe(144);
    expect(w.readUInt32LE(24)).toBe(24000);
    expect(w.subarray(8, 12).toString()).toBe('WAVE');
  });
});

describe('local/sdcpp-image (no GPU needed)', async () => {
  const { SdCppImage, sdcppSize } = await import('../src/adapters/local/sdcpp.ts');
  const base = { kind: 'image' as const, prompt: 'p', negative: [], aspect: '16:9' as const, size: '2K' as const, seed: 1 };
  it('sizes are multiples of 64 near the pixel budget', () => {
    const [w, h] = sdcppSize('16:9', 1.5);
    expect([w % 64, h % 64]).toEqual([0, 0]);
    expect(Math.abs((w * h) / 1.5e6 - 1)).toBeLessThan(0.08);
  });
  it('uses the text-to-image model without references and the edit model with them', () => {
    const a = new SdCppImage();
    expect(a.preset({ ...base, references: [] }, {})[0]).toBe('z-image-turbo');
    expect(a.preset({ ...base, references: [img] }, {})[0]).toBe('flux2-klein-4b');
    expect(() => a.preset({ ...base, references: [img] }, { edit: 'z-image-turbo' })).toThrow(/no reference images/);
    expect(() => a.preset({ ...base, references: [] }, { t2i: 'nope' })).toThrow(/unknown model/);
  });
  it('names references by position in the prompt', () => {
    expect(SdCppImage.prompt({ ...base, references: [img, { ...img, role: 'set-reference' }] })).toContain('image 1 is the character sheet 1; image 2 is the set reference');
    expect(SdCppImage.prompt({ ...base, references: [] })).toBe('p');
  });
});

describe('local/wan22-i2v (no GPU needed)', async () => {
  const { Wan22I2V } = await import('../src/adapters/local/sdcpp.ts');
  it('asks for 4n+1 frames covering the shot at 16 fps', () => {
    expect(Wan22I2V.frames(3)).toBe(49);
    expect(Wan22I2V.frames(5)).toBe(81);
    expect((Wan22I2V.frames(2.5) - 1) % 4).toBe(0);
  });
  it('sizes 480p and 720p frames in multiples of 16', () => {
    expect(Wan22I2V.size('480p', '16:9')).toEqual([848, 480]);
    expect(Wan22I2V.size('720p', '16:9')).toEqual([1280, 720]);
    expect(Wan22I2V.size('480p', '4:3')).toEqual([640, 480]);
  });
});

describe('local/wan22-vace-fun character LoRA option (no GPU needed)', async () => {
  const { Wan22VaceFun } = await import('../src/adapters/local/sdcpp.ts');
  const dir = '$HOME/image-models/wan-vace/wan22-vace-fun-a14b/loras';
  it('is off without the option', () => {
    expect(Wan22VaceFun.characterLora({ vaceStrength: 0.6 }, dir)).toBeUndefined();
  });
  it('names both experts of a relative pair, with the trigger and one strength', () => {
    const l = Wan22VaceFun.characterLora({ lora: { path: 'varrak/varrak_wan22_v1', strength: 0.8, trigger: ' vrk7q ' } }, dir)!;
    expect(l.tags).toBe('<lora:varrak/varrak_wan22_v1_low_noise:0.8><lora:|high_noise|varrak/varrak_wan22_v1_high_noise:0.8>');
    expect(l.files).toEqual([`${dir}/varrak/varrak_wan22_v1_low_noise.safetensors`, `${dir}/varrak/varrak_wan22_v1_high_noise.safetensors`]);
    expect(l.trigger).toBe('vrk7q');
    expect(l.name).toBe('varrak_wan22_v1');
  });
  it('takes an absolute path or a file name, and can leave the high-noise expert out', () => {
    const l = Wan22VaceFun.characterLora({ lora: { path: '/srv/loras/v_low_noise.safetensors', highNoiseStrength: 0 } }, dir)!;
    expect(l.tags).toBe('<lora:/srv/loras/v_low_noise:1>');
    expect(l.files).toEqual(['/srv/loras/v_low_noise.safetensors']);
  });
  it('refuses paths sd.cpp or the shell would misread', () => {
    expect(() => Wan22VaceFun.characterLora({ lora: { path: 'C:/x' } }, dir)).toThrow(/plain path/);
    expect(() => Wan22VaceFun.characterLora({ lora: { path: 'a b' } }, dir)).toThrow(/plain path/);
    expect(() => Wan22VaceFun.characterLora({ lora: 'x' }, dir)).toThrow(/must be \{ path/);
    expect(() => Wan22VaceFun.characterLora({ lora: { path: 'x', strength: 'high' } }, dir)).toThrow(/numbers/);
  });
});

describe('local audio adapters (no GPU needed)', async () => {
  const { Qwen3Tts } = await import('../src/adapters/local/audio.ts');
  const tts = { kind: 'tts' as const, text: 'Hello.', voice: { mode: 'design' as const, description: 'a warm baritone', gender: 'male' }, direction: 'grave', seed: 1 };
  it('maps language codes to Qwen3-TTS language names', () => {
    expect(Qwen3Tts.language('en-GB')).toBe('English');
    expect(Qwen3Tts.language('fr-FR')).toBe('French');
    expect(Qwen3Tts.language(undefined)).toBe('English');
  });
  it('builds the voice instruction from gender and description, adding direction only per line', () => {
    expect(Qwen3Tts.instruct(tts, false)).toBe('Male voice. a warm baritone');
    expect(Qwen3Tts.instruct(tts, true)).toBe('Male voice. a warm baritone. Delivery: grave');
  });
});

describe('restricted tier (no GPU needed)', async () => {
  const { Flux3Klein, Ltx25I2V } = await import('../src/adapters/local/sdcpp.ts');
  it('flux3-klein uses the FLUX.3 preset with or without references', () => {
    const base = { kind: 'image' as const, prompt: 'p', negative: [], aspect: '16:9' as const, size: '2K' as const, seed: 1 };
    expect(new Flux3Klein().preset({ ...base, references: [] }, {})[0]).toBe('flux3-klein');
    expect(new Flux3Klein().preset({ ...base, references: [img] }, {})[0]).toBe('flux3-klein');
  });
  it('ltx25 asks for 8n+1 frames at 24 fps and 32-aligned sizes', () => {
    expect(Ltx25I2V.frames(3)).toBe(73);
    expect((Ltx25I2V.frames(4.2) - 1) % 8).toBe(0);
    expect(Ltx25I2V.size('480p', '16:9')).toEqual([864, 480]);
  });
});

describe('MiniMax H3 tier (no GPU needed)', async () => {
  const { h3Frames, h3Size, HyperFlowH3Talking } = await import('../src/adapters/local/sdcpp.ts');
  it('uses the 17k+5 frame grid at 24 fps and 32-aligned sizes', () => {
    expect(h3Frames(3)).toBe(73);
    expect((h3Frames(6.4) - 5) % 17).toBe(0);
    expect(h3Frames(6.4) / 24).toBeGreaterThanOrEqual(6.4);
    expect(h3Size('480p', '16:9')).toEqual([864, 480]);
    expect(h3Size('768p', '16:9')).toEqual([1376, 768]);
  });
  it('quotes the line in the talking prompt', () => {
    const req = { kind: 'video.talking' as const, prompt: 'A man.', image: img, audio: img, audioDurationS: 5, resolution: '480p' as const, text: 'Stand at ease.', seed: 1 };
    expect(HyperFlowH3Talking.prompt(req)).toContain('"Stand at ease."');
  });
});

describe('Omni 1.2 talking (pure helpers)', () => {
  it('asks for a clip a little longer than the line, in whole seconds from 3 to 15', () => {
    expect(omniTalkingDurationS(1)).toBe(3);
    expect(omniTalkingDurationS(4.2)).toBe(6);
    expect(omniTalkingDurationS(6.8)).toBe(9);
    expect(omniTalkingDurationS(20)).toBe(15);
    for (const s of [2, 3.3, 5, 7.9, 11]) expect(omniTalkingDurationS(s)).toBeGreaterThan(s);
  });
  it('quotes the line and states the voice; speaks itself with the voice description in the request', () => {
    const p = omniTalkingPrompt({ prompt: 'A man in a war room.', text: 'Stand at ease.', voice: 'a warm baritone', audioDurationS: 3.6 });
    expect(p).toContain('"Stand at ease."');
    expect(p).toContain('Voice: a warm baritone.');
    expect(p).toContain('about 4 seconds');
    expect(p.startsWith('The image is the exact opening frame')).toBe(true);
    expect(omniTalkingPrompt({ prompt: 'x', text: 'y', audioDurationS: 3 })).not.toContain('Voice:');
    expect(SPEAKING_TALKING_ADAPTERS.get(new OmniFlash12Talking().id)).toEqual({ voice: true });
    expect(SPEAKING_TALKING_ADAPTERS.get('local/hyperflow-h3-talking')).toEqual({ voice: false });
  });
  it('estimates from the clip length it will ask for, at 360p for a 480p request', () => {
    const t = new OmniFlash12Talking();
    const req = SAMPLE['video.talking'] as never;
    expect(t.estimate(req).usd).toBeCloseTo(6 * 5792 * 12e-6 + 0.007, 3);
    expect(t.estimate({ ...(req as object), resolution: '480p' } as never).basis).toContain('360p');
  });
});
