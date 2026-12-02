import { coerceMealType } from './labels'
import { round1, round2, sumMacros } from './nutrition'
import type {
  AppData,
  CareDayEntry,
  CareProduct,
  CareSkinDelta,
  CareSkinTags,
  CareSlot,
  CareWeekday,
  DayNote,
  FoodItem,
  MacroSet,
  Meal,
  MealItem,
  MeasurementEntry,
  MedDayEntry,
  PeriodStart,
  StepsEntry,
  WeightEntry,
} from '../types'
import { hasCareSkin } from './careSchedule'
import {
  cleanJournalLine,
  cleanJournalLines,
  DAY_JOURNAL_TEXT_MAX,
  isDayMood,
  isJournalDraftEmpty,
  migrateLegacyNote,
  draftToNoteFields,
} from './dayJournal'

/** Max length of DayNote.text snapshot (structured journal fields). */
export const DAY_NOTE_MAX = DAY_JOURNAL_TEXT_MAX

/** Finite number ≥ 0, otherwise fallback. */
export function nonNeg(n: unknown, fallback = 0): number {
  const v = typeof n === 'number' ? n : Number(n)
  if (!Number.isFinite(v) || v < 0) return fallback
  return v
}

export function sanitizeMacros(input: Partial<MacroSet> | null | undefined): MacroSet {
  return {
    kcal: round1(nonNeg(input?.kcal)),
    protein: round1(nonNeg(input?.protein)),
    fat: round1(nonNeg(input?.fat)),
    carbs: round1(nonNeg(input?.carbs)),
  }
}

export function sanitizeMealItem(raw: unknown): MealItem | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const name = String(item.name ?? '').trim()
  if (!name) return null
  const grams = nonNeg(item.grams, 0)
  if (!(grams > 0)) return null
  const source =
    item.source === 'library' ? 'library' : item.source === 'unknown' ? 'unknown' : 'estimate'
  return {
    name,
    grams: round1(grams),
    foodId: typeof item.foodId === 'string' && item.foodId ? item.foodId : undefined,
    ...sanitizeMacros({
      kcal: item.kcal as number,
      protein: item.protein as number,
      fat: item.fat as number,
      carbs: item.carbs as number,
    }),
    source,
  }
}

export function sanitizeMealItems(raw: unknown): MealItem[] {
  if (!Array.isArray(raw)) return []
  return raw.map(sanitizeMealItem).filter((i): i is MealItem => i != null)
}

/** Recompute totals from sanitized items (ignores stored totals). */
export function totalsFromItems(items: MealItem[]): MacroSet {
  return sumMacros(items)
}

export function assertNonNegMacros(m: MacroSet, label = 'КБЖУ'): void {
  if (
    !(m.kcal >= 0) ||
    !(m.protein >= 0) ||
    !(m.fat >= 0) ||
    !(m.carbs >= 0) ||
    !Number.isFinite(m.kcal) ||
    !Number.isFinite(m.protein) ||
    !Number.isFinite(m.fat) ||
    !Number.isFinite(m.carbs)
  ) {
    throw new Error(`${label}: значения не могут быть отрицательными`)
  }
}

export function sanitizeFood(raw: unknown): FoodItem | null {
  if (!raw || typeof raw !== 'object') return null
  const f = raw as Record<string, unknown>
  const name = String(f.name ?? '').trim()
  const id = String(f.id ?? '')
  if (!name || !id) return null
  // Legacy `place` → `brand` (one field for brand / cafe / store).
  const brand = String(f.brand ?? '').trim() || String(f.place ?? '').trim()
  const category = String(f.category ?? '').trim()
  const portionRaw = Number(f.portionGrams)
  const portionGrams =
    Number.isFinite(portionRaw) && portionRaw > 0 && portionRaw <= 5000
      ? Math.round(portionRaw * 10) / 10
      : undefined
  const menuId = String(f.menuId ?? '').trim()
  const barcode = String(f.barcode ?? '').replace(/\D/g, '')
  return {
    id,
    name,
    aliases: Array.isArray(f.aliases) ? (f.aliases as string[]).map(String) : [],
    per100g: sanitizeMacros(f.per100g as FoodItem['per100g']),
    kind: f.kind === 'dish' ? 'dish' : 'ingredient',
    recipe: f.recipe as FoodItem['recipe'],
    updatedAt: Number(f.updatedAt) || Date.now(),
    ...(brand ? { brand } : {}),
    ...(category ? { category } : {}),
    ...(portionGrams != null ? { portionGrams } : {}),
    ...(menuId ? { menuId } : {}),
    ...(barcode.length >= 8 ? { barcode } : {}),
  }
}

export function sanitizeMeal(raw: unknown): Meal | null {
  if (!raw || typeof raw !== 'object') return null
  const m = raw as Record<string, unknown>
  const id = String(m.id ?? '')
  const date = String(m.date ?? '')
  if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const items = sanitizeMealItems(m.items)
  return {
    id,
    date,
    mealType: coerceMealType(m.mealType),
    rawText: String(m.rawText ?? ''),
    items,
    totals: items.length ? totalsFromItems(items) : sanitizeMacros(m.totals as Meal['totals']),
    isApproximate: Boolean(m.isApproximate),
    eatingOut: Boolean(m.eatingOut),
    planned: Boolean(m.planned),
    createdAt: Number(m.createdAt) || Date.now(),
  }
}

export function sanitizeWeight(raw: unknown): WeightEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const w = raw as Record<string, unknown>
  const id = String(w.id ?? '')
  const date = String(w.date ?? '')
  const kg = nonNeg(w.kg)
  if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !(kg >= 30 && kg <= 400)) return null
  return { id, date, kg: round2(kg), createdAt: Number(w.createdAt) || Date.now() }
}

export function sanitizeSteps(raw: unknown): StepsEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Record<string, unknown>
  const id = String(s.id ?? '')
  const date = String(s.date ?? '')
  if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  return {
    id,
    date,
    count: Math.round(nonNeg(s.count)),
    createdAt: Number(s.createdAt) || Date.now(),
  }
}

export function sanitizeMeasurement(raw: unknown): MeasurementEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const m = raw as Record<string, unknown>
  const id = String(m.id ?? '')
  const date = String(m.date ?? '')
  if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const opt = (v: unknown) => (v != null && Number.isFinite(Number(v)) ? nonNeg(v) : undefined)
  const entry: MeasurementEntry = {
    id,
    date,
    chest: opt(m.chest),
    waist: opt(m.waist),
    belly: opt(m.belly),
    hips: opt(m.hips),
    thigh: opt(m.thigh),
    bicep: opt(m.bicep ?? m.arm),
    createdAt: Number(m.createdAt) || Date.now(),
  }
  const hasAny =
    entry.chest != null ||
    entry.waist != null ||
    entry.belly != null ||
    entry.hips != null ||
    entry.thigh != null ||
    entry.bicep != null
  return hasAny ? entry : null
}

export function sanitizeDayNote(raw: unknown): DayNote | null {
  if (!raw || typeof raw !== 'object') return null
  const n = raw as Record<string, unknown>
  const id = String(n.id ?? '')
  const date = String(n.date ?? '')
  if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null

  const mood = isDayMood(n.mood) ? n.mood : undefined
  const grateful = cleanJournalLines(n.grateful)
  const greatDay = cleanJournalLine(n.greatDay as string)
  const affirmation = cleanJournalLine(n.affirmation as string)
  const highlights = cleanJournalLines(n.highlights)
  const kindness = cleanJournalLine(n.kindness as string)
  const betterTomorrow = cleanJournalLine(n.betterTomorrow as string)
  const question = String(n.question ?? '').trim().slice(0, 200)
  let text = String(n.text ?? '').trim().slice(0, DAY_NOTE_MAX)

  const partial: DayNote = {
    id,
    date,
    text: text || '·',
    createdAt: Number(n.createdAt) || Date.now(),
    updatedAt: Number(n.updatedAt) || Number(n.createdAt) || Date.now(),
    ...(mood ? { mood } : {}),
    ...(grateful.length ? { grateful } : {}),
    ...(greatDay ? { greatDay } : {}),
    ...(affirmation ? { affirmation } : {}),
    ...(highlights.length ? { highlights } : {}),
    ...(kindness ? { kindness } : {}),
    ...(betterTomorrow ? { betterTomorrow } : {}),
    ...(question ? { question } : {}),
  }

  const draft = migrateLegacyNote(partial)
  if (isJournalDraftEmpty(draft) && !text) return null

  const fields = draftToNoteFields(draft)
  return {
    id,
    date,
    text: (fields.text || text).slice(0, DAY_NOTE_MAX) || '·',
    createdAt: partial.createdAt,
    updatedAt: partial.updatedAt,
    ...(fields.mood ? { mood: fields.mood } : {}),
    ...(fields.grateful ? { grateful: fields.grateful } : {}),
    ...(fields.greatDay ? { greatDay: fields.greatDay } : {}),
    ...(fields.affirmation ? { affirmation: fields.affirmation } : {}),
    ...(fields.highlights ? { highlights: fields.highlights } : {}),
    ...(fields.kindness ? { kindness: fields.kindness } : {}),
    ...(fields.betterTomorrow ? { betterTomorrow: fields.betterTomorrow } : {}),
    ...(question ? { question } : {}),
  }
}

export function sanitizePeriodStart(raw: unknown): PeriodStart | null {
  if (!raw || typeof raw !== 'object') return null
  const p = raw as Record<string, unknown>
  const id = String(p.id ?? '')
  const date = String(p.date ?? '')
  if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  return { id, date, createdAt: Number(p.createdAt) || Date.now() }
}

function sanitizeIsoAt(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const t = new Date(raw).getTime()
  if (Number.isNaN(t)) return undefined
  return raw
}

export function sanitizeMedDay(raw: unknown): MedDayEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const m = raw as Record<string, unknown>
  const id = String(m.id ?? '')
  const date = String(m.date ?? '')
  if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const ironAt = sanitizeIsoAt(m.ironAt)
  const mgBreakfastAt = sanitizeIsoAt(m.mgBreakfastAt)
  const mgLunchAt = sanitizeIsoAt(m.mgLunchAt)
  const mgDinnerAt = sanitizeIsoAt(m.mgDinnerAt)
  if (!ironAt && !mgBreakfastAt && !mgLunchAt && !mgDinnerAt) return null
  const createdAt = Number(m.createdAt) || Date.now()
  const updatedAt = Number(m.updatedAt) || createdAt
  return {
    id,
    date,
    createdAt,
    updatedAt,
    ...(ironAt ? { ironAt } : {}),
    ...(mgBreakfastAt ? { mgBreakfastAt } : {}),
    ...(mgLunchAt ? { mgLunchAt } : {}),
    ...(mgDinnerAt ? { mgDinnerAt } : {}),
  }
}

const CARE_WEEKDAYS = new Set<CareWeekday>([
  'mon',
  'tue',
  'wed',
  'thu',
  'fri',
  'sat',
  'sun',
])
const CARE_SLOTS = new Set<CareSlot>(['morning', 'evening'])
const CARE_DELTAS = new Set<CareSkinDelta>(['+', '0', '-'])
const CARE_SKIN_KEYS = ['tzoneOil', 'cheekDry', 'redness', 'tzoneTexture'] as const

function sanitizeCareSlots(raw: unknown): CareSlot[] {
  if (!Array.isArray(raw)) return []
  const out: CareSlot[] = []
  for (const item of raw) {
    if (typeof item === 'string' && CARE_SLOTS.has(item as CareSlot) && !out.includes(item as CareSlot)) {
      out.push(item as CareSlot)
    }
  }
  return out
}

function sanitizeCareDaysField(raw: unknown): CareWeekday[] | 'every' {
  if (raw === 'every') return 'every'
  if (!Array.isArray(raw)) return 'every'
  const out: CareWeekday[] = []
  for (const item of raw) {
    if (
      typeof item === 'string' &&
      CARE_WEEKDAYS.has(item as CareWeekday) &&
      !out.includes(item as CareWeekday)
    ) {
      out.push(item as CareWeekday)
    }
  }
  return out.length ? out : 'every'
}

function sanitizeIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    const id = typeof item === 'string' ? item.trim() : ''
    if (id && !out.includes(id)) out.push(id)
  }
  return out
}

function sanitizeCareSkin(raw: unknown): CareSkinTags | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const s = raw as Record<string, unknown>
  const skin: CareSkinTags = {}
  for (const key of CARE_SKIN_KEYS) {
    const v = s[key]
    if (typeof v === 'string' && CARE_DELTAS.has(v as CareSkinDelta)) {
      skin[key] = v as CareSkinDelta
    }
  }
  return hasCareSkin(skin) ? skin : undefined
}

export function sanitizeCareProduct(raw: unknown): CareProduct | null {
  if (!raw || typeof raw !== 'object') return null
  const p = raw as Record<string, unknown>
  const id = String(p.id ?? '').trim()
  const name = String(p.name ?? '').trim()
  if (!id || !name) return null
  const slots = sanitizeCareSlots(p.slots)
  if (!slots.length) return null
  const how = typeof p.how === 'string' ? p.how.trim() : ''
  const sortOrder = Number(p.sortOrder)
  const createdAt = Number(p.createdAt) || Date.now()
  const updatedAt = Number(p.updatedAt) || createdAt
  return {
    id,
    name,
    slots,
    days: sanitizeCareDaysField(p.days),
    sortOrder: Number.isFinite(sortOrder) ? sortOrder : 0,
    createdAt,
    updatedAt,
    ...(how ? { how } : {}),
    ...(p.archived === true ? { archived: true } : {}),
  }
}

export function sanitizeCareDay(raw: unknown): CareDayEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const m = raw as Record<string, unknown>
  const id = String(m.id ?? '').trim()
  const date = String(m.date ?? '')
  if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const morning = sanitizeIdList(m.morning)
  const evening = sanitizeIdList(m.evening)
  const skin = sanitizeCareSkin(m.skin)
  const note = typeof m.note === 'string' ? m.note.trim() : ''
  if (!morning.length && !evening.length && !skin && !note) return null
  const createdAt = Number(m.createdAt) || Date.now()
  const updatedAt = Number(m.updatedAt) || createdAt
  return {
    id,
    date,
    morning,
    evening,
    createdAt,
    updatedAt,
    ...(skin ? { skin } : {}),
    ...(note ? { note: note.slice(0, DAY_NOTE_MAX) } : {}),
  }
}

/** One entry per id, then one per date (keep newest). Returns dropped ids for cloud cleanup. */
function dedupeByDate<T extends { id: string; date: string; createdAt: number }>(
  entries: T[],
): { kept: T[]; droppedIds: string[] } {
  const byId = new Map<string, T>()
  for (const e of entries) byId.set(e.id, e)

  const byDate = new Map<string, T>()
  const droppedIds: string[] = []
  for (const e of byId.values()) {
    const prev = byDate.get(e.date)
    if (!prev) {
      byDate.set(e.date, e)
      continue
    }
    if (e.createdAt >= prev.createdAt) {
      droppedIds.push(prev.id)
      byDate.set(e.date, e)
    } else {
      droppedIds.push(e.id)
    }
  }
  return {
    kept: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
    droppedIds,
  }
}

export function dedupePeriodStarts(starts: PeriodStart[]): {
  kept: PeriodStart[]
  droppedIds: string[]
} {
  return dedupeByDate(starts)
}

/**
 * Union device + cloud period starts so a stale or empty snapshot cannot drop
 * dates that only exist locally yet. Re-upload those; delete cloud dupes and
 * dates the user removed this session.
 */
export function mergePeriodStarts(
  local: PeriodStart[],
  cloud: PeriodStart[],
  suppressedDates: ReadonlySet<string> = new Set(),
): {
  kept: PeriodStart[]
  toUpload: PeriodStart[]
  toDelete: string[]
} {
  const combined: PeriodStart[] = []
  for (const s of cloud) {
    if (!suppressedDates.has(s.date)) combined.push(s)
  }
  for (const s of local) {
    if (!suppressedDates.has(s.date)) combined.push(s)
  }
  const { kept, droppedIds } = dedupePeriodStarts(combined)
  const cloudIds = new Set(cloud.map((s) => s.id))
  const keptIds = new Set(kept.map((s) => s.id))
  const toDelete = new Set<string>()
  for (const id of droppedIds) {
    if (!keptIds.has(id)) toDelete.add(id)
  }
  for (const s of cloud) {
    if (suppressedDates.has(s.date) && !keptIds.has(s.id)) toDelete.add(s.id)
  }
  return {
    kept,
    toUpload: kept.filter((s) => !cloudIds.has(s.id)),
    toDelete: [...toDelete],
  }
}

export function dedupeMeasurements(entries: MeasurementEntry[]): {
  kept: MeasurementEntry[]
  droppedIds: string[]
} {
  return dedupeByDate(entries)
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Normalize legacy / corrupt payloads before they hit UI stats. */
export function sanitizeAppData(parsed: Partial<AppData> | null | undefined): AppData {
  if (!parsed || typeof parsed !== 'object') {
    return {
      foods: [],
      meals: [],
      weights: [],
      measurements: [],
      steps: [],
      dayNotes: [],
      periodStarts: [],
      medDays: [],
      careProducts: [],
      careDays: [],
    }
  }
  return {
    foods: asArray(parsed.foods).map(sanitizeFood).filter((f): f is FoodItem => f != null),
    meals: asArray(parsed.meals).map(sanitizeMeal).filter((m): m is Meal => m != null),
    weights: asArray(parsed.weights).map(sanitizeWeight).filter((w): w is WeightEntry => w != null),
    measurements: dedupeMeasurements(
      asArray(parsed.measurements)
        .map(sanitizeMeasurement)
        .filter((m): m is MeasurementEntry => m != null),
    ).kept,
    steps: asArray(parsed.steps).map(sanitizeSteps).filter((s): s is StepsEntry => s != null),
    dayNotes: asArray(parsed.dayNotes)
      .map(sanitizeDayNote)
      .filter((n): n is DayNote => n != null),
    periodStarts: dedupePeriodStarts(
      asArray(parsed.periodStarts)
        .map(sanitizePeriodStart)
        .filter((p): p is PeriodStart => p != null),
    ).kept,
    medDays: dedupeByDate(
      asArray(parsed.medDays)
        .map(sanitizeMedDay)
        .filter((m): m is MedDayEntry => m != null),
    ).kept,
    careProducts: asArray(parsed.careProducts)
      .map(sanitizeCareProduct)
      .filter((p): p is CareProduct => p != null),
    careDays: dedupeByDate(
      asArray(parsed.careDays)
        .map(sanitizeCareDay)
        .filter((d): d is CareDayEntry => d != null),
    ).kept,
  }
}
