import { JamfError } from '../instance.js';
import type { Ctx, ToolSpec } from './spec.js';
import { SEARCH_VALUE_RE } from './inventory.js';
import { arr, bool, clean, compact, contains, fmtDate, num, obj } from './shared.js';
import type { Obj } from './shared.js';

const ID = (what: string) => ({ type: 'string' as const, description: `Jamf Pro ${what} ID.`, required: true, maxLength: 12, pattern: /^\d+$/ });
const NAME_FILTER = { type: 'string' as const, description: 'Only names containing this text.', maxLength: 80, pattern: SEARCH_VALUE_RE };

/** Reads every page of a Jamf Pro API list ({totalCount, results}) up to `max` rows. */
async function allPages(ctx: Ctx, path: string, privilege: string, sort?: string, max = 2000): Promise<Obj[]> {
  const out: Obj[] = [];
  for (let page = 0; page < 50 && out.length < max; page++) {
    const body = await ctx.get(path, [['page', page], ['page-size', 200], ...(sort ? ([['sort', sort]] as [string, string][]) : [])], privilege);
    // A few endpoints answer with a bare array.
    if (Array.isArray(body)) return body.map(obj).slice(0, max);
    const b = obj(body);
    const results = arr(b.results).map(obj);
    out.push(...results);
    const total = num(b.totalCount) ?? out.length;
    if (results.length < 200 || out.length >= total) break;
  }
  return out.slice(0, max);
}

/** Classic scope block: names only, never the full computer list. */
function classicScope(scope: Obj): Obj {
  const names = (v: unknown, key: string) =>
    arr(v)
      .map(obj)
      .map((x) => clean(obj(x[key] ?? x).name, 120))
      .filter(Boolean) as string[];
  const lim = obj(scope.limitations);
  const exc = obj(scope.exclusions);
  return compact({
    allComputers: bool(scope.all_computers),
    computerCount: arr(scope.computers).length || undefined,
    computerGroups: names(scope.computer_groups, 'computer_group'),
    buildings: names(scope.buildings, 'building'),
    departments: names(scope.departments, 'department'),
    limitations: compact({
      users: names(lim.users, 'user'),
      userGroups: names(lim.user_groups, 'user_group'),
      networkSegments: names(lim.network_segments, 'network_segment'),
    }),
    exclusions: compact({
      computerCount: arr(exc.computers).length || undefined,
      computerGroups: names(exc.computer_groups, 'computer_group'),
      buildings: names(exc.buildings, 'building'),
      departments: names(exc.departments, 'department'),
      users: names(exc.users, 'user'),
      userGroups: names(exc.user_groups, 'user_group'),
    }),
  });
}

function policySummary(p: Obj, tz: string, withScope: boolean): Obj {
  const g = obj(p.general);
  const triggers = ['trigger_checkin', 'trigger_enrollment_complete', 'trigger_login', 'trigger_logout', 'trigger_network_state_changed', 'trigger_startup']
    .filter((k) => bool(g[k]))
    .map((k) => k.replace(/^trigger_/, ''));
  const custom = clean(g.trigger_other, 80);
  return compact({
    id: clean(g.id, 20),
    name: clean(g.name, 160),
    enabled: bool(g.enabled),
    category: clean(obj(g.category).name, 80),
    triggers: custom ? [...triggers, `custom: ${custom}`] : triggers,
    frequency: clean(g.frequency, 60),
    site: clean(obj(g.site).name, 80),
    offline: bool(g.offline),
    selfService: bool(obj(p.self_service).use_for_self_service),
    scope: withScope ? classicScope(obj(p.scope)) : undefined,
  });
}

export const MANAGEMENT_SPECS: ToolSpec[] = [
  {
    name: 'jamf_list_groups',
    description: 'Smart and static computer groups: ID, name, type and member count. name filters by text in the name.',
    scope: 'one',
    params: {
      type: { type: 'string', description: 'smart, static or all (default).', enum: ['smart', 'static', 'all'], default: 'all' },
      name: NAME_FILTER,
    },
    run: async (args, ctx) => {
      const type = args.type as string;
      const filter = args.name as string | undefined;
      const read = async (kind: 'smart' | 'static') => {
        const path = kind === 'smart' ? '/api/v3/computer-groups/smart-groups' : '/api/v3/computer-groups/static-groups';
        const priv = kind === 'smart' ? 'Read Smart Computer Groups' : 'Read Static Computer Groups';
        const rows = await allPages(ctx, path, priv, 'name:asc');
        return rows
          .filter((r) => !filter || contains(r.name, filter))
          .map((r) => compact({ id: clean(r.id, 20), name: clean(r.name, 160), type: kind, members: num(r.membershipCount ?? r.count), description: clean(r.description, 200) }));
      };
      const groups = [...(type !== 'static' ? await read('smart') : []), ...(type !== 'smart' ? await read('static') : [])];
      return { count: groups.length, groups };
    },
  },
  {
    name: 'jamf_get_group_members',
    description: "A computer group's details (by ID, smart or static): its criteria (smart groups) and its member Macs (ID, name, serial).",
    scope: 'one',
    params: {
      group_id: ID('computer group'),
      limit: { type: 'int', description: 'Most members listed (default 500).', min: 1, max: 2000, default: 500 },
    },
    run: async (args, ctx) => {
      const body = obj(await ctx.get(`/JSSResource/computergroups/id/${args.group_id}`, [], 'Read Smart Computer Groups or Read Static Computer Groups'));
      const g = obj(body.computer_group ?? body);
      const members = arr(g.computers)
        .map(obj)
        .map((c) => obj(c.computer ?? c));
      return compact({
        group: compact({ id: clean(g.id, 20), name: clean(g.name, 160), smart: bool(g.is_smart), site: clean(obj(g.site).name, 80) }),
        criteria: arr(g.criteria)
          .map(obj)
          .map((c) => obj(c.criterion ?? c))
          .map((c) => compact({ andOr: clean(c.and_or, 5), name: clean(c.name, 120), operator: clean(c.search_type, 40), value: clean(c.value, 200), openingParen: bool(c.opening_paren) || undefined, closingParen: bool(c.closing_paren) || undefined })),
        memberCount: members.length,
        members: members.slice(0, args.limit as number).map((c) => compact({ id: clean(c.id, 20), name: clean(c.name, 120), serial: clean(c.serial_number, 40) })),
      });
    },
  },
  {
    name: 'jamf_list_policies',
    description:
      'Policies: ID and name, filtered by text in the name. With details (at most 60 policies) also each one\'s enabled state, category, triggers, frequency and Self Service flag. jamf_get_policy shows one in full.',
    scope: 'one',
    params: {
      name: NAME_FILTER,
      details: { type: 'boolean', description: 'Read each matching policy (slower; at most 60).', default: false },
    },
    run: async (args, ctx) => {
      const body = obj(await ctx.get('/JSSResource/policies', [], 'Read Policies'));
      const filter = args.name as string | undefined;
      const all = arr(body.policies)
        .map(obj)
        .map((p) => obj(p.policy ?? p))
        .filter((p) => !filter || contains(p.name, filter));
      if (!args.details) {
        return { count: all.length, policies: all.map((p) => compact({ id: clean(p.id, 20), name: clean(p.name, 160) })) };
      }
      const picked = all.slice(0, 60);
      const details = await Promise.all(
        picked.map(async (p) => {
          try {
            const d = obj(await ctx.get(`/JSSResource/policies/id/${clean(p.id, 20)}`, [], 'Read Policies'));
            return policySummary(obj(d.policy ?? d), ctx.timeZone, false);
          } catch (err) {
            if (err instanceof JamfError && err.kind !== 'not_found') throw err;
            return compact({ id: clean(p.id, 20), name: clean(p.name, 160), error: 'not found' });
          }
        })
      );
      return compact({ count: all.length, detailed: picked.length, truncated: all.length > picked.length || undefined, policies: details });
    },
  },
  {
    name: 'jamf_get_policy',
    description:
      "One policy: general settings, triggers and frequency, scope (group, building and department names; computer counts), packages, script names and priority (never script parameters or contents), printers, maintenance and Self Service. Account and command-running payloads are left out.",
    scope: 'one',
    params: { policy_id: ID('policy') },
    run: async (args, ctx) => {
      const body = obj(await ctx.get(`/JSSResource/policies/id/${args.policy_id}`, [], 'Read Policies'));
      const p = obj(body.policy ?? body);
      const pkgs = obj(p.package_configuration);
      const maint = obj(p.maintenance);
      const ss = obj(p.self_service);
      return {
        policy: compact({
          ...policySummary(p, ctx.timeZone, true),
          packages: arr(pkgs.packages)
            .map(obj)
            .map((x) => obj(x.package ?? x))
            .map((x) => compact({ name: clean(x.name, 160), action: clean(x.action, 40) })),
          // Script parameters (parameter4-11) often hold credentials: never returned.
          scripts: arr(p.scripts)
            .map(obj)
            .map((x) => obj(x.script ?? x))
            .map((x) => compact({ name: clean(x.name, 160), priority: clean(x.priority, 20) })),
          printers: arr(p.printers)
            .map(obj)
            .map((x) => obj(x.printer ?? x))
            .map((x) => clean(x.name, 120))
            .filter((x) => x && x !== 'false'),
          maintenance: compact(
            Object.fromEntries(Object.entries(maint).filter(([, v]) => v === true).map(([k]) => [k, true]))
          ),
          diskEncryptionAction: clean(obj(p.disk_encryption).action, 60),
          selfService: compact({
            enabled: bool(ss.use_for_self_service),
            displayName: clean(ss.self_service_display_name, 160),
            installButton: clean(ss.install_button_text, 60),
          }),
        }),
      };
    },
  },
  {
    name: 'jamf_list_profiles',
    description:
      'macOS configuration profiles: ID and name, filtered by text in the name. With details (at most 60) also description, category, level, distribution and scope. Payload contents are never returned (they can hold Wi-Fi keys and certificate passwords).',
    scope: 'one',
    params: {
      name: NAME_FILTER,
      details: { type: 'boolean', description: 'Read each matching profile (slower; at most 60).', default: false },
    },
    run: async (args, ctx) => {
      const PRIV = 'Read macOS Configuration Profiles';
      const body = obj(await ctx.get('/JSSResource/osxconfigurationprofiles', [], PRIV));
      const filter = args.name as string | undefined;
      const all = arr(body.os_x_configuration_profiles)
        .map(obj)
        .map((p) => obj(p.os_x_configuration_profile ?? p))
        .filter((p) => !filter || contains(p.name, filter));
      if (!args.details) return { count: all.length, profiles: all.map((p) => compact({ id: clean(p.id, 20), name: clean(p.name, 160) })) };
      const picked = all.slice(0, 60);
      const profiles = await Promise.all(
        picked.map(async (p) => {
          const d = obj(await ctx.get(`/JSSResource/osxconfigurationprofiles/id/${clean(p.id, 20)}`, [], PRIV));
          const prof = obj(d.os_x_configuration_profile ?? d);
          const g = obj(prof.general);
          return compact({
            id: clean(g.id, 20),
            name: clean(g.name, 160),
            description: clean(g.description, 300),
            category: clean(obj(g.category).name, 80),
            level: clean(g.level, 40),
            distribution: clean(g.distribution_method, 60),
            redeployOnUpdate: clean(g.redeploy_on_update, 40),
            identifier: clean(g.payload_identifier ?? g.uuid, 160),
            site: clean(obj(g.site).name, 80),
            scope: classicScope(obj(prof.scope)),
          });
        })
      );
      return compact({ count: all.length, detailed: picked.length, truncated: all.length > picked.length || undefined, profiles });
    },
  },
  {
    name: 'jamf_patch_summary',
    description:
      'Patch management titles: for each software title configured in Jamf Pro, the latest version and how many Macs are on it or behind. name filters titles; at most 60 summaries.',
    scope: 'one',
    params: { name: NAME_FILTER },
    run: async (args, ctx) => {
      const PRIV = 'Read Patch Management Software Titles';
      let base = '/api/v3/patch-software-title-configurations';
      let titles: Obj[];
      try {
        titles = await allPages(ctx, base, PRIV);
      } catch (err) {
        if (!(err instanceof JamfError && err.kind === 'not_found')) throw err;
        base = '/api/v2/patch-software-title-configurations';
        titles = await allPages(ctx, base, PRIV);
      }
      const filter = args.name as string | undefined;
      const picked = titles.filter((t) => !filter || contains(t.displayName ?? t.softwareTitleName, filter)).slice(0, 60);
      const summaries = await Promise.all(
        picked.map(async (t) => {
          const id = clean(t.id, 20);
          let s: Obj = {};
          try {
            if (id && /^\d+$/.test(id)) s = obj(await ctx.get(`${base}/${id}/patch-summary`, [], PRIV));
          } catch (err) {
            if (err instanceof JamfError && (err.kind === 'rate_limited' || err.kind === 'timed_out' || err.kind === 'unreachable')) throw err;
          }
          return compact({
            id,
            title: clean(t.displayName ?? s.title ?? t.softwareTitleName, 160),
            latestVersion: clean(s.latestVersion, 40),
            released: fmtDate(s.releaseDate, ctx.timeZone),
            upToDate: num(s.upToDate),
            outOfDate: num(s.outOfDate),
            onLatestVersion: num(s.onLatestVersion),
            hosts: num(s.hosts),
            uiNotifications: bool(t.uiNotifications),
          });
        })
      );
      return compact({ titles: titles.length, shown: summaries.length, summaries });
    },
  },
  {
    name: 'jamf_list_prestages',
    description:
      'Computer PreStage enrolments (Automated Device Enrollment): name, whether it is the default, mandatory and removable MDM, setup options, and how many serial numbers are assigned to each.',
    scope: 'one',
    params: {},
    run: async (_args, ctx) => {
      const PRIV = 'Read Computer PreStage Enrollments';
      const rows = await allPages(ctx, '/api/v3/computer-prestages', PRIV, 'id:desc');
      const counts = new Map<string, number>();
      try {
        const scope = obj(await ctx.get('/api/v2/computer-prestages/scope', [], PRIV));
        for (const v of Object.values(obj(scope.serialsByPrestageId))) {
          const id = String(v);
          counts.set(id, (counts.get(id) ?? 0) + 1);
        }
      } catch (err) {
        if (err instanceof JamfError && (err.kind === 'rate_limited' || err.kind === 'unreachable')) throw err;
      }
      return {
        count: rows.length,
        prestages: rows.map((p) => {
          const id = clean(p.id, 20);
          // Fields chosen one by one: account settings (admin passwords) are never returned.
          return compact({
            id,
            name: clean(p.displayName, 160),
            default: bool(p.defaultPrestage ?? p.isDefaultPrestage),
            mandatory: bool(p.mandatory),
            mdmRemovable: bool(p.mdmRemovable),
            autoAdvanceSetup: bool(p.autoAdvanceSetup),
            installProfilesDuringSetup: bool(p.installProfilesDuringSetup),
            preventActivationLock: bool(p.preventActivationLock),
            deviceBasedActivationLock: bool(p.enableDeviceBasedActivationLock),
            enrollmentSiteId: clean(p.enrollmentSiteId, 20),
            assignedSerials: id ? counts.get(id) : undefined,
            skippedSetupItems: Object.entries(obj(p.skipSetupItems))
              .filter(([, v]) => v === true)
              .map(([k]) => k),
          });
        }),
      };
    },
  },
];
