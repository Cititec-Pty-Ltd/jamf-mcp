/**
 * Instance configuration, read once from the environment (the service's env file on the
 * MCP host). One process serves several Jamf Pro instances, one per customer:
 *
 *   JAMF_INSTANCES=acme,globex
 *   JAMF_ACME_URL=https://acme.jamfcloud.com
 *   JAMF_ACME_CLIENT_ID=...
 *   JAMF_ACME_CLIENT_SECRET=...
 *   JAMF_ACME_LABEL=Acme            (optional)
 *   JAMF_ACME_AUTOTASK_ID=123       (optional)
 *   JAMF_ACME_HIDDEN_EAS=7,12       (optional)
 *   JAMF_TIME_ZONE=Australia/Sydney (optional, default UTC)
 *
 * Every check here is offline: a broken or unreachable instance never stops the server
 * from starting. A malformed file does, with a message that names the key (never a value).
 */

export class ConfigError extends Error {}

export interface InstanceConfig {
  /** Lower-case name used in the `instance` argument. */
  name: string;
  /** Prefix of this instance's env keys, e.g. JAMF_ACME. */
  envPrefix: string;
  label?: string;
  /** scheme://host[:port][/prefix], no trailing slash. */
  base: string;
  clientId: string;
  clientSecret: string;
  autotaskId?: number;
  /** Extension attribute definition IDs whose values are never returned. */
  hiddenEas: ReadonlySet<string>;
}

export interface JamfConfig {
  instances: InstanceConfig[];
  timeZone: string;
}

export const INSTANCE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,18}[a-z0-9])?$/;
const SUFFIXES = ['URL', 'CLIENT_ID', 'CLIENT_SECRET', 'LABEL', 'AUTOTASK_ID', 'HIDDEN_EAS'] as const;
/** Names that would clash with tool keywords. */
const RESERVED = new Set(['all', 'any', 'none', 'default']);

export function envPrefixFor(name: string): string {
  return `JAMF_${name.toUpperCase().replace(/-/g, '_')}`;
}

/** https://host[:port][/prefix] from a Jamf Pro URL; a trailing / or /api is dropped. */
export function parseJamfUrl(raw: string, key: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ConfigError(`${key} is not a valid URL (example: https://example.jamfcloud.com).`);
  }
  if (url.protocol !== 'https:') throw new ConfigError(`${key} must start with https:// (the client secret and tokens cross it).`);
  if (url.username || url.password) throw new ConfigError(`${key} must not contain a user name or password.`);
  if (url.search || url.hash) throw new ConfigError(`${key} must not have a query string or fragment.`);
  let path = url.pathname.replace(/\/+$/, '');
  path = path.replace(/\/(api|index\.html)$/i, '');
  if (path !== '' && !/^(\/[A-Za-z0-9._-]+)+$/.test(path)) {
    throw new ConfigError(`${key} must be the Jamf Pro address only, e.g. https://example.jamfcloud.com.`);
  }
  return `${url.origin}${path}`;
}

export function parseTimeZone(raw: string | undefined): string {
  const tz = raw?.trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new ConfigError('JAMF_TIME_ZONE is not an IANA time zone (example: Australia/Sydney).');
  }
  return tz;
}

type Env = Record<string, string | undefined>;

/**
 * Reads and checks the configuration. Returns an empty instance list when JAMF_INSTANCES
 * is not set (tools then say the server is not configured).
 */
export function loadConfig(env: Env = process.env): JamfConfig {
  const timeZone = parseTimeZone(env.JAMF_TIME_ZONE);
  const listed = (env.JAMF_INSTANCES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const instances: InstanceConfig[] = [];
  for (const raw of listed) {
    const name = raw.toLowerCase();
    if (!INSTANCE_NAME_RE.test(name)) {
      throw new ConfigError(
        `JAMF_INSTANCES: "${raw.slice(0, 30)}" is not a valid instance name (lower-case letters, digits and "-", 1-20 characters, starting and ending with a letter or digit).`
      );
    }
    if (RESERVED.has(name)) throw new ConfigError(`JAMF_INSTANCES: "${name}" is a reserved word; pick another name.`);
    if (seen.has(name)) throw new ConfigError(`JAMF_INSTANCES lists "${name}" twice.`);
    seen.add(name);

    const prefix = envPrefixFor(name);
    const get = (suffix: string) => env[`${prefix}_${suffix}`]?.trim() ?? '';
    for (const suffix of ['URL', 'CLIENT_ID', 'CLIENT_SECRET']) {
      if (!get(suffix)) throw new ConfigError(`Instance "${name}" has no ${prefix}_${suffix}.`);
    }
    const base = parseJamfUrl(get('URL'), `${prefix}_URL`);

    let autotaskId: number | undefined;
    const at = get('AUTOTASK_ID');
    if (at) {
      if (!/^\d{1,12}$/.test(at)) throw new ConfigError(`${prefix}_AUTOTASK_ID must be a number.`);
      autotaskId = Number(at);
    }

    const hidden = get('HIDDEN_EAS');
    const hiddenEas = new Set<string>();
    if (hidden) {
      for (const part of hidden.split(',').map((s) => s.trim()).filter(Boolean)) {
        if (!/^\d{1,10}$/.test(part)) throw new ConfigError(`${prefix}_HIDDEN_EAS must be extension attribute IDs separated by commas.`);
        hiddenEas.add(part);
      }
    }

    const label = get('LABEL').slice(0, 60) || undefined;
    instances.push({ name, envPrefix: prefix, label, base, clientId: get('CLIENT_ID'), clientSecret: get('CLIENT_SECRET'), autotaskId, hiddenEas });
  }

  // A key for an instance that is not listed is almost always a typo or a half-removed
  // customer: refuse it rather than silently ignore credentials.
  const known = new Set(instances.flatMap((i) => SUFFIXES.map((s) => `${i.envPrefix}_${s}`)));
  const keyRe = new RegExp(`^JAMF_[A-Z0-9_]+_(${SUFFIXES.join('|')})$`);
  for (const key of Object.keys(env)) {
    if (env[key] === undefined || !keyRe.test(key) || known.has(key)) continue;
    throw new ConfigError(`${key} is set but belongs to no instance in JAMF_INSTANCES. Add the instance to JAMF_INSTANCES or remove the key.`);
  }

  // Labels must not shadow another instance's name or label (both are accepted as `instance`).
  const keys = new Map<string, string>();
  for (const i of instances) {
    for (const k of [i.name, i.label?.toLowerCase()].filter(Boolean) as string[]) {
      const other = keys.get(k);
      if (other && other !== i.name) throw new ConfigError(`Instance "${i.name}" has a label that matches instance "${other}".`);
      keys.set(k, i.name);
    }
  }

  return { instances, timeZone };
}
