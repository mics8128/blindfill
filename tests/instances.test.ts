import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, type Browser } from 'playwright-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { attach, loadSession, saveSession, type SessionFile } from '../src/actuators/web/session.js';
import { attachSettings } from '../src/config.js';
import { startSites } from './helpers/sites.js';

const cfg = {
  web: {
    endpointFile: '/run/default.json',
    browser: 'chromium-cdp',
    instances: {
      work: { endpointFile: '/run/work.json' },
      ff: { endpoint: 'ws://127.0.0.1:5/t', browser: 'firefox-connect' },
    },
  },
};

describe('browser instances: settings', () => {
  afterEach(() => {
    delete process.env.BLINDFILL_INSTANCE;
    delete process.env.BLINDFILL_ENDPOINT_FILE;
  });

  it('no instance: the default settings, unchanged', () => {
    process.env.BLINDFILL_ENDPOINT_FILE = '/env.json';
    expect(attachSettings(cfg).endpointFile).toBe('/env.json');
    delete process.env.BLINDFILL_ENDPOINT_FILE;
    const d = attachSettings(cfg);
    expect(d.instance).toBeUndefined();
    expect(d.endpointFile).toBe('/run/default.json');
  });

  it('flag or BLINDFILL_INSTANCE selects web.instances.<name> only', () => {
    process.env.BLINDFILL_ENDPOINT_FILE = '/env.json'; // the default browser's override does not leak in
    expect(attachSettings(cfg, { instance: 'work' })).toMatchObject({
      instance: 'work',
      endpoint: undefined,
      endpointFile: '/run/work.json',
      browser: 'chromium-cdp',
    });
    process.env.BLINDFILL_INSTANCE = 'ff';
    expect(attachSettings(cfg)).toMatchObject({
      instance: 'ff',
      endpoint: 'ws://127.0.0.1:5/t',
      endpointFile: undefined,
      browser: 'firefox-connect',
    });
    expect(attachSettings(cfg, { instance: 'work' }).instance).toBe('work'); // flag beats env
  });

  it('unknown, invalid or conflicting instance is an error, never the default browser', () => {
    expect(() => attachSettings(cfg, { instance: 'home' })).toThrow(/unknown browser instance "home"/);
    expect(() => attachSettings({}, { instance: 'work' })).toThrow(/unknown browser instance/);
    expect(() => attachSettings(cfg, { instance: 'constructor' })).toThrow(/unknown browser instance/);
    expect(() => attachSettings(cfg, { instance: '../x' })).toThrow(/instance names/);
    expect(() => attachSettings(cfg, { instance: 'work', endpointFile: '/x.json' })).toThrow(
      /cannot be combined/,
    );
  });
});

describe('browser instances: session state', () => {
  let dir: string;
  const session = (locked: boolean, instance?: string): SessionFile => ({
    cdp: 'http://127.0.0.1:9222',
    owned: false,
    instance,
    policy: { locked, filled: locked ? ['o|password'] : [] },
  });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bf-inst-'));
    process.env.BLINDFILL_STATE_DIR = join(dir, 'state');
  });
  afterEach(() => {
    delete process.env.BLINDFILL_STATE_DIR;
    rmSync(dir, { recursive: true, force: true });
  });

  it('each instance keeps its own post-fill lock', () => {
    saveSession(session(true, 'work'));
    saveSession(session(false));
    expect(loadSession('work')?.policy.locked).toBe(true);
    expect(loadSession()?.policy.locked).toBe(false);
    saveSession(session(true));
    saveSession(session(false, 'work'));
    expect(loadSession()?.policy.locked).toBe(true);
    expect(loadSession('work')?.policy).toMatchObject({ locked: true, filled: ['o|password'] });
  });

  it('a missing instance endpoint file is an error even with a saved default session', async () => {
    saveSession(session(false));
    const opts = attachSettings(
      { web: { instances: { work: { endpointFile: join(dir, 'missing.json') } } } },
      { instance: 'work' },
    );
    await expect(attach(opts)).rejects.toThrow(/endpoint file is missing/);
  });
});

describe('browser instances: CLI against two running browsers', () => {
  let dir: string;
  let sites: Awaited<ReturnType<typeof startSites>>;
  let def: Browser;
  let work: Browser;
  const freePort = () =>
    new Promise<number>((res) => {
      const s = createServer().listen(0, () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => res(p));
      });
    });
  async function browserAt(host: string, file: string): Promise<Browser> {
    const port = await freePort();
    const b = await chromium.launch({ headless: true, args: [`--remote-debugging-port=${port}`] });
    await (await (await b.newContext()).newPage()).goto(`http://${host}:${sites.port}/simple`);
    writeFileSync(file, JSON.stringify({ endpoint: `http://127.0.0.1:${port}` }), { mode: 0o600 });
    return b;
  }
  const run = (args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number; text: string }>((res) =>
      execFile(
        process.execPath,
        ['--import', 'tsx', 'src/cli.ts', ...args],
        {
          env: {
            ...process.env,
            BLINDFILL_CONFIG: join(dir, 'config.json'),
            BLINDFILL_STATE_DIR: join(dir, 'state'),
            ...env,
          },
          cwd: resolve('.'),
        },
        (e, stdout, stderr) =>
          res({ code: e ? ((e as { code?: number }).code ?? 1) : 0, text: stdout + stderr }),
      ),
    );

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'bf-inst-cli-'));
    sites = await startSites();
    def = await browserAt('good.localhost', join(dir, 'default.json'));
    work = await browserAt('evil.localhost', join(dir, 'work.json'));
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        backend: 'bw',
        web: {
          endpointFile: join(dir, 'default.json'),
          instances: { work: { endpointFile: join(dir, 'work.json') } },
        },
      }),
    );
  }, 60_000);
  afterAll(async () => {
    await def?.close();
    await work?.close();
    await sites?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('--instance and BLINDFILL_INSTANCE use that browser; without them the default one', async () => {
    const d = await run(['page', 'list']);
    expect(d.code).toBe(0);
    expect(d.text).toContain('good.localhost');
    expect(d.text).not.toContain('evil.localhost');
    for (const w of [
      await run(['page', 'list', '--instance', 'work']),
      await run(['page', 'list'], { BLINDFILL_INSTANCE: 'work' }),
    ]) {
      expect(w.code).toBe(0);
      expect(w.text).toContain('evil.localhost');
      expect(w.text).not.toContain('good.localhost');
    }
  }, 60_000);

  it('instance browser not running: error, no fallback to the running default browser', async () => {
    const unknown = await run(['page', 'list', '--instance', 'other']);
    expect(unknown.code).not.toBe(0);
    expect(unknown.text).toContain('unknown browser instance');
    await work.close();
    const down = await run(['page', 'list', '--instance', 'work']);
    expect(down.code).not.toBe(0);
    expect(down.text).not.toContain('good.localhost');
    rmSync(join(dir, 'work.json'));
    const gone = await run(['page', 'list', '--instance', 'work']);
    expect(gone.code).not.toBe(0);
    expect(gone.text).toContain('endpoint file is missing');
    expect(gone.text).not.toContain('good.localhost');
    expect((await run(['page', 'list'])).text).toContain('good.localhost');
  }, 60_000);
});
