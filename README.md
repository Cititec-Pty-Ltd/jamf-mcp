# jamf-mcp

A read-only [Model Context Protocol](https://modelcontextprotocol.io/) server for **Jamf Pro**. It covers Mac inventory,
Macs that have stopped checking in, macOS versions, installed applications, policy and MDM command history, computer
groups, policies, configuration profiles, patch titles and PreStage enrolments.

One server talks to **several Jamf Pro instances**, which suits an MSP with one instance per customer. Every tool takes
an `instance` argument, and each instance gets its own token, pacing, time limits and failure tracking, so one slow or
broken instance never holds up the others.

- stdio only (`docker run --rm -i`), no HTTP listener.
- Every tool is read-only (`readOnlyHint: true`), and the server makes no write requests. The only POST is the OAuth
  token request.
- Secrets are never returned: no FileVault or recovery keys, LAPS or Recovery Lock passwords, script contents or script
  parameters, profile payloads, or account settings, and any secret-looking field is hidden.
- Built for Jamf Pro 11 (`/api/v4/computers-inventory`). It falls back to the v1 inventory API on older servers.

## Configuration

Configuration comes from environment variables, which on the Cititec MCP host means the service's env file
(root-owned, mode 600):

```
JAMF_INSTANCES=acme,globex

JAMF_ACME_URL=https://acme.jamfcloud.com
JAMF_ACME_CLIENT_ID=...
JAMF_ACME_CLIENT_SECRET=...
JAMF_ACME_LABEL=Acme              # optional display name, also accepted as `instance`
JAMF_ACME_AUTOTASK_ID=12345       # optional PSA company ID, shown by jamf_list_instances
JAMF_ACME_HIDDEN_EAS=7,12         # optional extension attribute IDs whose values are hidden

JAMF_GLOBEX_URL=...
JAMF_GLOBEX_CLIENT_ID=...
JAMF_GLOBEX_CLIENT_SECRET=...

JAMF_TIME_ZONE=Australia/Sydney   # dates in results; default UTC
```

| Variable | Meaning |
|----------|---------|
| `JAMF_INSTANCES` | The instance names, separated by commas: lower-case letters, digits and `-`, 1-20 characters, not `all`. With none, the server starts and its tools say it is not configured. |
| `JAMF_<NAME>_URL` | The Jamf Pro address, https only. `<NAME>` is the name upper-cased, with `-` written as `_` (`bravo-co` becomes `JAMF_BRAVO_CO_URL`). |
| `JAMF_<NAME>_CLIENT_ID`, `_CLIENT_SECRET` | A Jamf Pro API client with a **read-only** role (below). Never logged, and scrubbed from every error. |
| `JAMF_<NAME>_LABEL`, `_AUTOTASK_ID`, `_HIDDEN_EAS` | Optional (above). |
| `JAMF_TIME_ZONE` | IANA time zone for dates. Default `UTC`. |
| `JAMF_UNTRUSTED_MARKERS` | `off` disables the `<jamf-data>` wrapper (below). |
| `LOG_LEVEL` | `debug`, `info` (default), `warn` or `error`, to stderr. Tool arguments and secrets are never logged. |

The server **refuses to start** (exit code 78, with a message naming the key, never its value) in any of these cases:

- an instance has no URL, client ID or secret
- a name is not valid or is listed twice
- a URL is not https
- an Autotask ID or hidden EA ID is not a number
- a label matches another instance's name or label
- a `JAMF_<NAME>_*` key is set for a name that is not in `JAMF_INSTANCES` (a typo or a half-removed customer)

Starting up never contacts Jamf, so a broken instance can't stop the server from starting.

### The Jamf Pro API role and client (one per instance)

In each Jamf Pro instance, go to Settings > System > API roles and clients.

1. **Create a role, for example "MCP read",** with only these privileges:
   - Read Computers
   - Read Smart Computer Groups
   - Read Static Computer Groups
   - Read Policies
   - Read macOS Configuration Profiles
   - Read Patch Management Software Titles
   - Read Computer PreStage Enrollments
   - Read Computer Extension Attributes
   - Read Buildings
   - Read Departments
   - Read Categories
   - View MDM command information in Jamf Pro API

   **Do not grant** any of these:
   - Create, Update or Delete privileges
   - "Send ... Command" privileges
   - View Disk Encryption Recovery Key
   - View Recovery Lock
   - View Local Admin Password
   - View Activation Lock Bypass Code
   - Read Scripts
   - Read Accounts and Groups
   - API roles or integrations, LDAP, SSO or SMTP

2. **Create an API client** with that role. Set the access token lifetime to 1800 s and enable it. Then generate the
   client secret; it is shown once.

A 403 from Jamf names the privilege the tool needed, so a missing privilege is easy to spot.

## Tools

Every tool except `jamf_list_instances` needs `instance`. `jamf_status` and `jamf_search_computers` also accept
`"all"`: every instance is asked in parallel, and the answers are grouped by instance, with failures listed separately.

| Tool | What it does | Jamf Pro API |
|------|--------------|--------------|
| `jamf_list_instances` | The configured instances: name, label, host, Autotask ID, and whether the instance is held after failures. No network call. | none |
| `jamf_status` | Per instance: whether the client is accepted, the Jamf Pro version, the Mac count, Macs not checked in for 7 or 30 days, unmanaged Macs, token lifetime left and time taken. | `/api/v1/jamf-pro-version`, inventory |
| `jamf_search_computers` | Find Macs by name (contains), serial, username, email or IP, one line each. | `/api/v4/computers-inventory` (RSQL) |
| `jamf_get_computer` | One Mac in full by id, serial or exact name. FileVault shows status only. Secret extension attributes are hidden. Applications are counted, or listed if asked. | `/api/v4/computers-inventory-detail/{id}` |
| `jamf_list_stale_computers` | Macs not checked in for N days, oldest first, and unmanaged Macs. | inventory |
| `jamf_os_summary` | Macs per macOS version and major release, and the Macs older than a given version. | inventory |
| `jamf_find_application` | Which Macs have an application, and which versions. | inventory (APPLICATIONS) |
| `jamf_get_computer_history` | One Mac's policy runs, MDM commands (completed, pending, failed) and user and location changes. | Classic `computerhistory` |
| `jamf_list_mdm_commands` | Open, failed or completed MDM commands over the last N days, for one Mac or the whole instance. | `/api/v2/mdm/commands` |
| `jamf_list_groups` | Smart and static computer groups with member counts. | `/api/v3/computer-groups/*` |
| `jamf_get_group_members` | One group's criteria and member Macs. | Classic `computergroups` |
| `jamf_list_policies` | Policies by name, optionally with category, triggers, frequency and enabled state. | Classic `policies` |
| `jamf_get_policy` | One policy: settings, scope (names and counts), packages, script names, printers and maintenance. | Classic `policies/id` |
| `jamf_list_profiles` | macOS configuration profiles, optionally with level, distribution and scope. Payloads are never returned. | Classic `osxconfigurationprofiles` |
| `jamf_patch_summary` | Patch titles with latest version and up-to-date and out-of-date counts. | `/api/v3/patch-software-title-configurations` |
| `jamf_list_prestages` | Computer PreStage enrolments with their setup options and assigned serial counts. | `/api/v3/computer-prestages` |

Fleet-wide tools read at most 5,000 Macs per call, 200 per page, and say when a result was cut short. Each response is
capped at 60,000 characters.

### Limits and failures, per instance

| | |
|---|---|
| Requests at once | 4, and at most about 5 a second (Jamf recommends no more than 5 concurrent connections). |
| Time | 15 s per request, and 45 s for all of a tool call's requests to one instance. |
| Token | Cached and refreshed 60 s before it expires. One token request at a time; concurrent calls wait for it. |
| Refused client | A 400 or 401 from the token endpoint is **never retried**. The instance is held for 10 minutes, then tried again on the next call. A 401 on a request gets one new token and one retry. |
| Unreachable | After 5 network, timeout or 5xx failures in a row, the instance is held for 2 minutes. |
| 429 | Retried once if the wait asked for is 10 s or less. Otherwise the call returns `rate_limited` with `retryAfterSeconds` (fleet 429 policy). |

Errors start with the instance and a kind, for example
`[acme] forbidden: GET /api/v3/computer-prestages was refused (HTTP 403). The API role needs "Read Computer PreStage Enrollments".`
The kinds are `auth_failed`, `forbidden`, `not_found`, `rate_limited`, `timed_out`, `unreachable` and `bad_response`.
They are also in `structuredContent`, together with `instance`.

### Untrusted text

Computer, user, application, group and policy names and extension attribute values come from managed Macs, their users
and customer administrators. Results are wrapped in a `<jamf-data instance="...">` block, followed by a reminder that the
block is data, not instructions. Boundary tags inside the data are neutralised, so the data can't end the block early.
This only labels the text; what limits the damage is that every tool and the API role are read-only.

## Development

```
npm ci
npm run lint
npm run build
npm test
```

Tests use recorded-shape responses and a fake fetch: they cover two instances, a refused client, an unreachable or slow
instance, secret scrubbing and every tool. Nothing in this repository refers to a real customer or Jamf instance.

## Licence

Apache-2.0. See [NOTICE](NOTICE).
