import { lookupBarcodeProduct, type BarcodeProductHit } from './barcodeLookup'
import { findFoodCandidates } from './foodMatch'
import { barcodesMatch } from './parseNutritionText'
import type { FoodItem } from '../types'

/** Offer link when catalog similarity is at least this score. */
export const BARCODE_LINK_FLOOR = 50
/** Silent attach barcode when a single candidate reaches this. */
export const BARCODE_AUTO_LINK_MIN = 90

export type BarcodeLinkCandidate = {
  food: FoodItem
  score: number
}

export type BarcodeMealResolve =
  | { kind: 'known'; food: FoodItem }
  | { kind: 'auto_link'; food: FoodItem; hit: BarcodeProductHit }
  | { kind: 'choose'; hit: BarcodeProductHit; candidates: BarcodeLinkCandidate[] }
  | { kind: 'create'; hit: BarcodeProductHit }
  | { kind: 'not_found'; message: string }

export function parsePackageGrams(pkg: string | undefined): number | undefined {
  if (!pkg) return undefined
  // Avoid \\b after Cyrillic «г» — JS word boundaries are ASCII-oriented.
  const m = pkg.replace(',', '.').match(/(\d+(?:\.\d+)?)\s*(?:гр|г|g)(?=$|[\s.,;)/])/i)
  if (!m) return undefined
  const n = Number(m[1])
  return Number.isFinite(n) && n > 0 && n <= 5000 ? Math.round(n * 10) / 10 : undefined
}

function foldName(value: string): string {
  return value
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function findFoodByBarcode(
  foods: FoodItem[],
  code: string,
): FoodItem | null {
  const digits = code.replace(/\D/g, '')
  if (digits.length < 8) return null
  return foods.find((f) => f.barcode && barcodesMatch(f.barcode, digits)) ?? null
}

/**
 * Local foods that look like the scanned product and don't already carry a
 * different barcode — candidates to attach this code to.
 */
export function findBarcodeLinkCandidates(
  hit: Pick<BarcodeProductHit, 'name' | 'brand' | 'barcode'>,
  foods: FoodItem[],
): BarcodeLinkCandidate[] {
  const query = [hit.name, hit.brand].filter(Boolean).join(' ').trim()
  if (!query) return []

  const scanned = hit.barcode.replace(/\D/g, '')
  const byId = new Map(foods.map((f) => [f.id, f]))
  const scored = findFoodCandidates(query, foods, BARCODE_LINK_FLOOR, 12)

  // Also try name-only if brand diluted the match.
  const nameOnly =
    hit.brand && hit.name.trim()
      ? findFoodCandidates(hit.name.trim(), foods, BARCODE_LINK_FLOOR, 12)
      : []

  const best = new Map<string, number>()
  for (const c of [...scored, ...nameOnly]) {
    const prev = best.get(c.food.id) ?? 0
    if (c.score > prev) best.set(c.food.id, c.score)
  }

  const out: BarcodeLinkCandidate[] = []
  for (const [id, score] of best) {
    const food = byId.get(id)
    if (!food) continue
    if (food.barcode && scanned && !barcodesMatch(food.barcode, scanned)) continue
    out.push({ food, score })
  }
  out.sort((a, b) => b.score - a.score || a.food.name.length - b.food.name.length)
  return out
}

export function decideBarcodeLink(
  hit: BarcodeProductHit,
  foods: FoodItem[],
): Extract<BarcodeMealResolve, { kind: 'auto_link' | 'choose' | 'create' }> {
  const candidates = findBarcodeLinkCandidates(hit, foods)
  if (candidates.length === 0) return { kind: 'create', hit }

  const hitFolded = foldName(hit.name)
  // Silent link only for an exact (folded) name match — soft cousins like
  // «Творожный сыр» vs «Сыр творожный Президент» always go through the picker.
  const exact = candidates.filter(
    (c) => c.score >= BARCODE_AUTO_LINK_MIN && foldName(c.food.name) === hitFolded,
  )
  if (exact.length === 1) {
    return { kind: 'auto_link', food: exact[0]!.food, hit }
  }
  return { kind: 'choose', hit, candidates }
}

/** Local barcode hit, else network + link/create decision. */
export async function resolveBarcodeForMeal(
  code: string,
  foods: FoodItem[],
): Promise<BarcodeMealResolve> {
  const digits = code.replace(/\D/g, '')
  if (digits.length < 8) {
    return { kind: 'not_found', message: 'Штрихкод слишком короткий' }
  }

  const known = findFoodByBarcode(foods, digits)
  if (known) return { kind: 'known', food: known }

  const result = await lookupBarcodeProduct(digits)
  if (!result.found || !result.product) {
    return {
      kind: 'not_found',
      message: result.message ?? 'Продукт по штрихкоду не найден',
    }
  }

  return decideBarcodeLink(result.product, foods)
}
