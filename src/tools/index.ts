import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { COMPUTER_SPECS } from './computers.js';
import { MANAGEMENT_SPECS } from './management.js';
import { buildTool, runSpec } from './spec.js';
import type { ToolSpec } from './spec.js';
import { compact } from './shared.js';

const LIST_INSTANCES: ToolSpec = {
  name: 'jamf_list_instances',
  description:
    'The Jamf Pro instances (one per customer) this server can ask: the name to pass as `instance`, its label, host name and linked Autotask company ID. No network call. Run it first to pick the instance.',
  scope: 'none',
  untrusted: false,
  params: {},
  runGlobal: async (_args, reg) => ({
    count: reg.instances.length,
    timeZone: reg.config.timeZone,
    instances: reg.instances.map((i) => {
      const s = i.state();
      return compact({
        name: i.name,
        label: i.config.label,
        host: new URL(i.config.base).host,
        autotaskCompanyId: i.config.autotaskId,
        held: s.hold ? `${s.hold.kind} (${s.hold.secondsLeft} s left)` : undefined,
      });
    }),
  }),
};

export const ALL_SPECS: ToolSpec[] = [LIST_INSTANCES, ...COMPUTER_SPECS, ...MANAGEMENT_SPECS];

/** For the MCP host's `read_tools`. There are no write tools. */
export const READ_TOOL_NAMES: readonly string[] = ALL_SPECS.map((s) => s.name);

export function listTools(instanceNames: readonly string[]): Tool[] {
  return ALL_SPECS.map((s) => buildTool(s, instanceNames));
}

const SPEC_BY_NAME = new Map(ALL_SPECS.map((s) => [s.name, s]));

export async function dispatchToolCall(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  const spec = SPEC_BY_NAME.get(name);
  if (!spec) return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
  return runSpec(spec, args);
}
