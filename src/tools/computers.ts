import type { ToolSpec, Ctx } from './spec.js';
import {
  PRIV_COMPUTERS,
  SEARCH_VALUE_RE,
  SUMMARY_SECTIONS,
  computerSummary,
  countComputers,
  getComputerDetail,
  isManaged,
  lastContact,
  lastInventory,
  lastIp,
  listComputers,
  rsqlValue,
} from './inventory.js';
import { InputError, arr, bool, clean, compact, compareVersions, contains, daysAgo, fmtDate, num, obj, toMs } from './shared.js';
import type { Obj } from './shared.js';

const ID_PARAM = { type: 'string' as const, description: 'Jamf Pro computer ID (from jamf_search_computers).', maxLength: 12, pattern: /^\d+$/ };

/** Secret-looking extension attribute names: their values are never returned. */
const SECRET_EA_NAME_RE = /(password|passcode|secret|token|recovery\s*key|private\s*key|credential|api\s*key)/i;

// --- Lookups ------------------------------------------------------------------------------------

async function nameMap(ctx: Ctx, path: string, privilege: string): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  try {
    const body = obj(await ctx.cachedGet(path, [['page', 0], ['page-size', 1000]], privilege));
    for (const r of arr(body.results).map(obj)) {
      const id = clean(r.id, 20);
      const name = clean(r.name, 120);
      if (id && name) map.set(id, name);
    }
  } catch {
    // A missing privilege only means IDs are shown instead of names.
  }
  return map;
}

/** Finds one computer ID from id, serial or exact name. Returns matches when ambiguous. */
async function resolveComputer(ctx: Ctx, args: Record<string, unknown>): Promise<{ id?: string; matches?: Obj[] }> {
  if (typeof args.id === 'string') return { id: args.id };
  const filter =
    typeof args.serial === 'string'
      ? `hardware.serialNumber==${rsqlValue(args.serial as string)}`
      : typeof args.name === 'string'
        ? `general.name==${rsqlValue(args.name as string)}`
        : undefined;
  if (!filter) throw new InputError('Give one of id, serial or name.');
  const page = await listComputers(ctx, { sections: SUMMARY_SECTIONS, filter, maxItems: 20 });
  if (page.items.length === 1) return { id: clean(page.items[0].id, 20) };
  if (page.items.length === 0) return { matches: [] };
  return { matches: page.items.map((r) => computerSummary(r, ctx.timeZone)) };
}

// --- Formatting ---------------------------------------------------------------------------------

function formatDetail(rec: Obj, ctx: Ctx, departments: Map<string, string>, buildings: Map<string, string>, includeApps: boolean): Obj {
  const tz = ctx.timeZone;
  const g = obj(rec.general);
  const h = obj(rec.hardware);
  const os = obj(rec.operatingSystem);
  const u = obj(rec.userAndLocation);
  const de = obj(rec.diskEncryption);
  const sec = obj(rec.security);
  const st = obj(rec.storage);
  const hidden = ctx.inst.config.hiddenEas;

  const boot = obj(de.bootPartitionEncryptionDetails);
  const scalars = (o: Obj) =>
    compact(Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string').map(([k, v]) => [k, typeof v === 'string' ? clean(v, 120) : v])));

  const apps = arr(rec.applications).map(obj);
  const eas = arr(rec.extensionAttributes)
    .map(obj)
    .map((ea) => {
      const id = clean(ea.definitionId ?? ea.id, 20);
      const name = clean(ea.name, 120);
      const values = arr(ea.values).map((v) => clean(v, 300)).filter(Boolean) as string[];
      if (!values.length) return undefined;
      const secret = (id && hidden.has(id)) || SECRET_EA_NAME_RE.test(name ?? '');
      return compact({ id, name, value: secret ? '[hidden]' : values.length === 1 ? values[0] : values });
    })
    .filter(Boolean);

  const deptId = clean(u.departmentId, 20);
  const bldgId = clean(u.buildingId, 20);

  return compact({
    id: clean(rec.id, 20),
    general: compact({
      name: clean(g.name, 120),
      managementId: clean(g.managementId, 60),
      assetTag: clean(g.assetTag, 60),
      managed: isManaged(g),
      supervised: bool(g.supervised),
      userApprovedMdm: bool(g.userApprovedMdm),
      enrolledViaAutomatedDeviceEnrollment: bool(g.enrolledViaAutomatedDeviceEnrollment),
      declarativeDeviceManagementEnabled: bool(g.declarativeDeviceManagementEnabled),
      lastContact: fmtDate(lastContact(g), tz),
      daysSinceContact: daysAgo(lastContact(g)),
      lastInventoryUpdate: fmtDate(lastInventory(g), tz),
      lastEnrolled: fmtDate(g.lastEnrolledDate, tz),
      mdmProfileExpiration: fmtDate(g.mdmProfileExpiration, tz),
      lastIp: lastIp(g),
      site: clean(obj(g.site).name, 80),
    }),
    hardware: compact({
      model: clean(h.model, 80),
      modelIdentifier: clean(h.modelIdentifier, 40),
      serial: clean(h.serialNumber, 40),
      processor: clean(h.processorType, 80),
      appleSilicon: bool(h.appleSilicon),
      ramGb: num(h.totalRamMegabytes) !== undefined ? Math.round((num(h.totalRamMegabytes)! / 1024) * 10) / 10 : undefined,
      batteryCapacityPercent: num(h.batteryCapacityPercent),
      macAddress: clean(h.macAddress, 40),
    }),
    operatingSystem: compact({
      name: clean(os.name, 40),
      version: clean(os.version, 40),
      build: clean(os.build, 40),
      rapidSecurityResponse: clean(os.rapidSecurityResponse, 40),
      supplementalBuild: clean(os.supplementalBuildVersion, 40),
      fileVault2Status: clean(os.fileVault2Status, 40),
    }),
    userAndLocation: compact({
      username: clean(u.username, 80),
      realName: clean(u.realname ?? u.realName, 120),
      email: clean(u.email, 120),
      position: clean(u.position, 120),
      phone: clean(u.phone, 40),
      department: deptId ? departments.get(deptId) ?? deptId : undefined,
      building: bldgId ? buildings.get(bldgId) ?? bldgId : undefined,
      room: clean(u.room, 60),
    }),
    // Status only: recovery keys are never asked for (the API role has no
    // "View Disk Encryption Recovery Key" privilege) and never returned.
    fileVault: compact({
      bootPartition: clean(boot.partitionName, 60),
      state: clean(boot.partitionFileVault2State, 40),
      percent: num(boot.partitionFileVault2Percent),
      individualRecoveryKeyStatus: clean(de.individualRecoveryKeyValidityStatus, 40),
      institutionalRecoveryKeyPresent: bool(de.institutionalRecoveryKeyPresent),
      configuration: clean(de.diskEncryptionConfigurationName, 120),
      enabledUsers: arr(de.fileVault2EnabledUserNames).map((n) => clean(n, 80)).filter(Boolean),
    }),
    security: scalars(sec),
    storage: compact({
      bootDriveAvailableGb:
        num(st.bootDriveAvailableSpaceMegabytes) !== undefined ? Math.round(num(st.bootDriveAvailableSpaceMegabytes)! / 102.4) / 10 : undefined,
      disks: arr(st.disks)
        .map(obj)
        .slice(0, 10)
        .map((d) =>
          compact({
            device: clean(d.device, 40),
            model: clean(d.model, 80),
            sizeGb: num(d.sizeMegabytes) !== undefined ? Math.round(num(d.sizeMegabytes)! / 102.4) / 10 : undefined,
            smartStatus: clean(d.smartStatus, 40),
            partitions: arr(d.partitions)
              .map(obj)
              .slice(0, 10)
              .map((p) =>
                compact({
                  name: clean(p.name, 80),
                  type: clean(p.partitionType, 40),
                  sizeGb: num(p.sizeMegabytes) !== undefined ? Math.round(num(p.sizeMegabytes)! / 102.4) / 10 : undefined,
                  percentUsed: num(p.percentUsed),
                  fileVault2State: clean(p.fileVault2State, 40),
                })
              ),
          })
        ),
    }),
    configurationProfiles: arr(rec.configurationProfiles)
      .map(obj)
      .slice(0, 200)
      .map((p) => compact({ name: clean(p.displayName, 120), identifier: clean(p.profileIdentifier, 160), installed: fmtDate(p.lastInstalled, tz) })),
    groups: arr(rec.groupMemberships)
      .map(obj)
      .slice(0, 300)
      .map((m) => compact({ id: clean(m.groupId, 20), name: clean(m.groupName, 120), smart: bool(m.smartGroup) })),
    extensionAttributes: eas,
    applicationCount: apps.length,
    applications: includeApps
      ? apps.slice(0, 500).map((a) => compact({ name: clean(a.name, 120), version: clean(a.version ?? a.shortVersion, 40), bundleId: clean(a.bundleId, 120) }))
      : undefined,
  });
}

// --- Fleet scans --------------------------------------------------------------------------------

async function scanFleet(ctx: Ctx, sections = SUMMARY_SECTIONS) {
  return listComputers(ctx, { sections });
}

// --- Tools --------------------------------------------------------------------------------------

/** MDM command states that mean the command has finished (successfully or not). */
const FINISHED_STATES = new Set(['ACKNOWLEDGED', 'ERROR', 'COMMAND_FORMAT_ERROR']);

export const COMPUTER_SPECS: ToolSpec[] = [
  {
    name: 'jamf_status',
    description:
      'Check a Jamf Pro instance (or "all"): the API client is accepted, the Jamf Pro version, how many Macs, how many have not checked in for 7 and 30 days, how many are unmanaged, the token lifetime left, the time taken and whether the instance is held after failures. Run it first when a Jamf answer looks wrong.',
    scope: 'one_or_all',
    untrusted: false,
    params: {},
    run: async (_args, ctx) => {
      const started = Date.now();
      const before = ctx.inst.state();
      if (before.hold) return { ok: false, state: before.hold };
      const version = clean(obj(await ctx.get('/api/v1/jamf-pro-version')).version, 40);
      const fleet = await scanFleet(ctx, ['GENERAL']);
      let stale7 = 0;
      let stale30 = 0;
      let never = 0;
      let unmanaged = 0;
      for (const r of fleet.items) {
        const g = obj(r.general);
        const d = daysAgo(lastContact(g));
        if (d === undefined) never++;
        else {
          if (d >= 7) stale7++;
          if (d >= 30) stale30++;
        }
        if (isManaged(g) === false) unmanaged++;
      }
      const state = ctx.inst.state();
      return compact({
        ok: true,
        jamfProVersion: version,
        inventoryApi: ctx.inst.inventoryVersion,
        computers: fleet.total,
        computersRead: fleet.truncated ? fleet.items.length : undefined,
        notCheckedIn7Days: stale7,
        notCheckedIn30Days: stale30,
        neverCheckedIn: never || undefined,
        unmanaged,
        tokenExpiresInSeconds: state.tokenExpiresInSeconds,
        elapsedMs: Date.now() - started,
      });
    },
  },
  {
    name: 'jamf_search_computers',
    description:
      'Find Macs by name (contains), serial number, username, email or last IP address. With field "auto" (default) an IP address searches IPs, text with @ searches email, anything else searches name, serial and username. instance "all" searches every customer, for a serial number when the customer is not known. One line per Mac: name, serial, model, macOS, user, last check-in, managed.',
    scope: 'one_or_all',
    params: {
      query: { type: 'string', description: 'Text to find (no quotes, commas, semicolons, brackets, =, <, >, ! or *).', required: true, maxLength: 100, pattern: SEARCH_VALUE_RE },
      field: { type: 'string', description: 'What to search.', enum: ['auto', 'name', 'serial', 'username', 'email', 'ip'], default: 'auto' },
      limit: { type: 'int', description: 'Most Macs returned (default 50).', min: 1, max: 200, default: 50 },
    },
    run: async (args, ctx) => {
      const q = args.query as string;
      let field = args.field as string;
      if (field === 'auto') field = /^\d{1,3}(\.\d{1,3}){3}$/.test(q) ? 'ip' : q.includes('@') ? 'email' : 'any';
      const filters: Record<string, string> = {
        name: `general.name==${rsqlValue(q, 'contains')}`,
        serial: `hardware.serialNumber==${rsqlValue(q)}`,
        username: `userAndLocation.username==${rsqlValue(q)}`,
        email: `userAndLocation.email==${rsqlValue(q)}`,
        ip: `general.lastIpAddress==${rsqlValue(q)}`,
      };
      const filter = field === 'any' ? [filters.name, filters.serial, filters.username].join(',') : filters[field];
      const page = await listComputers(ctx, { sections: SUMMARY_SECTIONS, filter, maxItems: args.limit as number });
      return compact({
        searched: field === 'any' ? 'name, serial, username' : field,
        total: page.total,
        truncated: page.truncated || undefined,
        computers: page.items.map((r) => computerSummary(r, ctx.timeZone)),
      });
    },
  },
  {
    name: 'jamf_get_computer',
    description:
      'One Mac in full, by id, serial or exact name: hardware, macOS (with Rapid Security Response), user and location, MDM state (supervised, ADE, MDM profile expiry), FileVault status (never keys), security settings (SIP, Gatekeeper, firewall, Activation Lock, bootstrap token), storage, installed configuration profiles, group memberships, extension attribute values (secret ones hidden) and an application count (include_applications lists them).',
    scope: 'one',
    params: {
      id: ID_PARAM,
      serial: { type: 'string', description: 'Serial number.', maxLength: 40, pattern: SEARCH_VALUE_RE },
      name: { type: 'string', description: 'Exact computer name.', maxLength: 120, pattern: SEARCH_VALUE_RE },
      include_applications: { type: 'boolean', description: 'List installed applications (name, version, bundle ID; up to 500).', default: false },
    },
    run: async (args, ctx) => {
      const found = await resolveComputer(ctx, args);
      if (!found.id) {
        return found.matches?.length
          ? { message: 'More than one Mac matches; call again with an id.', matches: found.matches }
          : { message: 'No Mac matches.', matches: [] };
      }
      const rec = await getComputerDetail(ctx, found.id);
      const [departments, buildings] = await Promise.all([
        nameMap(ctx, '/api/v1/departments', 'Read Departments'),
        nameMap(ctx, '/api/v1/buildings', 'Read Buildings'),
      ]);
      return { computer: formatDetail(rec, ctx, departments, buildings, args.include_applications === true) };
    },
  },
  {
    name: 'jamf_list_stale_computers',
    description:
      'Macs that have not checked in with Jamf Pro for `days` or more (default 30), oldest first, and Macs that are not managed. Use for lost, retired or broken Macs, or Macs whose MDM enrolment has failed.',
    scope: 'one',
    params: {
      days: { type: 'int', description: 'Days since the last check-in (default 30).', min: 1, max: 3650, default: 30 },
      include_unmanaged: { type: 'boolean', description: 'Also list unmanaged Macs, whatever their check-in (default true).', default: true },
      limit: { type: 'int', description: 'Most Macs listed (default 100).', min: 1, max: 500, default: 100 },
    },
    run: async (args, ctx) => {
      const days = args.days as number;
      const fleet = await scanFleet(ctx);
      const rows = fleet.items.map((r) => ({ r, d: daysAgo(lastContact(obj(r.general))), managed: isManaged(obj(r.general)) }));
      const stale = rows.filter((x) => x.d === undefined || x.d >= days).sort((a, b) => (b.d ?? Infinity) - (a.d ?? Infinity));
      const unmanaged = args.include_unmanaged ? rows.filter((x) => x.managed === false) : [];
      const limit = args.limit as number;
      return compact({
        computers: fleet.total,
        scanned: fleet.items.length,
        scanTruncated: fleet.truncated || undefined,
        staleCount: stale.length,
        stale: stale.slice(0, limit).map((x) => computerSummary(x.r, ctx.timeZone)),
        unmanagedCount: args.include_unmanaged ? unmanaged.length : undefined,
        unmanaged: unmanaged.slice(0, limit).map((x) => computerSummary(x.r, ctx.timeZone)),
      });
    },
  },
  {
    name: 'jamf_os_summary',
    description:
      'macOS versions across the fleet: how many Macs run each version and each major release, and (with below_version) the Macs older than that version, for patch and end-of-life checks.',
    scope: 'one',
    params: {
      below_version: { type: 'string', description: 'List Macs on a version older than this, e.g. "15.5" or "14".', maxLength: 20, pattern: /^\d+(\.\d+){0,2}$/ },
      limit: { type: 'int', description: 'Most Macs listed under below_version (default 100).', min: 1, max: 500, default: 100 },
    },
    run: async (args, ctx) => {
      const fleet = await scanFleet(ctx);
      const byVersion = new Map<string, number>();
      const byMajor = new Map<string, number>();
      for (const r of fleet.items) {
        const v = clean(obj(r.operatingSystem).version, 40) ?? 'unknown';
        byVersion.set(v, (byVersion.get(v) ?? 0) + 1);
        const major = v === 'unknown' ? v : v.split('.')[0];
        byMajor.set(major, (byMajor.get(major) ?? 0) + 1);
      }
      const sortDesc = (m: Map<string, number>) =>
        [...m.entries()].sort((a, b) => (a[0] === 'unknown' ? 1 : b[0] === 'unknown' ? -1 : compareVersions(b[0], a[0]))).map(([version, count]) => ({ version, count }));
      const below = args.below_version as string | undefined;
      const older = below
        ? fleet.items.filter((r) => {
            const v = clean(obj(r.operatingSystem).version, 40);
            return v !== undefined && compareVersions(v, below) < 0;
          })
        : [];
      return compact({
        computers: fleet.total,
        scanned: fleet.items.length,
        scanTruncated: fleet.truncated || undefined,
        byMajor: sortDesc(byMajor),
        byVersion: sortDesc(byVersion),
        belowVersion: below,
        olderCount: below ? older.length : undefined,
        older: older.slice(0, args.limit as number).map((r) => computerSummary(r, ctx.timeZone)),
      });
    },
  },
  {
    name: 'jamf_find_application',
    description:
      'Which Macs have an application installed (name contains `name`, e.g. "Chrome" or "Teams"), with the versions found and how many Macs run each, and the Macs (name, serial, user, version). Scans the whole fleet\'s application inventory.',
    scope: 'one',
    params: {
      name: { type: 'string', description: 'Application name, or part of it (".app" is optional).', required: true, maxLength: 80, pattern: SEARCH_VALUE_RE },
      limit: { type: 'int', description: 'Most Macs listed (default 100).', min: 1, max: 500, default: 100 },
    },
    run: async (args, ctx) => {
      const needle = (args.name as string).replace(/\.app$/i, '');
      const fleet = await listComputers(ctx, { sections: [...SUMMARY_SECTIONS, 'APPLICATIONS'] });
      const versions = new Map<string, number>();
      const matches: Obj[] = [];
      const names = new Set<string>();
      for (const r of fleet.items) {
        // One entry per Mac, application and version; other copies of it on the same Mac are
        // listed under alsoAt, so counts are Macs, not installations.
        const seen = new Map<string, Obj>();
        for (const a of arr(r.applications).map(obj)) {
          if (!contains(a.name, needle)) continue;
          const appName = clean(a.name, 120) ?? '';
          const version = clean(a.version ?? a.shortVersion, 40) ?? 'unknown';
          const path = clean(a.path, 200);
          const key = `${appName} ${version}`;
          const prev = seen.get(key);
          if (prev) {
            if (path) prev.alsoAt = [...((prev.alsoAt as string[] | undefined) ?? []), path].slice(0, 5);
            continue;
          }
          names.add(appName);
          versions.set(key, (versions.get(key) ?? 0) + 1);
          const m: Obj = { ...computerSummary(r, ctx.timeZone), application: appName, version, path };
          seen.set(key, m);
          matches.push(m);
        }
      }
      return compact({
        computers: fleet.total,
        scanned: fleet.items.length,
        scanTruncated: fleet.truncated || undefined,
        applications: [...names].sort(),
        macsWithIt: new Set(matches.map((m) => m.id)).size,
        versions: [...versions.entries()].sort((a, b) => b[1] - a[1]).map(([v, count]) => ({ version: v, count })),
        computersList: matches.slice(0, args.limit as number),
      });
    },
  },
  {
    name: 'jamf_get_computer_history',
    description:
      "One Mac's history from Jamf Pro (by id): policy runs (completed and failed, newest first), MDM commands completed, pending and failed, and user and location changes. Use for 'why did the policy not install' or 'is a command stuck'.",
    scope: 'one',
    params: {
      id: { ...ID_PARAM, required: true },
      limit: { type: 'int', description: 'Most entries per section (default 30).', min: 1, max: 200, default: 30 },
    },
    run: async (args, ctx) => {
      const body = obj(await ctx.get(`/JSSResource/computerhistory/id/${args.id}`, [], PRIV_COMPUTERS));
      const h = obj(body.computer_history ?? body);
      const limit = args.limit as number;
      const tz = ctx.timeZone;
      // Classic JSON sometimes wraps each list item in a one-key object ({"policy_log": {...}}).
      const items = (v: unknown, key: string): Obj[] =>
        (Array.isArray(v) ? v : obj(v)[key] !== undefined ? [obj(v)[key]].flat() : []).map((x) => {
          const o = obj(x);
          return o[key] !== undefined ? obj(o[key]) : o;
        });
      const when = (o: Obj, k: string) => num(o[`${k}_epoch`]) ?? toMs(o[`${k}_utc`]) ?? toMs(o[k]);
      const newest = (list: Obj[], k: string) => [...list].sort((a, b) => (when(b, k) ?? 0) - (when(a, k) ?? 0));
      const at = (o: Obj, k: string) => fmtDate(num(o[`${k}_epoch`]) ?? o[`${k}_utc`] ?? o[k], tz);

      const policyLogs = newest(items(h.policy_logs, 'policy_log'), 'date_time');
      const cmds = obj(h.commands);
      const general = obj(h.general);
      return compact({
        computer: compact({ id: clean(general.id, 20), name: clean(general.name, 120), serial: clean(general.serial_number, 40) }),
        policyLogs: policyLogs.slice(0, limit).map((p) =>
          compact({ policyId: clean(p.policy_id, 20), policy: clean(p.policy_name, 160), status: clean(p.status, 40), user: clean(p.username, 80), at: at(p, 'date_time') })
        ),
        failedPolicyRuns: policyLogs.filter((p) => /fail/i.test(String(p.status ?? ''))).length,
        commandsPending: newest(items(cmds.pending, 'command'), 'issued')
          .slice(0, limit)
          .map((c) => compact({ command: clean(c.name, 120), status: clean(c.status, 60), issued: at(c, 'issued'), lastPush: at(c, 'last_push') })),
        commandsFailed: newest(items(cmds.failed, 'command'), 'failed')
          .slice(0, limit)
          .map((c) => compact({ command: clean(c.name, 120), status: clean(c.status, 300), issued: at(c, 'issued'), failed: at(c, 'failed') })),
        commandsCompleted: newest(items(cmds.completed, 'command'), 'completed')
          .slice(0, limit)
          .map((c) => compact({ command: clean(c.name, 120), completed: at(c, 'completed'), user: clean(c.username, 80) })),
        userLocationHistory: newest(items(h.user_location, 'location'), 'date_time')
          .slice(0, limit)
          .map((l) => compact({ at: at(l, 'date_time'), username: clean(l.username, 80), realName: clean(l.full_name, 120), email: clean(l.email_address, 120), department: clean(l.department, 80), building: clean(l.building, 80) })),
      });
    },
  },
  {
    name: 'jamf_list_mdm_commands',
    description:
      'MDM commands sent in the last `days` (default 7), newest first: by default only open ones (pending or not now) and failed ones. Give computer_id for one Mac, or leave it out for the whole instance (each command shows the Mac it was sent to).',
    scope: 'one',
    params: {
      computer_id: { ...ID_PARAM, description: 'Only this Mac (Jamf Pro computer ID).' },
      state: { type: 'string', description: 'Which commands: open (pending and failed, default), pending, failed, completed or any.', enum: ['open', 'pending', 'failed', 'completed', 'any'], default: 'open' },
      days: { type: 'int', description: 'How far back (default 7).', min: 1, max: 90, default: 7 },
      limit: { type: 'int', description: 'Most commands listed (default 100).', min: 1, max: 500, default: 100 },
    },
    run: async (args, ctx) => {
      const PRIV = 'View MDM command information in Jamf Pro API';
      const since = new Date(Date.now() - (args.days as number) * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z');
      const filters = [`dateSent=ge=${since}`];
      let only: Obj | undefined;
      if (typeof args.computer_id === 'string') {
        const rec = await getComputerDetail(ctx, args.computer_id);
        const g = obj(rec.general);
        const mid = clean(g.managementId, 60);
        if (!mid || !/^[0-9A-Fa-f-]{36}$/.test(mid)) return { message: 'This Mac has no MDM management ID (it may not be MDM enrolled).', commands: [] };
        filters.push(`clientManagementId==${mid}`);
        only = compact({ id: args.computer_id as string, name: clean(g.name, 120) });
      }
      const wanted: Record<string, string[] | undefined> = {
        open: ['PENDING', 'NOT_NOW', 'ERROR', 'COMMAND_FORMAT_ERROR'],
        pending: ['PENDING', 'NOT_NOW'],
        failed: ['ERROR', 'COMMAND_FORMAT_ERROR'],
        completed: ['ACKNOWLEDGED'],
        any: undefined,
      };
      const states = wanted[args.state as string];
      const limit = args.limit as number;
      const found: Obj[] = [];
      let total = 0;
      let read = 0;
      for (let page = 0; page < 20 && found.length < limit; page++) {
        const body = obj(
          await ctx.get(
            '/api/v2/mdm/commands',
            [['page', page], ['page-size', 200], ['sort', 'dateSent:desc'], ['filter', filters.join(';')]],
            PRIV
          )
        );
        total = num(body.totalCount) ?? total;
        const results = arr(body.results).map(obj);
        read += results.length;
        for (const c of results) {
          const state = String(c.commandState ?? c.status ?? '').toUpperCase();
          if (!states || states.includes(state)) found.push(c);
        }
        if (results.length < 200 || read >= total) break;
      }

      // Name the Macs for an instance-wide list (one inventory read, only when needed).
      const names = new Map<string, Obj>();
      if (!only && found.length) {
        const fleet = await listComputers(ctx, { sections: ['GENERAL', 'HARDWARE'] });
        for (const r of fleet.items) {
          const mid = clean(obj(r.general).managementId, 60);
          if (mid) names.set(mid.toLowerCase(), compact({ id: clean(r.id, 20), name: clean(obj(r.general).name, 120), serial: clean(obj(r.hardware).serialNumber, 40) }));
        }
      }
      return compact({
        computer: only,
        since: fmtDate(since, ctx.timeZone),
        state: args.state,
        sentInPeriod: total,
        matching: found.length,
        commands: found.slice(0, limit).map((c) => {
          const client = obj(c.client);
          const mid = clean(client.managementId, 60);
          const command = clean(c.commandType ?? c.command, 80);
          const state = clean(c.commandState ?? c.status, 40);
          // Jamf fills dateCompleted on every command: the finish time once it is done, else the
          // time it was last updated (the epoch when never). Label it by what it is.
          const updatedMs = toMs(c.dateCompleted);
          const updated = updatedMs !== undefined && updatedMs > Date.UTC(2001, 0, 1) ? fmtDate(c.dateCompleted, ctx.timeZone) : undefined;
          const finished = state !== undefined && FINISHED_STATES.has(state.toUpperCase());
          // profileId holds the ID of the item the command is about: an app for app installs.
          const itemId = clean(c.profileId, 20);
          const isApp = command !== undefined && /APPLICATION/i.test(command);
          return compact({
            command,
            state,
            sent: fmtDate(c.dateSent, ctx.timeZone),
            completed: finished ? updated : undefined,
            lastUpdated: finished ? undefined : updated,
            error: clean(c.commandError ?? c.errorMessage, 300),
            clientType: clean(client.clientType, 40),
            computer: only ? undefined : mid ? names.get(mid.toLowerCase()) ?? { managementId: mid } : undefined,
            appId: isApp ? itemId : undefined,
            profileId: isApp ? undefined : itemId,
          });
        }),
      });
    },
  },
];
