import { formatMoment } from '~/client/dates'
import { CopyButton } from '~/client/ui/copy-button'

/**
 * A new invitation's link, with buttons that copy it alone or in a message
 * with the steps to join. The link holds the invitation's secret, which the
 * server returns once, so a caller keeps it only in the page's memory (P-ACCESS-24).
 */
export function InvitationLink(props: { groupName: string; personName: string; invitation: { url: string; email: string; expiresAt: string } }) {
  const { url, email, expiresAt } = props.invitation
  return (
    <div className="space-y-3 rounded-xl bg-muted/50 p-3">
      <p className="text-sm">Send this link to {props.personName}. AgentSplit does not send email.</p>
      <div className="flex items-center gap-3">
        <code className="min-w-0 flex-1 text-xs break-all">{url}</code>
        <CopyButton variant="outline" className="shrink-0" text={url} title="Copy link" />
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm">Copy a message with the link and the steps to join</span>
        <CopyButton
          variant="outline"
          className="shrink-0"
          title="Copy message"
          text={`Join ${props.groupName} on AgentSplit:\n${url}\n\n1. Open the link.\n2. Sign in with Google as ${email}. This creates your account if you do not have one.\n3. Click Accept invitation. You join as ${props.personName}.\n\nTo use ChatGPT or Claude, open Agents after you join. An agent is optional.\n\nThe link expires ${formatMoment.full(expiresAt)}.`}
        />
      </div>
    </div>
  )
}
