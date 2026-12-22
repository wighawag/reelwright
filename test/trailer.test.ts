import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hasFfmpeg } from '../src/media/ffmpeg.ts';

const ffmpegOk = await hasFfmpeg();
const tool = resolve(import.meta.dirname, '../tools/trailer.mjs');
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reel-trailer-'));
  writeFileSync(
    join(dir, 'teaser.yaml'),
    `id: teaser
size: 320x180
clips:
  - { id: title, card: "EVERY STORY: 100%", sub: "starts here", dur: 0.5 }
  - { id: s1, video: "intro/video:s1", dur: 0.5, audio: 0, note: "not made yet" }
audio:
  - { node: "intro/music", at: 0 }
`,
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const run = (...args: string[]) => spawnSync(process.execPath, [tool, 'teaser.yaml', ...args], { cwd: dir, encoding: 'utf8' });

describe('tools/trailer.mjs', () => {
  it.skipIf(!ffmpegOk)('--animatic cuts a film whose takes do not exist yet, with standard colour tags', () => {
    const r = run('--animatic');
    expect(r.stderr).toContain('no audio yet for intro/music');
    expect(r.status).toBe(0);
    const out = join(dir, 'dist/trailer-teaser/teaser.animatic.mp4');
    const probe = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'stream=color_range,color_space,nb_frames', '-of', 'default=nw=1', out]).toString();
    expect(probe).toContain('color_range=tv');
    expect(probe).toContain('color_space=bt709');
    expect(probe).toContain('nb_frames=24');
  });

  it('without --animatic, refuses a project with no picks', () => {
    const r = run();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('run this from the project root');
    expect(existsSync(join(dir, 'dist/trailer-teaser/teaser.mp4'))).toBe(false);
  });
});
