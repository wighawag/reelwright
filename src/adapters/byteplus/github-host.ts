import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { InputFile, RunContext } from '../../core/adapter.ts';
import { ReelError } from '../../core/errors.ts';

/**
 * Publish a file in a public GitHub repository and return its raw URL, for providers that only take media by URL
 * (Seedance reference videos). Content-addressed (`clips/<sha256>.<ext>`), so a file is uploaded once. Only send
 * files that may be public: reelwright uses it for blocking clips (grey mannequins), never for cast or set images.
 * The token comes from GH_TOKEN or GITHUB_TOKEN, else `gh auth token`; it is never logged.
 */
export async function publishOnGitHub(ctx: RunContext, file: InputFile, repo: string, branch = 'main'): Promise<string> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new ReelError('invalidInput', `mediaRepo must be 'owner/name', got '${repo}'`);
  const token = await githubToken();
  const ext = file.mime === 'video/mp4' ? 'mp4' : (file.path.split('.').pop() ?? 'bin');
  const path = `clips/${file.sha256}.${ext}`;
  const api = `https://api.github.com/repos/${repo}/contents/${path}`;
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  const head = await fetch(`${api}?ref=${branch}`, { headers, signal: ctx.signal });
  if (head.status === 404) {
    const body = { message: `reelwright: ${path}`, content: (await readFile(file.path)).toString('base64'), branch };
    const put = await fetch(api, { method: 'PUT', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctx.signal });
    if (!put.ok && put.status !== 422) throw new ReelError('providerFailure', `GitHub upload to ${repo}/${path} failed: ${put.status} ${(await put.text()).slice(0, 300)}`);
    ctx.log.info(`published ${path} in ${repo}`);
  } else if (!head.ok) throw new ReelError('providerFailure', `GitHub ${repo}: ${head.status} ${(await head.text()).slice(0, 300)}`);
  const url = `https://raw.githubusercontent.com/${repo}/${branch}/${path}`;
  // The raw CDN can lag a fresh commit by a few seconds.
  for (let i = 0; i < 30; i++) {
    const r = await fetch(url, { method: 'HEAD', signal: ctx.signal });
    if (r.ok) return url;
    await new Promise((res) => setTimeout(res, 2000));
  }
  throw new ReelError('providerFailure', `${url} is not reachable a minute after upload (is ${repo} public?)`);
}

async function githubToken(): Promise<string> {
  const env = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (env) return env;
  try {
    const { stdout } = await promisify(execFile)('gh', ['auth', 'token'], { timeout: 10000 });
    if (stdout.trim()) return stdout.trim();
  } catch {
    // fall through
  }
  throw new ReelError('invalidInput', 'publishing a clip needs GH_TOKEN or GITHUB_TOKEN, or a logged-in gh CLI');
}
