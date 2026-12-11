import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { BlindfillError } from './core/types.js';

/** A second browser that runs next to the default one (another profile, another endpoint). */
export interface InstanceConfig {
  endpoint?: string;
  endpointFile?: string;
  browser?: string;
  playwrightModule?: string;
}

export interface Config {
  /** backend id, default "bw" */
  backend?: string;
  /** per-backend options, e.g. { "bw": { "bin": "/usr/local/bin/bw" } } */
  backends?: Record<string, { bin?: string; [k: string]: unknown }>;
  web?: {
    /** attach to this loopback CDP endpoint instead of the saved session (alias of endpoint) */
    cdp?: string;
    /** browser provider id: chromium-launch | chromium-cdp | firefox-connect (default: inferred) */
    browser?: string;
    /** loopback endpoint (CDP http://… or Playwright server ws://…) */
    endpoint?: string;
    /** JSON file {"endpoint": "…"} re-read on every connect */
    endpointFile?: string;
    /** alternative playwright-core whose version matches the browser server */
    playwrightModule?: string;
    headless?: boolean;
    executablePath?: string;
    /** named browsers selected with --instance / BLINDFILL_INSTANCE; the settings above are the default one */
    instances?: Record<string, InstanceConfig>;
  };
}

const INSTANCE_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** Instance name from the flag or BLINDFILL_INSTANCE; undefined for the default browser. */
export function instanceName(flag?: string): string | undefined {
  const name = flag ?? process.env.BLINDFILL_INSTANCE;
  if (!name) return undefined;
  if (!INSTANCE_NAME.test(name))
    throw new BlindfillError(
      'POLICY',
      'instance names are 1-32 lower-case letters, digits or "-", starting with a letter',
    );
  return name;
}

export function configPath(): string {
  return process.env.BLINDFILL_CONFIG ?? join(homedir(), '.config', 'blindfill', 'config.json');
}

export function loadConfig(): Config {
  let cfg: Config = {};
  try {
    cfg = JSON.parse(readFileSync(configPath(), 'utf8')) as Config;
  } catch {
    /* no config: defaults */
  }
  if (process.env.BLINDFILL_BACKEND) cfg.backend = process.env.BLINDFILL_BACKEND;
  return cfg;
}

/**
 * Browser attach settings from flags > env > config. With an instance (--instance or BLINDFILL_INSTANCE) only
 * web.instances.<name> applies: no other endpoint, no saved default session, so a browser that is not
 * reachable is an error instead of a fill in another browser.
 */
export function attachSettings(
  cfg: Config,
  flags: {
    endpoint?: string;
    cdp?: string;
    endpointFile?: string;
    browser?: string;
    page?: string;
    urlIncludes?: string;
    instance?: string;
  } = {},
): {
  instance?: string;
  endpoint?: string;
  endpointFile?: string;
  browser?: string;
  pageIndex?: number;
  urlIncludes?: string;
  playwrightModule?: string;
} {
  const w = cfg.web ?? {};
  const flagGiven = !!(flags.endpoint || flags.cdp || flags.endpointFile);
  const pageIndex = flags.page !== undefined && /^\d+$/.test(flags.page) ? Number(flags.page) : undefined;
  const instance = instanceName(flags.instance);
  if (instance) {
    if (flagGiven)
      throw new BlindfillError(
        'POLICY',
        '--instance cannot be combined with --endpoint, --cdp or --endpoint-file',
      );
    const i = w.instances && Object.hasOwn(w.instances, instance) ? w.instances[instance] : undefined;
    if (!i?.endpoint && !i?.endpointFile)
      throw new BlindfillError(
        'POLICY',
        `unknown browser instance "${instance}": set web.instances.${instance}.endpointFile (or .endpoint) in the config`,
      );
    return {
      instance,
      endpoint: i.endpoint,
      endpointFile: i.endpoint ? undefined : i.endpointFile,
      browser: flags.browser ?? i.browser ?? w.browser,
      pageIndex,
      urlIncludes: flags.urlIncludes,
      playwrightModule: i.playwrightModule ?? w.playwrightModule,
    };
  }
  const envEndpoint = process.env.BLINDFILL_ENDPOINT;
  const envFile = process.env.BLINDFILL_ENDPOINT_FILE;
  const endpoint =
    flags.endpoint ?? flags.cdp ?? (flagGiven ? undefined : (envEndpoint ?? w.endpoint ?? w.cdp));
  const endpointFile =
    flags.endpointFile ?? (flagGiven || endpoint ? undefined : (envFile ?? w.endpointFile));
  return {
    endpoint,
    endpointFile,
    browser: flags.browser ?? process.env.BLINDFILL_BROWSER ?? w.browser,
    pageIndex,
    urlIncludes: flags.urlIncludes,
    playwrightModule: w.playwrightModule,
  };
}
