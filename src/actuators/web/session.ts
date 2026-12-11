import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';
import { stateDir } from '../../core/audit.js';
import { SessionPolicy } from '../../core/policy.js';
import { mkdirPrivate, windowsPathsPrivate } from '../../core/acl.js';
import { BlindfillError } from '../../core/types.js';
import { WebActuator } from './web.js';
import { getProvider, inferProviderId } from './providers/registry.js';
import { assertLoopbackEndpoint, redactEndpoint, resolveEndpoint } from './providers/util.js';
import { parseEgoEndpoint } from './providers/ego-cli.js';

export interface SessionFile {
  /** Chromium CDP endpoint, or (for attached non-CDP browsers) the same endpoint string. Never printed raw. */
  cdp: string;
  /** provider id, default chromium-cdp (sessions written by older versions have none) */
  browser?: string;
  /** alternative to `cdp`: re-read from this JSON file on every connect */
  endpointFile?: string;
  playwrightModule?: string;
  /** visible browser (known only for sessions blindfill started) */
  headless?: boolean;
  owned: boolean;
  pid?: number;
  userDataDir?: string;
  /** named browser instance (web.instances); its session state lives in its own file */
  instance?: string;
  policy: { locked: boolean; filled: string[]; paused?: { reason: string; since: string } | null };
}

/** session.json for the default browser, session-<instance>.json for a named one (names are [a-z0-9-]). */
const file = (instance?: string) => join(stateDir(), instance ? `session-${instance}.json` : 'session.json');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The state dir holds the lock state: a real directory private to this user (0700, or an owner-only ACL on Windows). */
function assertPrivateDir(dir: string): void {
  const st = lstatSync(dir);
  const ok =
    process.platform === 'win32'
      ? st.isDirectory() && windowsPathsPrivate([dir])
      : st.isDirectory() && st.uid === process.getuid?.() && (st.mode & 0o077) === 0;
  if (!ok)
    throw new BlindfillError(
      'POLICY',
      'the blindfill state directory must be a directory (not a symlink) private to you (mode 0700; on Windows only you, SYSTEM and Administrators in its ACL)',
    );
}

function readSession(instance?: string): SessionFile | null {
  try {
    return JSON.parse(readFileSync(file(instance), 'utf8')) as SessionFile;
  } catch {
    return null;
  }
}

export function loadSession(instance?: string): SessionFile | null {
  if (existsSync(stateDir())) assertPrivateDir(stateDir());
  return readSession(instance);
}

/** Exclusive lock file around read-merge-write; the critical section is a few milliseconds. */
function withLock<T>(dir: string, fn: () => T): T {
  const lock = join(dir, 'session.lock');
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx', 0o600));
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      // shortcut: a lock older than 10 s is taken as left by a crashed process; use flock if that ever misfires
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { force: true });
      } catch {
        /* released meanwhile */
      }
      if (Date.now() > deadline)
        throw new BlindfillError('ACTUATOR', 'session state is locked by another blindfill process');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lock, { force: true });
  }
}

/**
 * Atomic (temp file + rename, 0600) and locked. For the same browser endpoint, `locked` and `filled` only
 * grow: a process holding a stale snapshot cannot clear another process's lock or one-shot record.
 * Only `session stop` (which deletes the file) resets them.
 */
export function saveSession(s: SessionFile): void {
  const dir = stateDir();
  mkdirPrivate(dir);
  assertPrivateDir(dir);
  withLock(dir, () => {
    const cur = readSession(s.instance);
    const same =
      cur &&
      cur.cdp === s.cdp &&
      cur.endpointFile === s.endpointFile &&
      (cur.browser ?? 'chromium-cdp') === (s.browser ?? 'chromium-cdp');
    const policy = same
      ? {
          ...s.policy,
          locked: !!cur.policy?.locked || s.policy.locked,
          filled: [...new Set([...(cur.policy?.filled ?? []), ...s.policy.filled])],
        }
      : s.policy;
    const tmp = join(dir, `.session.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      writeFileSync(tmp, JSON.stringify({ ...s, policy }), { mode: 0o600, flag: 'wx' });
      renameSync(tmp, file(s.instance));
    } finally {
      rmSync(tmp, { force: true });
    }
  });
}

/** Start a persistent Chromium (Playwright's bundled one) with a loopback-only debugging port. */
export async function startSession(
  opts: { headless?: boolean; executablePath?: string } = {},
): Promise<SessionFile> {
  const existing = loadSession();
  if (existing?.owned && existing.pid && alive(existing.pid))
    throw new BlindfillError('POLICY', 'a session is already running; run `blindfill session stop` first');
  const exe = opts.executablePath ?? process.env.BLINDFILL_CHROMIUM ?? chromium.executablePath();
  if (!existsSync(exe))
    throw new BlindfillError('ACTUATOR', 'Chromium not found. Run: npx playwright-core install chromium');
  const dir = mkdtempSync(join(tmpdir(), 'blindfill-profile-'));
  const args = [
    '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${dir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    // throwaway profile; without this macOS Chromium blocks on the login keychain (Playwright passes it too)
    '--use-mock-keychain',
    ...((opts.headless ?? true) ? ['--headless=new'] : []),
    ...(process.env.BLINDFILL_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
    'about:blank',
  ];
  // Chromium's own stderr is the only place the launch failure reason appears
  const errFd = openSync(join(dir, 'chromium-stderr.log'), 'w', 0o600);
  const child = spawn(exe, args, { detached: true, stdio: ['ignore', 'ignore', errFd] });
  closeSync(errFd);
  child.unref();
  let port = 0;
  for (let i = 0; i < 100 && !port; i++) {
    await sleep(150);
    try {
      port = Number(readFileSync(join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
    } catch {
      /* not yet */
    }
  }
  if (!port) {
    try {
      process.kill(child.pid!, 'SIGKILL');
    } catch {
      /* ignore */
    }
    let reason = '';
    try {
      const log = readFileSync(join(dir, 'chromium-stderr.log'), 'utf8');
      reason = (log.split('\n').find((l) => l.includes('FATAL')) ?? log.trim().split('\n').pop() ?? '').slice(
        0,
        400,
      );
    } catch {
      /* no log */
    }
    rmSync(dir, { recursive: true, force: true });
    const hint = reason.includes('No usable sandbox')
      ? ' Set BLINDFILL_NO_SANDBOX=1, or attach to a browser that is already running.'
      : ' To use a browser that is already running (Chrome, Firefox, Camoufox), use `blindfill session attach` or web.endpoint / web.endpointFile in the config (docs/browsers.md).';
    throw new BlindfillError(
      'ACTUATOR',
      `Chromium did not expose a debugging port${reason ? `: ${reason}` : ''}.${hint}`,
    );
  }
  const s: SessionFile = {
    cdp: `http://127.0.0.1:${port}`,
    owned: true,
    pid: child.pid,
    userDataDir: dir,
    browser: 'chromium-cdp',
    headless: opts.headless ?? true,
    policy: { locked: false, filled: [] },
  };
  saveSession(s);
  return s;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export interface AttachOpts {
  /** loopback endpoint (CDP http://… or Playwright server ws://…) */
  endpoint?: string;
  /** deprecated alias of endpoint (kept for the old --cdp flag) */
  cdp?: string;
  /** JSON file {"endpoint": "..."} re-read on every connect */
  endpointFile?: string;
  browser?: string;
  urlIncludes?: string;
  pageIndex?: number;
  playwrightModule?: string;
  /** named browser instance: session state is kept apart from the default browser's */
  instance?: string;
}

function explicitSession(opts: AttachOpts): SessionFile | null {
  const endpoint = opts.endpoint ?? opts.cdp;
  if (!endpoint && !opts.endpointFile) return null;
  const ep = resolveEndpoint({ endpoint, endpointFile: opts.endpointFile });
  const browser = opts.browser ?? inferProviderId(ep);
  // ego:// names a local Ego Lite task space (no network endpoint); everything else must be loopback
  if (browser === 'ego-cli') parseEgoEndpoint(ep);
  else assertLoopbackEndpoint(ep);
  return {
    cdp: endpoint ?? '',
    endpointFile: opts.endpointFile,
    browser,
    playwrightModule: opts.playwrightModule,
    owned: false,
    instance: opts.instance,
    policy: { locked: false, filled: [] },
  };
}

/** Attach to the saved session, or to an explicit loopback endpoint. Policy state is persisted. */
export async function attach(opts: AttachOpts = {}): Promise<{
  actuator: WebActuator;
  session: SessionFile;
  persist: () => void;
}> {
  let s = loadSession(opts.instance);
  const ex = explicitSession(opts);
  if (ex) {
    const same =
      s &&
      s.cdp === ex.cdp &&
      s.endpointFile === ex.endpointFile &&
      (s.browser ?? 'chromium-cdp') === ex.browser;
    if (!same) s = ex;
    else if (s && opts.browser) s.browser = opts.browser;
  }
  if (!s)
    throw new BlindfillError(
      'ACTUATOR',
      'no browser session: run `blindfill session start`, `blindfill session attach --endpoint <url>` or pass --endpoint',
    );
  const session = s;
  const provider = getProvider(session.browser ?? 'chromium-cdp');
  if (!provider.attachable)
    throw new BlindfillError('ACTUATOR', `provider ${provider.id} cannot be attached from a saved session`);
  const policy = new SessionPolicy(session.policy);
  const actuator = await WebActuator.fromProvider(
    provider.id,
    {
      endpoint: session.cdp || undefined,
      endpointFile: session.endpointFile,
      urlIncludes: opts.urlIncludes,
      pageIndex: opts.pageIndex,
      playwrightModule: opts.playwrightModule ?? session.playwrightModule,
    },
    policy,
  );
  const persist = () => saveSession({ ...session, policy: policy.snapshot() });
  return { actuator, session, persist };
}

/** `session attach`: verify the endpoint works (one connect), then remember it. No page is opened. */
export async function attachSession(opts: AttachOpts): Promise<{
  browser: string;
  endpoint: string;
  capabilities: unknown;
  pages: { index: number; origin: string }[];
}> {
  const ex = explicitSession(opts);
  if (!ex)
    throw new BlindfillError(
      'POLICY',
      'usage: blindfill session attach --endpoint <url> | --endpoint-file <json>',
    );
  const existing = loadSession(opts.instance);
  if (existing?.owned && existing.pid && alive(existing.pid))
    throw new BlindfillError(
      'POLICY',
      'a blindfill-owned session is running; run `blindfill session stop` first',
    );
  saveSession(ex);
  let actuator: WebActuator | undefined;
  try {
    ({ actuator } = await attach(opts));
    const pages = actuator.page
      .context()
      .pages()
      .map((p, index) => ({ index, origin: safeOrigin(p.url()) }));
    return {
      browser: ex.browser as string,
      endpoint: redactEndpoint(
        resolveEndpoint({ endpoint: ex.cdp || undefined, endpointFile: ex.endpointFile }),
      ),
      capabilities: actuator.capabilities,
      pages,
    };
  } catch (e) {
    rmSync(file(opts.instance), { force: true }); // do not remember an endpoint that does not work
    throw e;
  } finally {
    await actuator?.close();
  }
}

export function safeOrigin(url: string): string {
  try {
    const u = new URL(url);
    return /^https?:$/.test(u.protocol) ? u.origin : u.protocol;
  } catch {
    return '';
  }
}

export async function stopSession(instance?: string): Promise<{ stopped: boolean; killed: boolean }> {
  const s = loadSession(instance);
  if (!s) return { stopped: false, killed: false };
  let killed = false;
  if (s.owned && s.pid && alive(s.pid)) {
    try {
      process.kill(s.pid, 'SIGTERM');
      for (let i = 0; i < 30 && alive(s.pid); i++) await sleep(100);
      if (alive(s.pid)) process.kill(s.pid, 'SIGKILL');
      killed = true;
    } catch {
      /* ignore */
    }
  }
  if (s.userDataDir) {
    await sleep(200);
    rmSync(s.userDataDir, { recursive: true, force: true });
  }
  rmSync(file(instance), { force: true });
  return { stopped: true, killed };
}
