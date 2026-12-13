const STORAGE_KEY = 'planer-sync-outbox-v1'

/** Firestore / Auth failures that mean "try again when the network is back". */
export function isOfflineCloudError(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true
  if (!err || typeof err !== 'object') return false
  const code = 'code' in err ? String((err as { code?: unknown }).code) : ''
  return code === 'unavailable' || code === 'auth/network-request-failed'
}

export type OutboxCollection =
  | 'foods'
  | 'meals'
  | 'weights'
  | 'measurements'
  | 'steps'
  | 'dayNotes'
  | 'periodStarts'
  | 'medDays'
  | 'careProducts'
  | 'careDays'

export type OutboxOp = {
  key: string
  collection: OutboxCollection
  id: string
  kind: 'upsert' | 'delete'
  payload?: Record<string, unknown>
  /** Monotonic so an older flush cannot drop a newer edit of the same record. */
  rev: number
}

const memory = new Map<string, string>()
let revClock = 0
let flushing: Promise<void> | null = null

function outboxKey(collection: OutboxCollection, id: string): string {
  return `${collection}:${id}`
}

function readRaw(): string | null {
  try {
    if (typeof localStorage !== 'undefined') return localStorage.getItem(STORAGE_KEY)
  } catch {
    /* private mode */
  }
  return memory.get(STORAGE_KEY) ?? null
}

function writeRaw(value: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, value)
      return
    }
  } catch {
    /* quota */
  }
  memory.set(STORAGE_KEY, value)
}

export function readOutbox(): OutboxOp[] {
  const raw = readRaw()
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (op): op is OutboxOp =>
        op != null &&
        typeof op === 'object' &&
        typeof (op as OutboxOp).key === 'string' &&
        typeof (op as OutboxOp).id === 'string' &&
        ((op as OutboxOp).kind === 'upsert' || (op as OutboxOp).kind === 'delete'),
    )
  } catch {
    return []
  }
}

function writeOutbox(ops: OutboxOp[]): void {
  if (ops.length === 0) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(STORAGE_KEY)
    } catch {
      /* ignore */
    }
    memory.delete(STORAGE_KEY)
    return
  }
  writeRaw(JSON.stringify(ops))
}

export function countOutbox(): number {
  return readOutbox().length
}

/** Last write for an id wins. A newer upsert replaces a pending delete, and the reverse. */
export function enqueueOutbox(input: Omit<OutboxOp, 'key' | 'rev'>): void {
  revClock += 1
  const op: OutboxOp = {
    ...input,
    key: outboxKey(input.collection, input.id),
    rev: revClock,
  }
  const queue = readOutbox().filter((item) => item.key !== op.key)
  queue.push(op)
  writeOutbox(queue)
}

/** Diary is per account. Shared catalog foods stay queued across a login switch. */
export function clearDiaryOutbox(): void {
  writeOutbox(readOutbox().filter((op) => op.collection === 'foods'))
}

export function clearOutbox(): void {
  writeOutbox([])
  flushing = null
}

/**
 * Keep offline edits when a cloud snapshot arrives before the upload succeeds.
 * Pending deletes stay hidden. Pending upserts prefer the on-device copy.
 */
export function mergeCloudWithPending<T extends { id: string }>(
  cloud: readonly T[],
  local: readonly T[],
  queue: readonly OutboxOp[],
  collection: OutboxCollection,
): T[] {
  const ops = queue.filter((op) => op.collection === collection)
  if (ops.length === 0) return [...cloud]
  const deleted = new Set(ops.filter((op) => op.kind === 'delete').map((op) => op.id))
  const upsertIds = new Set(ops.filter((op) => op.kind === 'upsert').map((op) => op.id))
  const localById = new Map(local.map((item) => [item.id, item]))
  const out: T[] = []
  const seen = new Set<string>()
  for (const item of cloud) {
    if (deleted.has(item.id)) continue
    if (upsertIds.has(item.id)) {
      const fresh = localById.get(item.id)
      out.push(fresh ?? item)
    } else {
      out.push(item)
    }
    seen.add(item.id)
  }
  for (const id of upsertIds) {
    if (seen.has(id) || deleted.has(id)) continue
    const fresh = localById.get(id)
    if (fresh) out.push(fresh)
  }
  return out
}

/**
 * Upload queued writes. Stops on the first failure and leaves that op and
 * everything after it queued. A newer edit of an id that landed mid-flight
 * is not removed.
 */
export function flushOutbox(
  uid: string,
  run: (uid: string, op: OutboxOp) => Promise<void>,
): Promise<void> {
  if (flushing) return flushing.then(() => flushOutbox(uid, run))
  flushing = (async () => {
    const snapshot = readOutbox()
    for (const op of snapshot) {
      try {
        await run(uid, op)
      } catch {
        return
      }
      writeOutbox(readOutbox().filter((item) => !(item.key === op.key && item.rev === op.rev)))
    }
  })().finally(() => {
    flushing = null
  })
  return flushing
}
