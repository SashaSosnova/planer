import { Capacitor, registerPlugin } from '@capacitor/core'
import { Health } from '@capgo/capacitor-health'
import { MEAL_TYPE_LABELS } from './labels'
import type { Meal, MealType, WeightEntry } from '../types'

type HealthExportPlugin = {
  isAvailable(): Promise<{ available: boolean; reason?: string }>
  checkAuthorization(): Promise<{ authorized: boolean }>
  requestAuthorization(): Promise<{ authorized: boolean }>
  saveWeight(options: {
    clientRecordId: string
    kg: number
    time: string
    clientRecordVersion: number
  }): Promise<void>
  saveNutrition(options: {
    clientRecordId: string
    startTime: string
    endTime: string
    kcal: number
    protein?: number
    fat?: number
    carbs?: number
    name?: string
    mealType?: MealType
    clientRecordVersion: number
  }): Promise<void>
  deleteWeight(options: { time: string }): Promise<void>
  deleteNutrition(options: {
    startTime: string
    endTime: string
    clientRecordId?: string
  }): Promise<void>
}

const NativeExport = registerPlugin<HealthExportPlugin>('HealthExport')

const ENABLED_KEY = 'planer-hc-export-v1'

/** Local hour used for weigh-ins exported to Health Connect. */
export const WEIGHT_EXPORT_HOUR = 8

/** Local hours for meal types when writing NutritionRecord. */
export const MEAL_EXPORT_HOURS: Record<MealType, number> = {
  breakfast: 8,
  lunch: 13,
  dinner: 19,
  snack: 16,
}

const MEAL_DURATION_MINUTES = 30

export type HealthExportAvailability =
  | { ok: true }
  | { ok: false; reason: string; canOpenSettings?: boolean }

/** Export exists only in the Android Capacitor shell. */
export function isHealthExportSupported(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'
}

export function isHealthExportEnabled(): boolean {
  try {
    return localStorage.getItem(ENABLED_KEY) === '1'
  } catch {
    return false
  }
}

export function setHealthExportEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(ENABLED_KEY, '1')
    else localStorage.removeItem(ENABLED_KEY)
  } catch {
    // ignore quota / private mode
  }
}

export async function checkHealthExportAvailable(): Promise<HealthExportAvailability> {
  if (!isHealthExportSupported()) {
    return {
      ok: false,
      reason: 'Экспорт в Samsung Health доступен только в Android-приложении.',
    }
  }

  try {
    const availability = await NativeExport.isAvailable()
    if (!availability.available) {
      const detail = (availability.reason ?? '').toLowerCase()
      if (detail.includes('install') || detail.includes('not_installed')) {
        return {
          ok: false,
          reason:
            'Установите Health Connect и свяжите его с Samsung Health (вес и питание).',
          canOpenSettings: true,
        }
      }
      return {
        ok: false,
        reason: 'Health Connect недоступен на этом устройстве (нужен Android 8+).',
        canOpenSettings: true,
      }
    }
    return { ok: true }
  } catch {
    return {
      ok: false,
      reason: 'Не удалось проверить Health Connect.',
      canOpenSettings: true,
    }
  }
}

export async function hasHealthExportPermission(): Promise<boolean> {
  if (!isHealthExportSupported()) return false
  try {
    const availability = await NativeExport.isAvailable()
    if (!availability.available) return false
    const status = await NativeExport.checkAuthorization()
    return Boolean(status.authorized)
  } catch {
    return false
  }
}

export async function ensureHealthExportPermission(): Promise<boolean> {
  const available = await checkHealthExportAvailable()
  if (!available.ok) throw new Error(available.reason)
  const status = await NativeExport.requestAuthorization()
  if (!status.authorized) {
    throw new Error(
      'Нет доступа на запись. Разрешите вес и питание в Health Connect.',
    )
  }
  return true
}

/** Health Connect rejects records timed in the future. */
export function clampToNotFuture(date: Date, now = new Date()): Date {
  return date.getTime() > now.getTime() ? new Date(now.getTime()) : date
}

/** Instant used for a day's weigh-in (local WEIGHT_EXPORT_HOUR). */
export function weightExportInstant(date: string, now = new Date()): Date {
  const [y, m, d] = date.split('-').map(Number)
  return clampToNotFuture(
    new Date(y!, (m ?? 1) - 1, d ?? 1, WEIGHT_EXPORT_HOUR, 0, 0, 0),
    now,
  )
}

/** Start/end window for a meal NutritionRecord. */
export function mealExportWindow(
  meal: Pick<Meal, 'date' | 'mealType'>,
  now = new Date(),
): {
  start: Date
  end: Date
} {
  const [y, m, d] = meal.date.split('-').map(Number)
  const hour = MEAL_EXPORT_HOURS[meal.mealType] ?? 12
  let start = new Date(y!, (m ?? 1) - 1, d ?? 1, hour, 0, 0, 0)
  let end = new Date(start.getTime() + MEAL_DURATION_MINUTES * 60 * 1000)
  // HC forbids future timestamps — shift a “later today” meal back to now.
  if (end.getTime() > now.getTime()) {
    end = new Date(now.getTime())
    start = new Date(end.getTime() - MEAL_DURATION_MINUTES * 60 * 1000)
    // Keep the meal on its calendar day when possible.
    const dayStart = new Date(y!, (m ?? 1) - 1, d ?? 1, 0, 0, 0, 0)
    if (start.getTime() < dayStart.getTime()) start = dayStart
    if (start.getTime() >= end.getTime()) {
      start = new Date(end.getTime() - 60 * 1000)
    }
  }
  return { start, end }
}

export function mealExportName(meal: Pick<Meal, 'mealType' | 'items' | 'rawText'>): string {
  const label = MEAL_TYPE_LABELS[meal.mealType]
  const fromItems = meal.items
    .map((i) => i.name.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(', ')
  if (fromItems) return `${label}: ${fromItems}`.slice(0, 80)
  const raw = meal.rawText.trim().replace(/\s+/g, ' ')
  if (raw) return `${label}: ${raw}`.slice(0, 80)
  return label
}

export function shouldExportMeal(meal: Pick<Meal, 'planned' | 'totals'>): boolean {
  if (meal.planned) return false
  return Number.isFinite(meal.totals.kcal) && meal.totals.kcal > 0
}

async function canWriteQuietly(): Promise<boolean> {
  if (!isHealthExportSupported() || !isHealthExportEnabled()) return false
  return hasHealthExportPermission()
}

/** Persist a weigh-in to Health Connect (no-op if export off / no permission). */
export async function exportWeightToHealth(entry: WeightEntry): Promise<boolean> {
  if (!(await canWriteQuietly())) return false
  if (!(entry.kg > 0)) return false
  await NativeExport.saveWeight({
    clientRecordId: entry.id,
    kg: entry.kg,
    time: weightExportInstant(entry.date).toISOString(),
    clientRecordVersion: Date.now(),
  })
  return true
}

/** Persist a meal as NutritionRecord (kcal + macros). */
export async function exportMealToHealth(meal: Meal): Promise<boolean> {
  if (!(await canWriteQuietly())) return false
  if (!shouldExportMeal(meal)) return false
  const { start, end } = mealExportWindow(meal)
  await NativeExport.saveNutrition({
    clientRecordId: meal.id,
    startTime: start.toISOString(),
    endTime: end.toISOString(),
    kcal: meal.totals.kcal,
    protein: meal.totals.protein,
    fat: meal.totals.fat,
    carbs: meal.totals.carbs,
    name: mealExportName(meal),
    mealType: meal.mealType,
    clientRecordVersion: Date.now(),
  })
  return true
}

export async function removeWeightFromHealth(entry: Pick<WeightEntry, 'date'>): Promise<void> {
  if (!(await canWriteQuietly())) return
  await NativeExport.deleteWeight({
    time: weightExportInstant(entry.date).toISOString(),
  })
}

export async function removeMealFromHealth(
  meal: Pick<Meal, 'id' | 'date' | 'mealType'>,
): Promise<void> {
  if (!(await canWriteQuietly())) return
  const { start, end } = mealExportWindow(meal)
  await NativeExport.deleteNutrition({
    startTime: start.toISOString(),
    endTime: end.toISOString(),
    clientRecordId: meal.id,
  })
}

/**
 * Enable export: check HC, request write scopes, remember the preference.
 * Returns whether write access is granted.
 */
export async function enableHealthExport(): Promise<boolean> {
  await ensureHealthExportPermission()
  setHealthExportEnabled(true)
  return true
}

export async function disableHealthExport(): Promise<void> {
  setHealthExportEnabled(false)
}

/** Push recent local weight + meals into Health Connect. */
export async function backfillHealthExport(input: {
  weights: WeightEntry[]
  meals: Meal[]
  daysBack?: number
}): Promise<{ weights: number; meals: number }> {
  await ensureHealthExportPermission()
  setHealthExportEnabled(true)

  const daysBack = input.daysBack ?? 30
  const start = new Date()
  start.setHours(0, 0, 0, 0)
  start.setDate(start.getDate() - (daysBack - 1))
  const from = toLocalIsoDate(start)

  let weights = 0
  let meals = 0

  for (const entry of input.weights) {
    if (entry.date < from || !(entry.kg > 0)) continue
    await NativeExport.saveWeight({
      clientRecordId: entry.id,
      kg: entry.kg,
      time: weightExportInstant(entry.date).toISOString(),
      clientRecordVersion: Date.now(),
    })
    weights += 1
  }

  for (const meal of input.meals) {
    if (meal.date < from || !shouldExportMeal(meal)) continue
    const window = mealExportWindow(meal)
    await NativeExport.saveNutrition({
      clientRecordId: meal.id,
      startTime: window.start.toISOString(),
      endTime: window.end.toISOString(),
      kcal: meal.totals.kcal,
      protein: meal.totals.protein,
      fat: meal.totals.fat,
      carbs: meal.totals.carbs,
      name: mealExportName(meal),
      mealType: meal.mealType,
      clientRecordVersion: Date.now(),
    })
    meals += 1
  }

  return { weights, meals }
}

export async function openHealthConnectSettings(): Promise<void> {
  if (!isHealthExportSupported()) return
  await Health.openHealthConnectSettings()
}

function toLocalIsoDate(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** Fire-and-forget helper for save/delete hooks. */
export function queueHealthExport(task: () => Promise<unknown>): void {
  void task().catch(() => {
    // Export must never block diary writes.
  })
}
