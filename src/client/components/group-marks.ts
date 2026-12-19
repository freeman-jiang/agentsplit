// Starred and archived groups, kept in this browser only.
import { useSyncExternalStore } from 'react'

const STARRED = 'starredGroups'
const ARCHIVED = 'archivedGroups'
const listeners = new Set<() => void>()

/** A stored list of group IDs; anything that is not a list of strings reads as empty (P-GROUP-17). */
function readList(key: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(value) && value.every((v) => typeof v === 'string') ? value : []
  } catch {
    return []
  }
}

function writeList(key: string, ids: string[]) {
  localStorage.setItem(key, JSON.stringify(ids))
  for (const listener of listeners) listener()
}

const subscribe = (listener: () => void) => {
  listeners.add(listener)
  window.addEventListener('storage', listener)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', listener)
  }
}

/** The stored lists as one string snapshot, so React re-renders only when they change. */
const snapshot = () => JSON.stringify([readList(STARRED), readList(ARCHIVED)])

/** Removes a deleted group's ID from local starred and archived lists if present. */
export function clearGroupMarks(id: string) {
  const starred = readList(STARRED)
  const archived = readList(ARCHIVED)
  if (starred.includes(id)) writeList(STARRED, starred.filter((g) => g !== id))
  if (archived.includes(id)) writeList(ARCHIVED, archived.filter((g) => g !== id))
}

export function useGroupMarks() {
  const [starred, archived] = JSON.parse(useSyncExternalStore(subscribe, snapshot)) as [string[], string[]]
  return {
    starred,
    archived,
    toggleStar: (id: string) => {
      if (starred.includes(id)) return writeList(STARRED, starred.filter((g) => g !== id))
      writeList(STARRED, [...starred, id])
      writeList(ARCHIVED, archived.filter((g) => g !== id)) // starring also unarchives (P-GROUP-14)
    },
    toggleArchive: (id: string) => {
      if (archived.includes(id)) return writeList(ARCHIVED, archived.filter((g) => g !== id))
      writeList(ARCHIVED, [...archived, id])
      writeList(STARRED, starred.filter((g) => g !== id)) // archiving also unstars (P-GROUP-15)
    },
  }
}
