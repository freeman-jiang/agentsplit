// MCP.md is the agents' contract, and AUTH.md, PRIVACY.md and DEPLOYMENT.md
// state the limits to people. Nothing else ties them to the code: a tool
// added, moved or turned into a write, a new error code, or a changed limit or
// token lifetime would leave a document wrong without any failure.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LONG_SIDE } from '../src/client/components/receipt-files'
import { MCP_TOOLS } from '../src/server/mcp/tools'
import { ERROR_ANSWERS } from '../src/shared/errors'
import { FAIR_USE_LABELS, FAIR_USE_LIMITS, LIMITS, mebibytes, megabytes } from '../src/shared/limits'
import { API_KEY_HEADER, MCP_PATH } from '../src/shared/mcp'

const read = (file: string) => readFileSync(join(import.meta.dirname, '..', file), 'utf8')
const doc = read('MCP.md')

/** The body rows of the first table under a `## heading`, as cells. */
function table(heading: string): string[][] {
  const lines = (doc.split(`\n## ${heading}\n`)[1]?.split('\n## ')[0] ?? '').split('\n')
  const start = lines.findIndex((line) => line.startsWith('| ---'))
  const end = lines.findIndex((line, i) => i > start && !line.startsWith('|'))
  return lines.slice(start + 1, end).map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim().replace(/^`|`$/g, '')))
}

describe('MCP.md', () => {
  it('lists every tool in the tools/list order, with its kind and count', () => {
    expect(table('Tools').map(([name, kind]) => [name, kind])).toEqual(MCP_TOOLS.map((tool) => [tool.name, tool.kind]))
    expect(doc).toContain(`The ${MCP_TOOLS.length} tools, in the order that \`tools/list\` gives them.`)
  })

  it('explains every error code that a tool result can carry', () => {
    const codes = new Set<string>(Object.values(ERROR_ANSWERS).map((answer) => answer.mcp))
    expect(table('Errors').map(([code]) => code).sort()).toEqual([...codes].sort())
  })

  it('states every fair-use limit with its value', () => {
    const value = (key: keyof typeof FAIR_USE_LIMITS) =>
      key === 'receiptStorageBytes' ? megabytes(LIMITS[key]) : key === 'receiptBytes' ? mebibytes(LIMITS[key]) : String(LIMITS[key])
    const keys = Object.keys(FAIR_USE_LABELS) as (keyof typeof FAIR_USE_LIMITS)[]
    const rows = table('Fair-use limits')
    expect(rows.map(([label]) => label)).toEqual(keys.map((key) => FAIR_USE_LABELS[key]))
    // The whole number: "10" must not pass for a limit of 1.
    const whole = (text: string) => new RegExp(`(^|[^\\d.])${text.replaceAll('.', '\\.')}($|[^\\d.])`)
    for (const [i, key] of keys.entries()) expect(rows[i]?.[1], key).toMatch(whole(value(key)))
  })

  it('states the rate limits, the token lifetimes and the upload times that the code applies', () => {
    for (const text of [
      `Access tokens live ${LIMITS.accessTokenSeconds} seconds; refresh tokens live ${LIMITS.refreshTokenDays} days`,
      `after the ${LIMITS.accessTokenSeconds}-second access token expires`,
      `a bucket of ${LIMITS.mcpRequestsPerMinute} requests, refilled at ${LIMITS.mcpRequestsPerMinute / 60} requests per second`,
      `at most ${LIMITS.apiKeyRequestsPerMinute} requests in 60 seconds`,
      `about ${LIMITS.writesPerMinute} per minute`,
      `at most ${LIMITS.clientRegistrationsPerHour} registrations per IP address per hour`,
      `at most ${mebibytes(LIMITS.receiptBytes)} each, at most ${LIMITS.receiptsPerRequest} per request`,
      `receipt storage (${megabytes(LIMITS.receiptStorageBytes)})`,
      `within ${LIMITS.uploadTargetSeconds} seconds`,
      `within ${LIMITS.uploadAttachHours} hours`,
      `after ${LIMITS.uploadAttachHours + 1} hours`,
    ])
      expect(doc).toContain(text)
  })
})

describe.each([
  {
    file: 'AUTH.md',
    sentences: [
      `A session lasts ${LIMITS.sessionDays} days and is refreshed once a day.`,
      `expires after ${LIMITS.invitationDays} days`,
      `A key allows ${LIMITS.apiKeyRequestsPerMinute} requests in 60 seconds.`,
      `at most ${LIMITS.apiKeys} keys`,
      `at most ${LIMITS.clientRegistrationsPerHour} times per IP address per hour`,
      `Access tokens are signed JWTs that live ${LIMITS.accessTokenSeconds} seconds.`,
      `a refresh token that lives ${LIMITS.refreshTokenDays} days`,
    ],
  },
  {
    file: 'PRIVACY.md',
    sentences: [
      `expire after ${LIMITS.invitationDays} days`,
      `expires after ${LIMITS.uploadTargetSeconds} seconds`,
      `at most ${LONG_SIDE} pixels on the long side`,
      `Each account has ${megabytes(LIMITS.receiptStorageBytes)} of receipt storage`,
      `Unattached agent uploads are deleted after ${LIMITS.uploadAttachHours + 1} hours.`,
    ],
  },
])('$file', ({ file, sentences }) => {
  it('states the limits that the code applies', () => {
    const text = read(file)
    for (const sentence of sentences) expect(text).toContain(sentence)
  })
})

// Apple's guideline 5.1.1(i) asks the privacy page to name who else handles the
// data. The page is the short version of PRIVACY.md, so it states the same
// processors, what deletion keeps, and the same longest backup retention. A
// change to one of these in PRIVACY.md fails here until the page agrees.
describe('the Privacy page', () => {
  // Each source without its comments, so that a comment cannot satisfy a check, and with its line breaks as spaces.
  const page = read('src/client/routes/privacy.tsx')
    .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
    .replace(/\s+/g, ' ')
  const profile = read('PRIVACY.md').replace(/<!--[\s\S]*?-->/g, '')
  const section = (heading: string) => profile.split(`\n## ${heading}\n`)[1]?.split('\n## ')[0] ?? ''

  /** Each row of PRIVACY.md's Processors table, as service and duty, and the words that state it on the page. */
  const PROCESSORS: { service: string; duty: string; onPage: string }[] = [
    { service: 'Google Cloud', duty: 'Runs the host and its database.', onPage: 'Google Cloud hosts the service and its database.' },
    {
      service: 'Cloudflare',
      duty: 'Carries every request (Tunnel, TLS at its edge), stores the receipt images (R2), and forwards mail to `freeman@agentsplit.net`.',
      onPage: 'Cloudflare routes traffic, stores receipt images and forwards contact email.',
    },
    { service: 'Google sign-in', duty: 'Authenticates people with `openid`, `email` and `profile`.', onPage: 'Google and Apple provide sign-in.' },
    {
      service: 'Sign in with Apple',
      duty: 'Authenticates people with `name` and `email`. AgentSplit asks it to revoke the sign-in when the account is deleted.',
      onPage: 'deletion also asks Apple to end Sign in with Apple.',
    },
  ]

  it('states every row of the Processors table of PRIVACY.md', () => {
    const lines = section('Processors').split('\n')
    const start = lines.findIndex((line) => line.startsWith('| ---'))
    const end = lines.findIndex((line, i) => i > start && !line.startsWith('|'))
    const rows = lines.slice(start + 1, end).map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()))
    expect(rows).toEqual(PROCESSORS.map(({ service, duty }) => [service, duty]))
    for (const { onPage } of PROCESSORS) expect(page).toContain(onPage)
  })

  /** Each disclosure as PRIVACY.md states it in one section, and as the page states it, in full. */
  const DISCLOSURES: { what: string; heading: string; inProfile: string[]; onPage: string[] }[] = [
    {
      what: 'that processors protect the data under their data processing terms',
      heading: 'Processors',
      inProfile: ['Google Cloud and Cloudflare protect this data under their data processing terms.'],
      onPage: ['Both protect this data under their data processing terms.'],
    },
    {
      what: 'how long active account data is kept and where contact details can remain after deletion',
      heading: 'Retention',
      inProfile: [
        'Account data is kept until the account is deleted.',
        'Invitations keep the name and email address supplied by the inviter.',
        'Ungrouped expenses keep participant email addresses.',
      ],
      onPage: [
        'We keep your account data until you delete your account.',
        'Balances show you as “Deleted person”, but some records and exports, such as activity history, invitations and ungrouped expenses, can still contain your earlier name or email address.',
      ],
    },
    {
      what: 'what a member’s agent can read',
      heading: 'Limits',
      inProfile: [
        "Connected agent providers process the data that a user authorizes them to read. A member's agent reads what that member can read in a group, including the other members' names and email addresses.",
        'agent providers each have their own administrative access and privacy rules.',
      ],
      onPage: [
        'Group members can connect AI agents that read the group data available to them, including other members’ names and email addresses. Each agent’s provider applies its own privacy terms.',
      ],
    },
    {
      what: 'what account deletion does and keeps',
      heading: 'Retention',
      inProfile: [
        'After the deletion, AgentSplit asks Apple to revoke the Apple token. If Apple does not confirm, or the server never got a token,',
        'Expenses, payers, shares, receipts and the history stay, so the other members\' balances do not change, and balances show the person as "Deleted person". The saved revision snapshots and activity rows keep the name that they recorded, so other members can still see the original name in some activity records and exports.',
      ],
      onPage: [
        'When it can, deletion also asks Apple to end Sign in with Apple. In shared groups, expenses, receipts and history stay, so that balances stay correct.',
      ],
    },
    {
      what: 'what group deletion does and keeps',
      heading: 'Retention',
      inProfile: [
        'The last remaining member of a named group can delete it on the web, and deleting an account also deletes any named group where that person was the last remaining active member.',
        'Deleting a group removes it from the app for good, frees its URL slug, revokes any pending invitations, and permanently deletes its receipt images from storage',
        "The group's expenses and activity history stay in the database and backups.",
      ],
      onPage: [
        'The last remaining member of a group can delete it; deleting your account also deletes any group where you were the last member.',
        'Deleting a group removes it from the app for good and permanently deletes its receipt images, while the group’s expenses and history stay in our database and backups.',
      ],
    },
    {
      what: 'that the stored sign-in tokens are encrypted',
      heading: 'What is stored',
      inProfile: [
        'for Apple, a refresh token encrypted with `BETTER_AUTH_SECRET`',
        'a Google refresh token only where an earlier Google sign-in left one, encrypted the same way and never used;',
      ],
      onPage: ['We encrypt the Google and Apple sign-in tokens that we store.'],
    },
    {
      what: 'what the other members see',
      heading: 'Who can see what',
      inProfile: ["Members can see the group's ledger, receipts, activity history, and the other members' names and email addresses."],
      onPage: ['Members of your groups see your name, email address and what you add to those groups.'],
    },
    {
      what: 'the network details of sessions and abuse limits',
      heading: 'What is stored',
      inProfile: [
        'sessions, each with the IP address (for IPv6, its network prefix) and user agent of the request that started it, when available.',
        "Per IP address (for IPv6, its network prefix) and route: Better Auth's counters for sign-in",
      ],
      onPage: [
        'With each session we record your IP address and browser or app details, when available.',
        'we use IP addresses to limit abuse.',
      ],
    },
  ]

  it.each(DISCLOSURES)('states $what, as PRIVACY.md does', ({ heading, inProfile, onPage }) => {
    for (const sentence of inProfile) expect(section(heading)).toContain(sentence)
    for (const sentence of onPage) expect(page).toContain(sentence)
  })

  it('omits hourly app-version counts and server-internal mechanics from the public page and PRIVACY.md', () => {
    for (const forbidden of [/counts of signed-in requests/i, /by app version/i]) {
      expect(profile).not.toMatch(forbidden)
      expect(page).not.toMatch(forbidden)
    }
    for (const forbidden of [
      /each hour/i,
      /hourly/i,
      /the server logs/i,
      /the server counts/i,
      /network prefix/i,
      /ipv6/i,
      /retries a request/i,
      /saved response/i,
      /idempotency/i,
      /secure and improve its service/i,
    ])
      expect(page).not.toMatch(forbidden)
  })

  it('keeps the required Guideline 5.1.1 disclosures and page date', () => {
    for (const required of [
      'Last changed on 18 December 2026.',
      'Your name, email address and account ID from Google or Apple sign-in, your Google profile image, and the groups, expenses and receipts that you add, with a history of who changed what, so that members can review changes.',
      'Only to run AgentSplit.',
      'We never sell your data or use it for ads.',
      'Both protect this data under their data processing terms.',
      'We keep your account data until you delete your account.',
      'export a group’s expenses and receipts from its Export menu, and revoke an agent’s access on the Account page.',
      'Delete your account on the Account page, or write to {contact} if you cannot sign in.',
      'CONTACT_EMAIL',
    ])
      expect(page).toContain(required)
  })

  it('explains the limits of account deletion before confirmation on the web', () => {
    const settings = read('src/client/routes/settings.index.tsx').replace(/\s+/g, ' ')
    const receiptNotice = 'To remove receipt images you uploaded, delete them under Storage and limits on the web Account page before you delete your account.'
    expect(section('Retention')).toContain(receiptNotice)
    expect(page).toContain(receiptNotice)
    expect(settings).toContain('You leave every group and your agents lose access.')
    expect(settings).toContain('Some records can still contain your name or email address.')
    expect(settings).toContain('To remove your receipt images, delete them under Storage and limits on the web Account page first.')
    expect(settings).not.toContain('agent connections are deleted')
  })

  it('states how long backups keep deleted data, as PRIVACY.md does', () => {
    const retention = /deleted data can stay in an encrypted backup for (up to about \w+ months)\./.exec(section('Retention'))?.[1]
    expect(retention).toBeDefined()
    expect(page).toContain(`Deleted data can stay in encrypted backups for ${retention}.`)
  })
})

describe('agent setup instructions', () => {
  const strip = (file: string) =>
    read(file)
      .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '')
      .replace(/\s+/g, ' ')
  const setup = strip('src/client/components/agent-setup.tsx')
  const agents = strip('src/client/routes/agents.tsx')
  const consent = strip('src/client/routes/settings.connections.consent.tsx')
  const settings = strip('src/client/routes/settings.index.tsx')
  const auth = read('AUTH.md')
  const readme = read('README.md')

  it('match the consent labels and do not hard-code Google-only sign-in', () => {
    expect(consent).toContain("'Allow access'")
    expect(consent).toContain('Allow changes:')
    for (const text of [setup, doc]) {
      expect(text).toContain('Allow access')
      expect(text).toContain('Allow changes')
      expect(text).not.toContain('Sign in with Google')
      expect(text).not.toContain('signs in through Google')
    }
  })

  it('use the current Claude Code, ChatGPT and Claude setup steps', () => {
    expect(setup).toContain('claude mcp add --transport http agentsplit ${endpoint}')
    expect(doc).toContain(`claude mcp add --transport http agentsplit https://agentsplit.net${MCP_PATH}`)
    expect(readme).toContain(`claude mcp add --transport http agentsplit https://agentsplit.net${MCP_PATH}`)
    expect(readme).not.toContain('https://agentsplit.net/api/mcp')
    // ChatGPT: plan/web requirement note, personal plugins link and conditional Work chat selection.
    expect(setup).toContain('Needs ChatGPT Plus or higher. Add it on the web.')
    expect(setup).toContain('https://chatgpt.com/plugins?view=personal')
    expect(setup).toContain('select <strong>Work</strong> if shown')
    expect(setup).not.toContain('Start a new <strong>Work</strong> chat')
    // Claude: Plugins menu path, mobile note, and current two-step dialog labels.
    const claudeGuide = setup.slice(setup.indexOf('export function ClaudeGuide'))
    expect(claudeGuide).toContain('Add it on Claude web or desktop. It also appears in the Claude mobile app.')
    expect(claudeGuide).toContain('Plugins → Add → Add custom connector')
    expect(claudeGuide).toContain("rows={[['Server URL', <EndpointValue endpoint={props.endpoint} />]]}")
    expect(claudeGuide).toContain("['Name', 'AgentSplit']")
    expect(claudeGuide).toContain("['Sign-in method', 'OAuth (or Sign in now)']")
    expect(claudeGuide).toContain("['OAuth client', 'Claude’s OAuth client (CIMD) (or Use Claude’s published identity)']")
    expect(claudeGuide).not.toContain('Customize → Connectors')
    expect(claudeGuide).not.toContain("['MCP server URL'")
    expect(claudeGuide).not.toContain("['Client ID'")
    expect(claudeGuide).not.toContain("['Client secret'")
    expect(claudeGuide).not.toContain('older one-page dialog')
    expect(readme).toContain('Plugins → Add → Add custom connector')
    expect(readme).not.toContain('Customize → Connectors')
    expect(doc).not.toContain('Customize → Connectors')
  })

  it('use the current Codex and Settings labels in the app and docs', () => {
    expect(settings).toContain('>Account</h1>')
    expect(doc).toContain('on `/settings` (Account).')
    expect(auth).toContain('on `/settings` (Account).')
    expect(doc).not.toContain('Account & keys')
    expect(auth).not.toContain('Account & keys')

    expect(agents).toContain('Settings → MCP servers → Add server')
    expect(agents).toContain('Streamable HTTP')
    expect(agents).toContain('codex mcp add agentsplit --url')
    expect(agents).not.toContain('Plugins → MCPs')
    expect(doc).toContain(`codex mcp add agentsplit --url https://agentsplit.net${MCP_PATH}`)
    expect(doc).toContain('Settings → MCP servers → Add server')
    expect(doc).toContain('Streamable HTTP')
    expect(doc).toContain(`env_http_headers = { "${API_KEY_HEADER}" = "AGENTSPLIT_API_KEY" }`)
    expect(doc).not.toContain('In the Codex app, add an HTTP MCP server')
  })
})
