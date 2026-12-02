import { describe, expect, it } from 'vitest'
import {
  barcodeSearchVariants,
  barcodesMatch,
  normalizeBarcodeDigits,
  parseNutritionText,
} from './parseNutritionText'

describe('parseNutritionText', () => {
  it('parses Lenta-style freeform nutrition', () => {
    expect(
      parseNutritionText('Белки – 15г, жиры – 5г, углеводы – 3г, 117 кКал'),
    ).toEqual({ kcal: 117, protein: 15, fat: 5, carbs: 3 })
  })

  it('accepts comma decimals and estimates kcal from macros', () => {
    expect(parseNutritionText('Белки 3,2 г; жиры 3,5 г; углеводы 4,7 г')).toEqual({
      kcal: 63.1,
      protein: 3.2,
      fat: 3.5,
      carbs: 4.7,
    })
  })

  it('returns null for empty garbage', () => {
    expect(parseNutritionText('состав: молоко')).toBeNull()
    expect(parseNutritionText('')).toBeNull()
  })
})

describe('barcode helpers', () => {
  it('builds GTIN-14 variants for EAN-13', () => {
    const variants = barcodeSearchVariants('4600605029319')
    expect(variants).toContain('4600605029319')
    expect(variants).toContain('14600605029319')
    expect(variants).toContain('04600605029319')
  })

  it('matches Lenta GTIN-14 to scanned EAN-13', () => {
    expect(barcodesMatch('14600605029319', '4600605029319')).toBe(true)
    expect(normalizeBarcodeDigits('0460')).toBe('460')
  })
})
