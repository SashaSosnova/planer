import { HttpsError, onCall } from 'firebase-functions/v2/https'
import { lentaProductDetails, lentaSearchProducts } from './lentaMcp'
import {
  barcodeSearchVariants,
  barcodesMatch,
  parseNutritionText,
  type MacroSet,
} from './parseNutritionText'

export type BarcodeProductHit = {
  name: string
  brand?: string
  barcode: string
  package?: string
  per100g: MacroSet
  source: 'lenta' | 'samokat' | 'openfoodfacts'
  url?: string
}

type LookupResult = {
  found: boolean
  product?: BarcodeProductHit
  message?: string
}

const DEFAULT_ADDRESS = 'Новосибирск, Красный проспект 1'

async function lookupOpenFoodFacts(barcode: string): Promise<BarcodeProductHit | null> {
  const url = `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(barcode)}?fields=product_name,brands,quantity,nutriments,code`
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Planer/1.2 (barcode lookup; personal calorie tracker)',
    },
  })
  if (!res.ok) return null
  const body = (await res.json()) as {
    status?: number
    product?: {
      product_name?: string
      brands?: string
      quantity?: string
      code?: string
      nutriments?: Record<string, number | undefined>
    }
  }
  if (body.status !== 1 || !body.product) return null
  const n = body.product.nutriments ?? {}
  const kcal = Number(n['energy-kcal_100g'] ?? n.energy_kcal_100g)
  const protein = Number(n.proteins_100g)
  const fat = Number(n.fat_100g)
  const carbs = Number(n.carbohydrates_100g)
  if (![kcal, protein, fat, carbs].some((v) => Number.isFinite(v) && v > 0)) return null
  const name = String(body.product.product_name ?? '').trim()
  if (!name) return null
  const brand = String(body.product.brands ?? '')
    .split(',')[0]
    ?.trim()
  return {
    name,
    ...(brand ? { brand } : {}),
    barcode: String(body.product.code ?? barcode),
    ...(body.product.quantity ? { package: body.product.quantity } : {}),
    per100g: {
      kcal: Math.round((Number.isFinite(kcal) ? kcal : 0) * 10) / 10,
      protein: Math.round((Number.isFinite(protein) ? protein : 0) * 10) / 10,
      fat: Math.round((Number.isFinite(fat) ? fat : 0) * 10) / 10,
      carbs: Math.round((Number.isFinite(carbs) ? carbs : 0) * 10) / 10,
    },
    source: 'openfoodfacts',
    url: `https://world.openfoodfacts.org/product/${encodeURIComponent(barcode)}`,
  }
}

async function lookupLenta(
  barcode: string,
  address: string,
): Promise<BarcodeProductHit | null> {
  const variants = barcodeSearchVariants(barcode)
  const seenIds = new Set<number>()
  const candidates: Array<{ id: number; name: string }> = []

  for (const query of variants) {
    const { items } = await lentaSearchProducts(query, address)
    for (const item of items) {
      if (seenIds.has(item.id)) continue
      seenIds.add(item.id)
      candidates.push({ id: item.id, name: item.name })
    }
    // Exact barcode query often returns 0–1 hits; stop early when we already have some.
    if (candidates.length > 0 && query === variants[0]) {
      // still try other variants if first was empty — handled by loop
    }
    if (candidates.length >= 8) break
  }

  let best: BarcodeProductHit | null = null
  for (const cand of candidates.slice(0, 8)) {
    const details = await lentaProductDetails(cand.id, address)
    if (!details) continue
    const ean = details.ean?.replace(/\D/g, '') ?? ''
    const matched = ean ? barcodesMatch(ean, barcode) : candidates.length === 1
    if (!matched && candidates.length > 1) continue

    const per100g = parseNutritionText(details.nutrition)
    if (!per100g) continue

    const hit: BarcodeProductHit = {
      name: details.name,
      ...(details.brand ? { brand: details.brand } : {}),
      barcode: ean || barcode,
      ...(details.package ? { package: details.package } : {}),
      per100g,
      source: 'lenta',
      ...(details.url ? { url: details.url } : {}),
    }
    if (ean && barcodesMatch(ean, barcode)) return hit
    if (!best) best = hit
  }
  return best
}

export const lookupBarcode = onCall(
  { region: 'europe-west1', timeoutSeconds: 60 },
  async (request): Promise<LookupResult> => {
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Нужна авторизация')
    }

    const barcode = String(request.data?.barcode ?? '').replace(/\D/g, '')
    if (barcode.length < 8 || barcode.length > 18) {
      throw new HttpsError('invalid-argument', 'Некорректный штрихкод')
    }
    const address =
      String(request.data?.address ?? '').trim() || DEFAULT_ADDRESS

    try {
      const lenta = await lookupLenta(barcode, address)
      if (lenta) return { found: true, product: lenta }

      // Samokat MCP requires per-user OAuth — not available as a silent server lookup.
      const off = await lookupOpenFoodFacts(barcode)
      if (off) {
        return {
          found: true,
          product: off,
          message:
            'В Ленте (НСК) не нашли КБЖУ — взяли из Open Food Facts. Самокат пока только с личным входом.',
        }
      }

      return {
        found: false,
        message:
          'Не нашли КБЖУ по штрихкоду в Ленте. Самокат требует отдельный OAuth — добавим позже. Можно ввести вручную.',
      }
    } catch (err) {
      throw new HttpsError(
        'internal',
        err instanceof Error ? err.message : 'Ошибка поиска по штрихкоду',
      )
    }
  },
)
