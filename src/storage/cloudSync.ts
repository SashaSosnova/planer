import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  setDoc,
  deleteDoc,
  type Unsubscribe,
} from 'firebase/firestore'
import { onAuthStateChanged, signInAnonymously, signOut, type User } from 'firebase/auth'
import { getFirebaseAuth, getFirebaseDb, isFirebaseConfigured } from '../firebase'
import { isAnonymousSuppressed } from '../lib/authGate'
import {
  sanitizeCareDay,
  sanitizeCareProduct,
  sanitizeDayNote,
  sanitizeFood,
  sanitizeMeal,
  sanitizeMeasurement,
  sanitizeMedDay,
  sanitizePeriodStart,
  sanitizeSteps,
  sanitizeWeight,
} from '../lib/sanitize'
import type { AppSettings } from '../lib/settings'
import type { OutboxOp } from './syncOutbox'
import type {
  AppData,
  CareDayEntry,
  CareProduct,
  DayNote,
  FoodItem,
  Meal,
  MeasurementEntry,
  MedDayEntry,
  PeriodStart,
  StepsEntry,
  WeightEntry,
} from '../types'

const SETTINGS_DOC = 'settings'

export async function ensureAuth(): Promise<User | null> {
  if (!isFirebaseConfigured()) return null
  const auth = getFirebaseAuth()
  if (auth.currentUser) return auth.currentUser
  if (isAnonymousSuppressed()) return null
  return new Promise((resolve, reject) => {
    const unsub = onAuthStateChanged(auth, async (user) => {
      unsub()
      if (user) {
        resolve(user)
        return
      }
      if (auth.currentUser) {
        resolve(auth.currentUser)
        return
      }
      // Email login in progress — do not create a guest that can overwrite it.
      if (isAnonymousSuppressed()) {
        resolve(null)
        return
      }
      try {
        const cred = await signInAnonymously(auth)
        // Cast: after earlier `if (auth.currentUser)` CFA keeps currentUser as null in this branch.
        const current = (auth.currentUser ?? cred.user) as User
        // Email login won while we were signing in anonymously.
        if (!current.isAnonymous) {
          resolve(current)
          return
        }
        // Login started during anonymous sign-in — drop the guest so email can stick.
        if (isAnonymousSuppressed()) {
          try {
            await signOut(auth)
          } catch {
            // ignore
          }
          const again = auth.currentUser as User | null
          resolve(again && !again.isAnonymous ? again : null)
          return
        }
        resolve(current)
      } catch (err) {
        const fallback = auth.currentUser as User | null
        if (fallback) {
          resolve(fallback)
          return
        }
        reject(err)
      }
    })
  })
}

/** Top-level collection in kid-sheduler (alongside families / tomSawyerFamilies). */
export const PLANER_COLLECTION = 'planer'
/** Shared product and recipe catalog. Personal diaries stay under planer/{uid}. */
export const CATALOG_COLLECTION = 'planerCatalog'

function planerCol(uid: string, name: string) {
  return collection(getFirebaseDb(), PLANER_COLLECTION, uid, name)
}

function catalogFoodsCol() {
  return collection(getFirebaseDb(), CATALOG_COLLECTION, 'shared', 'foods')
}

export type CloudHandlers = {
  onData: (partial: Partial<AppData>) => void
  onError?: (err: unknown) => void
}

export function subscribeUserData(uid: string, handlers: CloudHandlers): Unsubscribe {
  const unsubs: Unsubscribe[] = []

  const watch = <T extends { id: string }>(
    colName: string,
    key: keyof AppData,
    map: (id: string, data: Record<string, unknown>) => T | null,
  ) => {
    unsubs.push(
      onSnapshot(
        planerCol(uid, colName),
        (snap) => {
          const items = snap.docs
            .map((d) => map(d.id, d.data() as Record<string, unknown>))
            .filter((x): x is T => x != null)
          handlers.onData({ [key]: items } as Partial<AppData>)
        },
        (err) => handlers.onError?.(err),
      ),
    )
  }

  watch<Meal>('meals', 'meals', (id, data) => sanitizeMeal({ ...data, id }))
  watch<WeightEntry>('weights', 'weights', (id, data) => sanitizeWeight({ ...data, id }))
  watch<MeasurementEntry>('measurements', 'measurements', (id, data) =>
    sanitizeMeasurement({ ...data, id }),
  )
  watch<StepsEntry>('steps', 'steps', (id, data) => sanitizeSteps({ ...data, id }))
  watch<DayNote>('dayNotes', 'dayNotes', (id, data) => sanitizeDayNote({ ...data, id }))
  watch<PeriodStart>('periodStarts', 'periodStarts', (id, data) =>
    sanitizePeriodStart({ ...data, id }),
  )
  watch<MedDayEntry>('medDays', 'medDays', (id, data) => sanitizeMedDay({ ...data, id }))
  watch<CareProduct>('careProducts', 'careProducts', (id, data) =>
    sanitizeCareProduct({ ...data, id }),
  )
  watch<CareDayEntry>('careDays', 'careDays', (id, data) => sanitizeCareDay({ ...data, id }))

  return () => {
    for (const u of unsubs) u()
  }
}

export function subscribeCatalogFoods(
  handlers: {
    onFoods: (foods: FoodItem[]) => void
    onError?: (err: unknown) => void
  },
): Unsubscribe {
  return onSnapshot(
    catalogFoodsCol(),
    (snap) => {
      const foods = snap.docs
        .map((d) => sanitizeFood({ ...d.data(), id: d.id }))
        .filter((x): x is FoodItem => x != null)
      handlers.onFoods(foods)
    },
    (err) => handlers.onError?.(err),
  )
}

/** One-time read of the legacy per-account catalog (`planer/{uid}/foods`). */
export async function fetchPersonalFoods(uid: string): Promise<FoodItem[]> {
  const snap = await getDocs(planerCol(uid, 'foods'))
  return snap.docs
    .map((d) => sanitizeFood({ ...d.data(), id: d.id }))
    .filter((x): x is FoodItem => x != null)
}

export async function upsertCatalogFood(
  id: string,
  data: Record<string, unknown>,
): Promise<void> {
  const clean = stripUndefined(data) as Record<string, unknown>
  await setDoc(doc(catalogFoodsCol(), id), clean, { merge: true })
}

export async function removeCatalogFood(id: string): Promise<void> {
  await deleteDoc(doc(catalogFoodsCol(), id))
}

/** Firestore rejects `undefined` field values — drop them before write. */
function stripUndefined(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripUndefined)
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue
      out[k] = stripUndefined(v)
    }
    return out
  }
  return value
}

export async function upsertDoc(
  uid: string,
  colName: string,
  id: string,
  data: Record<string, unknown>,
): Promise<void> {
  const clean = stripUndefined(data) as Record<string, unknown>
  await setDoc(doc(planerCol(uid, colName), id), clean, { merge: true })
}

export async function removeDoc(uid: string, colName: string, id: string): Promise<void> {
  await deleteDoc(doc(planerCol(uid, colName), id))
}

/** One queued offline write. Foods live in the shared catalog; everything else is per user. */
export async function runOutboxOp(uid: string, op: OutboxOp): Promise<void> {
  if (op.kind === 'delete') {
    if (op.collection === 'foods') await removeCatalogFood(op.id)
    else await removeDoc(uid, op.collection, op.id)
    return
  }
  const payload = op.payload ?? {}
  if (op.collection === 'foods') await upsertCatalogFood(op.id, payload)
  else await upsertDoc(uid, op.collection, op.id, payload)
}

function settingsDocRef(uid: string) {
  return doc(getFirebaseDb(), PLANER_COLLECTION, uid, 'meta', SETTINGS_DOC)
}

export async function upsertSettings(uid: string, settings: AppSettings): Promise<void> {
  const clean = stripUndefined({ ...settings, updatedAt: Date.now() }) as Record<string, unknown>
  await setDoc(settingsDocRef(uid), clean, { merge: true })
}

export async function fetchSettings(uid: string): Promise<AppSettings | null> {
  const snap = await getDoc(settingsDocRef(uid))
  if (!snap.exists()) return null
  return snap.data() as AppSettings
}

/** Live settings doc; seed cloud from local once if empty. */
export function subscribeSettings(
  uid: string,
  handlers: {
    onSettings: (raw: Record<string, unknown> | null, meta: { fromCloud: boolean }) => void
    onError?: (err: unknown) => void
  },
): Unsubscribe {
  return onSnapshot(
    settingsDocRef(uid),
    (snap) => {
      if (!snap.exists()) {
        handlers.onSettings(null, { fromCloud: true })
        return
      }
      handlers.onSettings(snap.data() as Record<string, unknown>, { fromCloud: true })
    },
    (err) => handlers.onError?.(err),
  )
}
