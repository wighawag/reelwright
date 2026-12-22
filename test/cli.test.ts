import { describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { hasFfmpeg } from '../src/media/ffmpeg.ts';
import { writeProject } from './helpers.ts';

const MAIN = resolve(import.meta.dirname, '../src/cli/main.ts');

function reel(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((res) => {
    execFile(process.execPath, [MAIN, ...args], { cwd, env: { ...process.env, REELWRIGHT_CACHE: '' } }, (err, stdout, stderr) => {
      res({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
}

const ffmpegOk = await hasFfmpeg();

describe('CLI contract', () => {
  it('reel llms documents every command, exit code and file', async () => {
    const r = await reel(tmpdir(), ['llms']);
    expect(r.code).toBe(0);
    for (const c of ['init', 'validate', 'draft', 'plan', 'generate', 'review', 'pick', 'assemble', 'export', 'rehearse', 'status', 'ledger', 'adapters']) expect(r.stdout).toContain(`reel ${c}`);
    for (const code of ['0 ok', '2 invalid input', '3 budget exceeded', '4 awaiting review', '5 provider', '6 licence']) expect(r.stdout).toContain(code);
  });

  it('errors are one JSON document with a typed code and a matching exit status', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reel-cli-'));
    const r = await reel(dir, ['validate', '--json']);
    expect(r.code).toBe(2);
    const j = JSON.parse(r.stdout);
    expect(j).toMatchObject({ ok: false, error: { code: 'invalidInput', exitCode: 2 } });
  });

  it('validation errors list every issue with file and path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reel-cli-'));
    await reel(dir, ['init', '.']);
    await writeFile(join(dir, 'scenes/intro/scene.yaml'), 'id: intro\nstyle: nope\nshots: []\n');
    const r = await reel(dir, ['validate', '--json']);
    expect(r.code).toBe(2);
    const issues = JSON.parse(r.stdout).error.issues;
    expect(issues.some((i: { file: string; path: string }) => i.file === 'scenes/intro/scene.yaml' && i.path === 'shots')).toBe(true);
  });

  it.skipIf(!ffmpegOk)('generate stops at a gate with exit 4, auto-pick runs through, and a second run spends nothing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reel-cli-'));
    expect((await reel(dir, ['init', '.'])).code).toBe(0);
    const g1 = await reel(dir, ['generate', 'all', '--json']);
    expect(g1.code).toBe(4);
    expect(JSON.parse(g1.stdout).report.blocked.length).toBeGreaterThan(0);
    const g2 = await reel(dir, ['generate', 'all', '--auto-pick', '--json']);
    expect(g2.code).toBe(0);
    const g3 = JSON.parse((await reel(dir, ['generate', 'all', '--auto-pick', '--json'])).stdout);
    expect(g3.report.totals.generated).toBe(0);
    const st = JSON.parse((await reel(dir, ['status', '--json'])).stdout);
    expect(st.needsPick).toEqual([]);
    expect((await reel(dir, ['export', 'intro'])).code).toBe(4);
    expect((await reel(dir, ['pick', 'intro/roughcut', '0'])).code).toBe(0);
    const ex = await reel(dir, ['export', 'intro', '--json']);
    expect(ex.code).toBe(0);
    expect(JSON.parse(ex.stdout).clip.sources).toHaveLength(2);
  });

  it.skipIf(!ffmpegOk)('rehearse runs the whole project offline in a copy, leaving the real project untouched', async () => {
    const root = await writeProject({ config: { adapters: { image: 'google/nano-banana-2.1', 'video.talking': 'local/longcat-avatar-1.5', 'video.motion': 'google/omni-flash-1.1', tts: 'google/flash-tts-3.8', music: 'google/lyria' } } });
    const before = await readdir(root);
    const r = await reel(root, ['rehearse', '--portable', '--json']);
    expect(r.code, r.stderr).toBe(0);
    const j = JSON.parse(r.stdout);
    expect((await readdir(root)).sort()).toEqual([...before, '.reelwright'].sort());
    expect(await readdir(join(root, '.reelwright'))).toEqual(['rehearsal']);
    expect(j.scenes[0].exports.webm).toMatch(/rehearsal\/dist\/briefing\/briefing\.webm$/);
    await stat(j.scenes[0].exports.webm);
    await stat(j.index);
    const takes = await readFile(j.scenes[0].pages[2], 'utf8');
    expect(takes).toContain('src="data:video/');
    expect(takes).not.toContain('cache/objects');

    const other = await mkdtemp(join(tmpdir(), 'reel-other-'));
    await writeFile(join(other, 'keep.txt'), 'x');
    const refused = await reel(root, ['rehearse', '--dir', other, '--json']);
    expect(refused.code).toBe(2);
    expect(await readdir(other)).toEqual(['keep.txt']);
  });
});
