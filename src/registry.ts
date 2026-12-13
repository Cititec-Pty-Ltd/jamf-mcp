import { ConfigError, loadConfig } from './config.js';
import type { JamfConfig } from './config.js';
import { JamfInstance } from './instance.js';

/** The configured instances, built once per process (tests can reset). */
export interface Registry {
  config: JamfConfig;
  instances: JamfInstance[];
  /** By name and by lower-cased label. */
  byKey: Map<string, JamfInstance>;
}

let registry: Registry | undefined;

export function buildRegistry(config: JamfConfig): Registry {
  const instances = config.instances.map((c) => new JamfInstance(c));
  const byKey = new Map<string, JamfInstance>();
  for (const i of instances) {
    byKey.set(i.name, i);
    if (i.config.label) byKey.set(i.config.label.toLowerCase(), i);
  }
  return { config, instances, byKey };
}

/** Throws ConfigError for a malformed environment. */
export function getRegistry(): Registry {
  registry ??= buildRegistry(loadConfig());
  return registry;
}

export function resetRegistryForTests(next?: Registry): void {
  registry = next;
}

/** The instance for an `instance` argument (name or label, any case), or an error listing the valid names. */
export function resolveInstance(reg: Registry, value: string): JamfInstance {
  const hit = reg.byKey.get(value.trim().toLowerCase());
  if (hit) return hit;
  const names = reg.instances.map((i) => i.name).join(', ');
  throw new ConfigError(`Unknown instance "${value.slice(0, 40)}". Configured instances: ${names || '(none)'}. jamf_list_instances lists them.`);
}
