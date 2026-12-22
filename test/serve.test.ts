import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveBlocking } from '../src/blocking/serve.ts';

const YAML = `# the step test
camera: { position: [0, 1.6, 5], lookAt: [0, 1.5, 0] }
figures:
  - { character: vane, at: [0, -3] } # far back
`;

describe('reel block --serve', () => {
  it('serves the state and renders, moves a figure keeping comments, refuses an invalid save', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reel-serve-'));
    const file = join(dir, 's1.yaml');
    await writeFile(file, YAML);
    const srv = await serveBlocking(file, { width: 160, height: 90 });
    try {
      expect(await (await fetch(srv.url)).text()).toContain('<textarea');
      const st = (await (await fetch(srv.url + 'state')).json()) as { figures: number[][]; camera: number[]; issues: string[] };
      expect(st).toMatchObject({ figures: [[0, -3]], camera: [0, 5], issues: [] });
      const png = await fetch(srv.url + 'render?t=0&view=plan');
      expect(png.headers.get('content-type')).toBe('image/png');
      expect((await (await fetch(srv.url + 'render?view=meta')).json()) as object).toHaveProperty('span');
      expect((await fetch(srv.url + 'move', { method: 'POST', body: JSON.stringify({ target: 0, x: 1.02, z: -1.98 }) })).ok).toBe(true);
      const text = await readFile(file, 'utf8');
      expect(text).toContain('# the step test');
      expect(text).toContain('# far back');
      expect(text).toContain('at: [1, -2]');
      expect((await fetch(srv.url + 'move', { method: 'POST', body: JSON.stringify({ target: 'camera', x: 0.5, z: 4 }) })).ok).toBe(true);
      expect(await readFile(file, 'utf8')).toMatch(/position: \[0\.5, 1\.6, 4\]/);
      const bad = await fetch(srv.url + 'save', { method: 'POST', body: 'camera: { lookAt: [0, 1, 0] }' });
      expect(bad.status).toBe(400);
      expect(await readFile(file, 'utf8')).toContain('# far back');
    } finally {
      await srv.close();
    }
  });
});
