import { describe, expect, it } from 'vitest'
import {
  MEAL_EXPORT_HOURS,
  WEIGHT_EXPORT_HOUR,
  mealExportName,
  mealExportWindow,
  shouldExportMeal,
  weightExportInstant,
} from './healthExport'

describe('weightExportInstant', () => {
  it('uses local morning hour for the given date', () => {
    const instant = weightExportInstant('2026-03-15')
    expect(instant.getFullYear()).toBe(2026)
    expect(instant.getMonth()).toBe(2)
    expect(instant.getDate()).toBe(15)
    expect(instant.getHours()).toBe(WEIGHT_EXPORT_HOUR)
    expect(instant.getMinutes()).toBe(0)
  })
})

describe('mealExportWindow', () => {
  it('maps meal types to fixed local hours', () => {
    const lunch = mealExportWindow({ date: '2026-03-15', mealType: 'lunch' })
    expect(lunch.start.getHours()).toBe(MEAL_EXPORT_HOURS.lunch)
    expect(lunch.end.getTime() - lunch.start.getTime()).toBe(30 * 60 * 1000)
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
