import { describe, expect, it } from 'vitest';
import { ConfigError, envPrefixFor, loadConfig, parseJamfUrl } from '../config.js';
import { twoInstanceEnv } from './test-helpers.js';

describe('configuration', () => {
  it('reads several instances with their optional keys', () => {
    const c = loadConfig(twoInstanceEnv());
    expect(c.timeZone).toBe('Australia/Sydney');
    expect(c.instances.map((i) => i.name)).toEqual(['alpha', 'bravo-co']);
    const a = c.instances[0];
    expect(a).toMatchObject({ envPrefix: 'JAMF_ALPHA', label: 'Alpha Pty', base: 'https://alpha.example.invalid', autotaskId: 101 });
    expect([...a.hiddenEas]).toEqual(['7']);
    expect(c.instances[1].envPrefix).toBe('JAMF_BRAVO_CO');
    expect(c.instances[1].label).toBeUndefined();
  });

  it('starts with no instances when JAMF_INSTANCES is not set', () => {
    expect(loadConfig({}).instances).toEqual([]);
  });

  it('maps names to env prefixes', () => {
    expect(envPrefixFor('bravo-co')).toBe('JAMF_BRAVO_CO');
  });

  it('refuses bad, reserved and repeated names', () => {
    expect(() => loadConfig({ JAMF_INSTANCES: 'Bad_Name' })).toThrow(/not a valid instance name/);
    expect(() => loadConfig({ JAMF_INSTANCES: '-x' })).toThrow(/not a valid instance name/);
    expect(() => loadConfig({ JAMF_INSTANCES: 'all' })).toThrow(/reserved/);
    expect(() => loadConfig({ ...twoInstanceEnv(), JAMF_INSTANCES: 'alpha,ALPHA' })).toThrow(/twice/);
  });

  it('names the missing key, never a value', () => {
    const env = twoInstanceEnv();
    delete (env as Record<string, string>).JAMF_BRAVO_CO_CLIENT_SECRET;
    expect(() => loadConfig(env)).toThrow('Instance "bravo-co" has no JAMF_BRAVO_CO_CLIENT_SECRET.');
  });

  it('refuses keys of an instance that is not listed', () => {
    expect(() => loadConfig({ ...twoInstanceEnv(), JAMF_OLDCO_CLIENT_SECRET: 'x' })).toThrow(/JAMF_OLDCO_CLIENT_SECRET is set but belongs to no instance/);
    try {
      loadConfig({ ...twoInstanceEnv(), JAMF_OLDCO_CLIENT_SECRET: 'leaked-value' });
    } catch (err) {
      expect((err as Error).message).not.toContain('leaked-value');
    }
  });

  it('checks URLs, Autotask IDs, hidden EAs, labels and the time zone', () => {
    expect(() => loadConfig(twoInstanceEnv({ JAMF_ALPHA_URL: 'http://alpha.example.invalid' }))).toThrow(/https/);
    expect(() => loadConfig(twoInstanceEnv({ JAMF_ALPHA_AUTOTASK_ID: 'abc' }))).toThrow(/AUTOTASK_ID/);
    expect(() => loadConfig(twoInstanceEnv({ JAMF_ALPHA_HIDDEN_EAS: '1,x' }))).toThrow(/HIDDEN_EAS/);
    expect(() => loadConfig(twoInstanceEnv({ JAMF_ALPHA_LABEL: 'bravo-co' }))).toThrow(/label that matches/);
    expect(() => loadConfig(twoInstanceEnv({ JAMF_TIME_ZONE: 'Mars/Base' }))).toThrow(ConfigError);
  });

  it('normalises the Jamf Pro URL', () => {
    expect(parseJamfUrl('https://x.jamfcloud.com/', 'K')).toBe('https://x.jamfcloud.com');
    expect(parseJamfUrl('https://jamf.example.invalid:8443/api', 'K')).toBe('https://jamf.example.invalid:8443');
    expect(() => parseJamfUrl('https://u:p@x.jamfcloud.com', 'K')).toThrow(/user name/);
    expect(() => parseJamfUrl('https://x.jamfcloud.com/?a=1', 'K')).toThrow(/query/);
    expect(() => parseJamfUrl('nonsense', 'K')).toThrow(/valid URL/);
  });
});
