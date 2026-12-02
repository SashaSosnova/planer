import { describe, expect, it } from 'vitest'
import {
  MEAL_EXPORT_HOURS,
  WEIGHT_EXPORT_HOUR,
  clampToNotFuture,
  mealExportName,
  mealExportWindow,
  shouldExportMeal,
  weightExportInstant,
} from './healthExport'

describe('clampToNotFuture', () => {
  it('leaves past timestamps alone', () => {
    const now = new Date('2026-03-15T12:00:00')
    const past = new Date('2026-03-15T08:00:00')
    expect(clampToNotFuture(past, now).getTime()).toBe(past.getTime())
  })

  it('clamps future timestamps to now', () => {
    const now = new Date('2026-03-15T12:00:00')
    const future = new Date('2026-03-15T19:00:00')
    expect(clampToNotFuture(future, now).getTime()).toBe(now.getTime())
  })
})

describe('weightExportInstant', () => {
  it('uses local morning hour for the given date', () => {
    const now = new Date(2026, 2, 15, 18, 0, 0, 0)
    const instant = weightExportInstant('2026-03-15', now)
    expect(instant.getFullYear()).toBe(2026)
    expect(instant.getMonth()).toBe(2)
    expect(instant.getDate()).toBe(15)
    expect(instant.getHours()).toBe(WEIGHT_EXPORT_HOUR)
    expect(instant.getMinutes()).toBe(0)
  })

  it('clamps morning weigh-in when syncing before that hour', () => {
    const now = new Date(2026, 2, 15, 7, 0, 0, 0)
    const instant = weightExportInstant('2026-03-15', now)
    expect(instant.getTime()).toBe(now.getTime())
  })
})

describe('mealExportWindow', () => {
  it('maps meal types to fixed local hours', () => {
    const now = new Date(2026, 2, 15, 23, 0, 0, 0)
    const lunch = mealExportWindow({ date: '2026-03-15', mealType: 'lunch' }, now)
    expect(lunch.start.getHours()).toBe(MEAL_EXPORT_HOURS.lunch)
    expect(lunch.end.getTime() - lunch.start.getTime()).toBe(30 * 60 * 1000)
  })

  it('shifts a later-today dinner back so end is not in the future', () => {
    const now = new Date(2026, 2, 15, 14, 0, 0, 0)
    const dinner = mealExportWindow({ date: '2026-03-15', mealType: 'dinner' }, now)
    expect(dinner.end.getTime()).toBeLessThanOrEqual(now.getTime())
    expect(dinner.start.getTime()).toBeLessThan(dinner.end.getTime())
    expect(dinner.start.getDate()).toBe(15)
  })
})

describe('mealExportName', () => {
  it('prefers item names under the meal label', () => {
    expect(
      mealExportName({
        mealType: 'breakfast',
        items: [
          { name: 'Овсянка', grams: 100, kcal: 100, protein: 1, fat: 1, carbs: 1, source: 'library' },
          { name: 'Яйцо', grams: 50, kcal: 70, protein: 1, fat: 1, carbs: 1, source: 'library' },
        ],
        rawText: 'ignored',
      }),
    ).toBe('Завтрак: Овсянка, Яйцо')
  })

  it('falls back to meal label alone', () => {
    expect(
      mealExportName({
        mealType: 'dinner',
        items: [],
        rawText: '  ',
      }),
    ).toBe('Ужин')
  })
})

describe('shouldExportMeal', () => {
  it('skips planned meals and empty kcal', () => {
    expect(
      shouldExportMeal({
        planned: true,
        totals: { kcal: 500, protein: 0, fat: 0, carbs: 0 },
      }),
    ).toBe(false)
    expect(
      shouldExportMeal({
        planned: false,
        totals: { kcal: 0, protein: 0, fat: 0, carbs: 0 },
      }),
    ).toBe(false)
    expect(
      shouldExportMeal({
        planned: false,
        totals: { kcal: 320, protein: 10, fat: 10, carbs: 30 },
      }),
    ).toBe(true)
  })
})
