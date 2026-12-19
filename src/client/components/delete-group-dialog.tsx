import type { ReactElement } from 'react'
import { DeleteDialog } from './delete-dialog'

const DELETE_GROUP_DESCRIPTION =
  'This group disappears from the app for good. Any pending invitations stop working, and receipt images in this group are permanently deleted from storage. The group’s expenses and history stay in our database and backups.'

/**
 * Confirmation dialog for permanently deleting a named group (sole active
 * member only). Shared between Group Settings and the /groups card menu so
 * both show the exact same consequences.
 */
export function DeleteGroupDialog(
  props: { groupName: string; onConfirm: () => Promise<unknown> } & (
    | { trigger: ReactElement; open?: undefined; onOpenChange?: undefined }
    | { trigger?: undefined; open: boolean; onOpenChange: (open: boolean) => void }
  ),
) {
  return (
    <DeleteDialog
      {...(props.trigger ? { trigger: props.trigger } : { open: props.open, onOpenChange: props.onOpenChange })}
      title={`Delete ${props.groupName}?`}
      description={DELETE_GROUP_DESCRIPTION}
      confirm="Delete group"
      pending="Deleting…"
      onConfirm={props.onConfirm}
    />
  )
}
