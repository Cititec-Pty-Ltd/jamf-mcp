import { JamfError } from '../instance.js';
import type { Params } from '../instance.js';
import type { Ctx } from './spec.js';
import { arr, bool, clean, compact, daysAgo, fmtDate, num, obj } from './shared.js';
import type { Obj } from './shared.js';

/**
 * Computer inventory through the Jamf Pro API. /api/v4/computers-inventory is current
 * (v1-v3 are deprecated); older Jamf Pro servers only have v1, so a 404 on v4 switches
 * that instance to v1 and remembers it. The record shapes are the same for the fields
 * read here, except a few renamed dates, which are read under both names.
 */

export const PRIV_COMPUTERS = 'Read Computers';
/** Page size asked of the inventory list. */
export const PAGE_SIZE = 200;
/** Most computers read by a tool that scans the whole fleet. */
export const MAX_SCAN = 5000;

export type Section =
  | 'GENERAL'
  | 'HARDWARE'
  | 'OPERATING_SYSTEM'
  | 'USER_AND_LOCATION'
  | 'DISK_ENCRYPTION'
  | 'SECURITY'
  | 'STORAGE'
  | 'APPLICATIONS'
  | 'CONFIGURATION_PROFILES'
  | 'GROUP_MEMBERSHIPS'
  | 'EXTENSION_ATTRIBUTES';

export const SUMMARY_SECTIONS: Section[] = ['GENERAL', 'HARDWARE', 'OPERATING_SYSTEM', 'USER_AND_LOCATION'];

/** The inventory API version this instance answers, probed once with a one-row list. */
async function ensureVersion(ctx: Ctx): Promise<'v4' | 'v1'> {
  if (ctx.inst.inventoryVersion) return ctx.inst.inventoryVersion;
  const probe: Params = [['section', 'GENERAL'], ['page', 0], ['page-size', 1]];
  try {
    await ctx.get('/api/v4/computers-inventory', probe, PRIV_COMPUTERS);
    ctx.inst.inventoryVersion = 'v4';
  } catch (err) {
    if (!(err instanceof JamfError && err.kind === 'not_found')) throw err;
    ctx.inst.inventoryVersion = 'v1';
  }
  return ctx.inst.inventoryVersion;
}

async function withVersion<T>(ctx: Ctx, fn: (version: 'v4' | 'v1') => Promise<T>): Promise<T> {
  return fn(await ensureVersion(ctx));
}

export interface InventoryPage {
  total: number;
  items: Obj[];
  /** True when more matched than were read. */
  truncated: boolean;
}

/** Reads computers page by page until `maxItems` (or all) are read. */
export async function listComputers(
  ctx: Ctx,
  opts: { sections: Section[]; filter?: string; sort?: string; maxItems?: number }
): Promise<InventoryPage> {
  const maxItems = Math.min(opts.maxItems ?? MAX_SCAN, MAX_SCAN);
  return withVersion(ctx, async (version) => {
    const items: Obj[] = [];
    let total = 0;
    for (let page = 0; ; page++) {
      const size = Math.min(PAGE_SIZE, Math.max(1, maxItems - items.length));
      const params: Params = [
        ...opts.sections.map((s) => ['section', s] as [string, string]),
        ['page', page],
        ['page-size', size],
        ['sort', opts.sort ?? 'general.name:asc'],
        ...(opts.filter ? ([['filter', opts.filter]] as Params) : []),
      ];
      const body = obj(await ctx.get(`/api/${version}/computers-inventory`, params, PRIV_COMPUTERS));
      total = num(body.totalCount) ?? total;
      const results = arr(body.results).map(obj);
      items.push(...results);
      if (results.length < size || items.length >= total || items.length >= maxItems) break;
    }
    return { total: Math.max(total, items.length), items: items.slice(0, maxItems), truncated: total > items.length };
  });
}

/** Just the number of computers matching `filter` (one request). */
export async function countComputers(ctx: Ctx, filter?: string): Promise<number> {
  return withVersion(ctx, async (version) => {
    const params: Params = [['section', 'GENERAL'], ['page', 0], ['page-size', 1], ...(filter ? ([['filter', filter]] as Params) : [])];
    const body = obj(await ctx.get(`/api/${version}/computers-inventory`, params, PRIV_COMPUTERS));
    return num(body.totalCount) ?? 0;
  });
}

/** One computer with every section. */
export async function getComputerDetail(ctx: Ctx, id: string): Promise<Obj> {
  if (!/^\d{1,12}$/.test(id)) throw new Error('bad computer id');
  return withVersion(ctx, async (version) => obj(await ctx.get(`/api/${version}/computers-inventory-detail/${id}`, [], PRIV_COMPUTERS)));
}

// --- RSQL ---------------------------------------------------------------------------------------

/** Characters allowed in a search value (no quotes, backslashes or RSQL operators). */
export const SEARCH_VALUE_RE = /^[^"\\;,()=!<>*]+$/;

/** A quoted RSQL value. The caller has already checked it against SEARCH_VALUE_RE. */
export function rsqlValue(s: string, wildcard: 'none' | 'contains' | 'prefix' = 'none'): string {
  const v = wildcard === 'contains' ? `*${s}*` : wildcard === 'prefix' ? `${s}*` : s;
  return `"${v}"`;
}

// --- Fields -------------------------------------------------------------------------------------

export function lastContact(general: Obj): unknown {
  return general.lastContact ?? general.lastContactTime ?? general.lastCheckIn;
}

export function lastInventory(general: Obj): unknown {
  return general.lastInventoryUpdate ?? general.reportDate ?? general.lastReportDate;
}

export function lastIp(general: Obj): string | undefined {
  return clean(general.lastIpAddress) ?? clean(general.lastReportedIpV4) ?? clean(general.lastReportedIp) ?? clean(general.lastReportedIpV6);
}

export function isManaged(general: Obj): boolean | undefined {
  return bool(obj(general.remoteManagement).managed) ?? bool(general.managed);
}

export function osVersion(os: Obj): string | undefined {
  return clean(os.version, 40);
}

/** One line per computer, as used by every list tool. */
export function computerSummary(rec: Obj, timeZone: string, now = Date.now()): Obj {
  const g = obj(rec.general);
  const h = obj(rec.hardware);
  const os = obj(rec.operatingSystem);
  const u = obj(rec.userAndLocation);
  const contact = lastContact(g);
  return compact({
    id: clean(rec.id, 20),
    name: clean(g.name, 120),
    serial: clean(h.serialNumber, 40),
    model: clean(h.model, 80),
    macOS: osVersion(os),
    user: clean(u.username, 80),
    realName: clean(u.realname ?? u.realName, 120),
    email: clean(u.email, 120),
    lastContact: fmtDate(contact, timeZone),
    daysSinceContact: daysAgo(contact, now),
    lastIp: lastIp(g),
    managed: isManaged(g),
    assetTag: clean(g.assetTag, 60),
  });
}
