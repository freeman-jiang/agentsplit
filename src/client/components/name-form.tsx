import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { describeError } from '~/client/errors'
import { afterWrite } from '~/client/queries/keys'
import { rpc } from '~/client/rpc'
import { Button } from '~/client/ui/button'
import { Input } from '~/client/ui/input'
import { LIMITS } from '~/shared/limits'

/** The account's display name, which shows in groups, expenses and the header. Settings and the dashboard's name prompt use it. */
export function NameForm(props: { name: string; inputId: string }) {
  const queryClient = useQueryClient()
  const [displayName, setDisplayName] = useState(props.name)
  const [saved, setSaved] = useState(false)
  const save = useMutation({
    mutationFn: (name: string) => rpc((api) => api('account.updateProfile', { name })),
    onSuccess: async () => {
      await afterWrite({ queryClient, scope: 'account' })
      setSaved(true)
    },
  })
  return (
    <form
      className="max-w-lg space-y-3"
      onSubmit={(event) => {
        event.preventDefault()
        setSaved(false)
        save.mutate(displayName)
      }}
    >
      <label htmlFor={props.inputId} className="block text-sm font-medium">
        Display name
      </label>
      <Input
        id={props.inputId}
        value={displayName}
        maxLength={LIMITS.nameMax}
        required
        aria-describedby={`${props.inputId}-help`}
        onChange={(event) => {
          setDisplayName(event.target.value)
          setSaved(false)
        }}
      />
      <p id={`${props.inputId}-help`} className="text-sm text-muted-foreground">
        Your name in all groups and expenses. The log keeps the old name on past changes.
      </p>
      <Button disabled={save.isPending || !displayName.trim()}>{save.isPending ? 'Saving…' : 'Save name'}</Button>
      {save.error && (
        <p role="alert" className="text-sm text-destructive">
          {describeError(save.error, 'Could not save your name.').message}
        </p>
      )}
      {saved && (
        <p role="status" className="text-sm">
          Name saved.
        </p>
      )}
    </form>
  )
}
