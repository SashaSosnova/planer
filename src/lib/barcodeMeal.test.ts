import { describe, expect, it } from 'vitest'
import {
  BARCODE_AUTO_LINK_MIN,
  decideBarcodeLink,
  findBarcodeLinkCandidates,
  findFoodByBarcode,
  parsePackageGrams,
} from './barcodeMeal'
import { generateAliases } from './foodAliases'
import type { FoodItem, MacroSet } from '../types'
import type { BarcodeProductHit } from './barcodeLookup'

const macros = (kcal: number): MacroSet => ({
  kcal,
  protein: 10,
  fat: 5,
  carbs: 3,
})

function food(
  name: string,
  opts?: Partial<Pick<FoodItem, 'id' | 'barcode' | 'brand' | 'aliases'>>,
): FoodItem {
  return {
    id: opts?.id ?? name,
    name,
    aliases: opts?.aliases ?? generateAliases(name),
    per100g: macros(100),
    kind: 'ingredient',
    updatedAt: 1,
    ...(opts?.brand ? { brand: opts.brand } : {}),
    ...(opts?.barcode ? { barcode: opts.barcode } : {}),
  }
}

const hit = (
  name: string,
  barcode = '4600605029319',
  brand?: string,
): BarcodeProductHit => ({
  name,
  barcode,
  per100g: macros(200),
  source: 'lenta',
  ...(brand ? { brand } : {}),
})

describe('parsePackageGrams', () => {
  it('reads grams from package strings', () => {
    expect(parsePackageGrams('200 г')).toBe(200)
    expect(parsePackageGrams('0,18 кг')).toBeUndefined()
    expect(parsePackageGrams(undefined)).toBeUndefined()
  })
})

describe('findFoodByBarcode', () => {
  it('matches GTIN variants', () => {
    const foods = [food('Йогурт', { barcode: '14600605029319' })]
    expect(findFoodByBarcode(foods, '4600605029319')?.name).toBe('Йогурт')
  })

  it('returns null when nothing has the code', () => {
    expect(findFoodByBarcode([food('Хлеб')], '4600605029319')).toBeNull()
  })
})

describe('findBarcodeLinkCandidates / decideBarcodeLink', () => {
  it('offers soft matches above the link floor', () => {
    const local = food('Творожный сыр')
    const candidates = findBarcodeLinkCandidates(
      hit('Сыр творожный Президент', '4600605029319', 'Президент'),
      [local, food('Хлеб')],
    )
    expect(candidates.some((c) => c.food.id === local.id)).toBe(true)
    expect(candidates[0]!.score).toBeGreaterThanOrEqual(50)
  })

  it('skips foods that already have a different barcode', () => {
    const taken = food('Творожный сыр', { barcode: '4600000000000' })
    const candidates = findBarcodeLinkCandidates(hit('Творожный сыр'), [taken])
    expect(candidates).toHaveLength(0)
  })

  it('auto-links only when the folded names match exactly', () => {
    const local = food('Творожный сыр Президент')
    const decision = decideBarcodeLink(hit('Творожный сыр Президент'), [local])
    expect(decision.kind).toBe('auto_link')
    if (decision.kind === 'auto_link') {
      expect(decision.food.id).toBe(local.id)
    }
    expect(
      findBarcodeLinkCandidates(hit('Творожный сыр Президент'), [local])[0]!
        .score,
    ).toBeGreaterThanOrEqual(BARCODE_AUTO_LINK_MIN)
  })

  it('asks to choose when names are only similar', () => {
    const local = food('Творожный сыр')
    const decision = decideBarcodeLink(
      hit('Сыр творожный Президент', '4600605029319', 'Президент'),
      [local],
    )
    expect(decision.kind).toBe('choose')
    if (decision.kind === 'choose') {
      expect(decision.candidates[0]!.food.name).toBe('Творожный сыр')
    }
  })

  it('creates when nothing is similar', () => {
    const decision = decideBarcodeLink(hit('Энергетический напиток'), [
      food('Творог'),
    ])
    expect(decision.kind).toBe('create')
  })
})
