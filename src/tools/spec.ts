import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { ConfigError } from '../config.js';
import { JamfError, JamfInstance, LIMITS, now } from '../instance.js';
import type { Params } from '../instance.js';
import { getRegistry, resolveInstance } from '../registry.js';
import type { Registry } from '../registry.js';
import { logger } from '../utils/logger.js';
import { InputError, errorResult, redactSecrets, textResult, untrustedResult } from './shared.js';

/**
 * Every tool is a row in a table: a name, typed parameters, and a `run` function that
 * calls fixed Jamf Pro paths. No tool takes a free-form path or filter; every value is
 * validated first. Every tool is read-only. Every tool except jamf_list_instances takes a
 * required `instance`; a few also accept "all".
 */

export type ParamType = 'string' | 'int' | 'boolean';

export interface ParamSpec {
  type: ParamType;
  description: string;
  required?: boolean;
  enum?: readonly string[];
  min?: number;
  max?: number;
  maxLength?: number;
  /** Rejects text with characters outside this pattern. */
  pattern?: RegExp;
  default?: unknown;
}

/** What a tool sees of one instance for one call. */
export interface Ctx {
  inst: JamfInstance;
  timeZone: string;
  /** Absolute end of this call's time budget (ms). */
  deadline: number;
  get<T = unknown>(path: string, params?: Params, privilege?: string): Promise<T>;
  cachedGet<T = unknown>(path: string, params?: Params, privilege?: string): Promise<T>;
}

export interface ToolSpec {
  name: string;
  description: string;
  params: Record<string, ParamSpec>;
  /** none: no instance argument; one: exactly one instance; one_or_all: also "all". */
  scope: 'none' | 'one' | 'one_or_all';
  /** Result carries text from Macs, users or customer admins (default true). */
  untrusted?: boolean;
  run?: (args: Record<string, unknown>, ctx: Ctx) => Promise<unknown>;
  runGlobal?: (args: Record<string, unknown>, reg: Registry) => Promise<unknown>;
}

const INSTANCE_HELP =
  'Which Jamf Pro instance (customer) to ask: a name from jamf_list_instances (its label also works).';

function jsonSchemaFor(p: ParamSpec): Record<string, unknown> {
  const description = p.description;
  const dflt = p.default !== undefined ? { default: p.default } : {};
  switch (p.type) {
    case 'boolean':
      return { type: 'boolean', description, ...dflt };
    case 'int':
      return {
        type: 'integer',
        description,
        ...(p.min !== undefined ? { minimum: p.min } : {}),
        ...(p.max !== undefined ? { maximum: p.max } : {}),
        ...dflt,
      };
    default:
      return {
        type: 'string',
        description,
        ...(p.enum ? { enum: [...p.enum] } : {}),
        ...(p.maxLength !== undefined ? { maxLength: p.maxLength } : {}),
        ...dflt,
      };
  }
}

export function buildTool(spec: ToolSpec, instanceNames: readonly string[]): Tool {
  const properties: Record<string, object> = {};
  const required: string[] = [];
  if (spec.scope !== 'none') {
    const names = spec.scope === 'one_or_all' ? [...instanceNames, 'all'] : [...instanceNames];
    properties.instance = {
      type: 'string',
      description:
        spec.scope === 'one_or_all'
          ? `${INSTANCE_HELP} "all" asks every instance in parallel and groups the answers by instance.`
          : INSTANCE_HELP,
      ...(instanceNames.length ? { enum: names } : {}),
    };
    required.push('instance');
  }
  for (const [key, p] of Object.entries(spec.params)) {
    properties[key] = jsonSchemaFor(p);
    if (p.required) required.push(key);
  }
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  };
}

function convert(key: string, p: ParamSpec, value: unknown): unknown {
  switch (p.type) {
    case 'boolean':
      if (typeof value === 'boolean') return value;
      if (value === 'true' || value === 'false') return value === 'true';
      throw new InputError(`${key} must be true or false`);
    case 'int': {
      const n = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value) : value;
      if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new InputError(`${key} must be a whole number`);
      if (p.min !== undefined && n < p.min) throw new InputError(`${key} must be at least ${p.min}`);
      if (p.max !== undefined && n > p.max) throw new InputError(`${key} must be at most ${p.max}`);
      return n;
    }
    default: {
      if (typeof value !== 'string') throw new InputError(`${key} must be text`);
      const s = value.trim();
      if (s === '') throw new InputError(`${key} must not be empty`);
      if (p.enum) {
        const match = p.enum.find((e) => e.toLowerCase() === s.toLowerCase());
        if (!match) throw new InputError(`${key} must be one of: ${p.enum.join(', ')}`);
        return match;
      }
      if (p.maxLength !== undefined && s.length > p.maxLength) throw new InputError(`${key} is longer than ${p.maxLength} characters`);
      // eslint-disable-next-line no-control-regex
      if (/[\u0000-\u001f\u007f]/.test(s)) throw new InputError(`${key} must not contain control characters`);
      if (p.pattern && !p.pattern.test(s)) throw new InputError(`${key} contains characters that are not allowed`);
      return s;
    }
  }
}

/** Validates the arguments (not `instance`); returns them converted, with defaults filled in. */
export function validateArgs(spec: ToolSpec, args: Record<string, unknown>): Record<string, unknown> {
  for (const key of Object.keys(args)) {
    if (key === 'instance' && spec.scope !== 'none') continue;
    if (!(key in spec.params)) throw new InputError(`Unknown parameter: ${key}`);
  }
  const out: Record<string, unknown> = {};
  for (const [key, p] of Object.entries(spec.params)) {
    const given = args[key];
    const raw = given === undefined || given === null ? p.default : given;
    if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
      if (p.required) throw new InputError(`${key} is required`);
      continue;
    }
    out[key] = convert(key, p, raw);
  }
  return out;
}

export function makeCtx(inst: JamfInstance, timeZone: string, deadline = now() + LIMITS.callBudgetMs): Ctx {
  return {
    inst,
    timeZone,
    deadline,
    get: (path, params = [], privilege) => inst.get(path, params, { privilege, deadline }),
    cachedGet: (path, params = [], privilege) => inst.cachedGet(path, params, { privilege, deadline }),
  };
}

/** Structured error for one instance; secrets scrubbed. */
export function describeError(err: unknown, inst?: JamfInstance): { message: string; structured: Record<string, unknown> } {
  if (err instanceof JamfError) {
    return {
      message: inst ? inst.scrub(err.message) : err.message,
      structured: {
        error: err.kind,
        instance: err.instance,
        ...(err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}),
        ...(err.retryAfterSeconds !== undefined ? { retryAfterSeconds: err.retryAfterSeconds } : {}),
      },
    };
  }
  if (err instanceof InputError || err instanceof ConfigError) return { message: err.message, structured: { error: 'invalid_input' } };
  const raw = (err as Error)?.message ?? String(err);
  const name = inst?.name;
  const message = `${name ? `[${name}] ` : ''}error: ${inst ? inst.scrub(raw) : raw}`.slice(0, 600);
  logger.error('Tool failed', { instance: name, error: message });
  return { message, structured: { error: 'internal', ...(name ? { instance: name } : {}) } };
}

export async function runSpec(spec: ToolSpec, args: Record<string, unknown>): Promise<CallToolResult> {
  let reg: Registry;
  try {
    reg = getRegistry();
  } catch (err) {
    if (err instanceof ConfigError) return errorResult(`The server configuration is not valid: ${err.message}`);
    throw err;
  }

  let valid: Record<string, unknown>;
  try {
    valid = validateArgs(spec, args);
  } catch (err) {
    return errorResult(describeError(err).message, { error: 'invalid_input' });
  }

  if (spec.scope === 'none') {
    const out = redactSecrets(await spec.runGlobal!(valid, reg));
    return textResult(out);
  }

  if (reg.instances.length === 0) {
    return errorResult('No Jamf Pro instances are configured. Set JAMF_INSTANCES and each instance\'s _URL, _CLIENT_ID and _CLIENT_SECRET.', {
      error: 'not_configured',
    });
  }
  const rawInstance = args.instance;
  if (typeof rawInstance !== 'string' || rawInstance.trim() === '') {
    const names = reg.instances.map((i) => i.name).join(', ');
    return errorResult(`instance is required: one of ${names}${spec.scope === 'one_or_all' ? ', or "all"' : ''}.`, { error: 'invalid_input' });
  }

  if (rawInstance.trim().toLowerCase() === 'all') {
    if (spec.scope !== 'one_or_all') {
      return errorResult(`${spec.name} needs one instance, not "all". Configured instances: ${reg.instances.map((i) => i.name).join(', ')}.`, {
        error: 'invalid_input',
      });
    }
    const settled = await Promise.all(
      reg.instances.map(async (inst) => {
        try {
          const data = await spec.run!(valid, makeCtx(inst, reg.config.timeZone));
          return { ok: true as const, instance: inst.name, data };
        } catch (err) {
          const { message, structured } = describeError(err, inst);
          return { ok: false as const, instance: inst.name, error: structured.error, message };
        }
      })
    );
    const out = {
      instances: reg.instances.length,
      results: settled.filter((s) => s.ok).map((s) => ({ instance: s.instance, ...(s.ok ? (s.data as object) : {}) })),
      failed: settled.filter((s) => !s.ok).map((s) => (s.ok ? {} : { instance: s.instance, error: s.error, message: s.message })),
    };
    const safe = redactSecrets(out);
    return spec.untrusted === false ? textResult(safe) : untrustedResult(safe, 'all');
  }

  let inst: JamfInstance;
  try {
    inst = resolveInstance(reg, rawInstance);
  } catch (err) {
    return errorResult(describeError(err).message, { error: 'invalid_input' });
  }
  try {
    const out = redactSecrets({ instance: inst.name, ...((await spec.run!(valid, makeCtx(inst, reg.config.timeZone))) as object) });
    return spec.untrusted === false ? textResult(out) : untrustedResult(out, inst.name);
  } catch (err) {
    const { message, structured } = describeError(err, inst);
    return errorResult(message, structured);
  }
}
