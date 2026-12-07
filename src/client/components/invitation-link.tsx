import { CopyButton } from '~/client/ui/copy-button'

/**
 * A new invitation's link, with a button that copies it. The link holds the
 * invitation's secret, which the server returns once, so a caller keeps it
 * only in the page's memory (P-ACCESS-24).
 */
export function InvitationLink(props: { personName: string; url: string }) {
  return (
    <div className="space-y-3 rounded-xl bg-muted/50 p-3">
      <p className="text-sm">Send this link to {props.personName}. AgentSplit does not send email.</p>
      <div className="flex items-center gap-3">
        <code className="min-w-0 flex-1 text-xs break-all">{props.url}</code>
        <CopyButton variant="outline" className="shrink-0" text={props.url} title="Copy link" />
      </div>
    </div>
  )
}
