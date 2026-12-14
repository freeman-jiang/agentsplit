// The revision that a save of the group settings form names, as the settings
// page and the iPhone app keep it. A read of the group never replaces a typed
// draft, so a save after someone else's change answers with the conflict text.

/** After a people change on the page: the form moves on to the revision that change made, if it had the revision the change expected. */
export const afterPeopleSaved = (data: { opened: number; expected: number; revision: number }) => (data.opened === data.expected ? data.revision : data.opened)

/** After the form's own save: it opens the settings as read again, unless that read is older than the save. Then it keeps the draft and names the saved revision. */
export const reopensAfterSave = (data: { fresh: number; saved: number }) => data.fresh >= data.saved
