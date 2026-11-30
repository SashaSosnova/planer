import type { FoodRef, MealItem, MealType, ParsedMealDraft } from '../types'
import { stripEatingOutMarkers, textSuggestsEatingOut } from './eatingOut'
import { defaultGramsForFoodName, portionSizeGrams } from './foodPortion'
import { findBestFood, resolveCatalogMatch, scoreFoodMatch } from './foodMatch'
import { defaultMealTypeForNow } from './labels'
import { isComplexMealText } from './mealComplexity'
import {
  restaurantPortionGrams,
  round1,
  scalePer100g,
  sumMacros,
} from './nutrition'
import { unmatchedMealItem } from './mealUnknown'

const DEFAULT_GRAMS = 100
const DECIMAL_GUARD = '\uE000'

type Segment = {
  raw: string
  name: string
  grams: number | null
  pieces: number | null
}

type AddonRule = {
  match: RegExp
  grams: number
  label: (withPart: string) => string
}

/** Only expand known simple add-ons — not «с кабачком и курицей». */
const WITH_PART_DEFAULTS: AddonRule[] = [
  {
    match: /^молок/,
    grams: 60,
    label: (withPart) => {
      const fat = withPart.match(/(\d+[.,]\d+)\s*%/)
      return fat ? `молоко ${fat[1].replace('.', ',')}%` : 'молоко'
    },
  },
  { match: /^сливк/, grams: 30, label: () => 'сливки' },
  { match: /^сахар/, grams: 7, label: () => 'сахар' },
  { match: /^м[её]д/, grams: 10, label: () => 'мёд' },
  { match: /^масло$/, grams: 10, label: () => 'масло' },
  { match: /^сыром$|^сыр$/, grams: 20, label: () => 'сыр' },
  { match: /^сметан/, grams: 30, label: () => 'сметана' },
]

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function protectDecimals(text: string): string {
  return text.replace(/(\d),(\d)/g, `$1${DECIMAL_GUARD}$2`)
}

function restoreDecimals(text: string): string {
  return text.replaceAll(DECIMAL_GUARD, ',')
}

const GRAM_UNIT = '(?:грамм(?:а|ов)?|гр|г|мл|ml|g)'
const KG_UNIT = '(?:кг|kg)'
const PIECE_UNIT = '(?:шт\\.?|штук(?:и|а)?)'
const APPROX_PREFIX = /^(?:около|примерно|где[- ]?то|порядка|~)\s+/iu
const APPROX_MID = /\s+(?:примерно|около|где[- ]?то)\s+/iu

export type MealQuantity = {
  name: string
  grams: number | null
  /** «2 шт» / «2 яйца» — count of catalog portions. */
  pieces: number | null
}

function toGrams(value: number, unit: string): number {
  return /кг|kg/i.test(unit) ? round1(value * 1000) : value
}

function stripApproxWords(text: string): string {
  return text.replace(APPROX_PREFIX, '').replace(APPROX_MID, ' ').replace(/\s+/g, ' ').trim()
}

function parsePieceCount(raw: string): number | null {
  const n = Number(raw.replace(',', '.'))
  if (!Number.isFinite(n) || n <= 0 || n > 99) return null
  return Math.round(n * 10) / 10
}

/** Resolve extracted quantity to grams once the catalog (or name default) is known. */
export function mealQuantityToGrams(
  qty: Pick<MealQuantity, 'grams' | 'pieces'>,
  food: Parameters<typeof portionSizeGrams>[0],
  nameHint?: string,
): number {
  if (qty.grams != null && qty.grams > 0) return qty.grams
  const portion = portionSizeGrams(food, nameHint)
  if (qty.pieces != null && qty.pieces > 0) {
    return Math.round(qty.pieces * portion * 10) / 10
  }
  return portion
}

/**
 * «творог 200 г» / «200 г творога» / «яйца 2 шт» / «2 шт яйца» / «2 яйца».
 */
export function extractMealGrams(part: string): MealQuantity {
  const text = stripApproxWords(part.trim())
  if (!text) return { name: '', grams: null, pieces: null }

  const unit = `(?:${GRAM_UNIT}|${KG_UNIT})`

  const trailing = text.match(
    new RegExp(`^(.*?)\\s+(\\d+(?:[.,]\\d+)?)\\s*(${unit})\\s*$`, 'iu'),
  )
  if (trailing) {
    const raw = Number(trailing[2].replace(',', '.'))
    const grams = toGrams(raw, trailing[3])
    const name = trailing[1].trim()
    if (name && Number.isFinite(grams) && grams > 0) {
      return { name, grams, pieces: null }
    }
  }

  const leading = text.match(
    new RegExp(`^(\\d+(?:[.,]\\d+)?)\\s*(${unit})\\s+(.+)$`, 'iu'),
  )
  if (leading) {
    const raw = Number(leading[1].replace(',', '.'))
    const grams = toGrams(raw, leading[2])
    const name = leading[3].trim()
    if (name && Number.isFinite(grams) && grams > 0) {
      return { name, grams, pieces: null }
    }
  }

  const trailingPieces = text.match(
    new RegExp(`^(.*?)\\s+(\\d+(?:[.,]\\d+)?)\\s*(${PIECE_UNIT})\\s*$`, 'iu'),
  )
  if (trailingPieces) {
    const pieces = parsePieceCount(trailingPieces[2])
    const name = trailingPieces[1].trim()
    if (name && pieces != null) return { name, grams: null, pieces }
  }

  const leadingPieces = text.match(
    new RegExp(`^(\\d+(?:[.,]\\d+)?)\\s*(${PIECE_UNIT})\\s+(.+)$`, 'iu'),
  )
  if (leadingPieces) {
    const pieces = parsePieceCount(leadingPieces[1])
    const name = leadingPieces[3].trim()
    if (name && pieces != null) return { name, grams: null, pieces }
  }

  // «2 яйца» / «3 банана» — leading integer without unit (not «2% молоко»).
  const leadingCount = text.match(/^(\d{1,2})\s+(\p{L}.*)$/u)
  if (leadingCount) {
    const pieces = parsePieceCount(leadingCount[1])
    const name = leadingCount[2].trim()
    if (pieces != null && pieces <= 30 && name) {
      return { name, grams: null, pieces }
    }
  }

  return { name: text, grams: null, pieces: null }
}

function extractGrams(part: string): { name: string; grams: number | null } {
  return extractMealGrams(part)
}

function defaultGramsForBase(name: string): number {
  return defaultGramsForFoodName(name) ?? DEFAULT_GRAMS
}

function resolveAddon(withPart: string): { name: string; grams: number } | null {
  const withNorm = normalize(withPart)
  for (const rule of WITH_PART_DEFAULTS) {
    if (rule.match.test(withNorm)) {
      return { name: rule.label(withPart), grams: rule.grams }
    }
  }
  return null
}

/** Expand only «кофе с молоком», not dish titles with «с … и …». */
function expandWithParts(seg: Segment): Segment[] {
  const m = seg.name.match(/^(.+?)\s+с\s+(.+)$/i)
  if (!m) return [seg]

  const baseName = m[1].trim()
  const withPart = m[2].trim()
  // Don't break multi-ingredient dish names
  if (/\sи\s/i.test(withPart) || withPart.split(/\s+/).length > 3) {
    return [seg]
  }

  const addon = resolveAddon(withPart)
  if (!addon) return [seg]

  // Explicit total weight (e.g. «кофе с молоком 200 г») — allocate, don't double-count.
  if (seg.grams != null && seg.grams > 0) {
    const addonGrams = Math.min(addon.grams, seg.grams)
    const baseGrams = round1(seg.grams - addonGrams)
    if (baseGrams <= 0) return [seg]
    return [
      { raw: baseName, name: baseName, grams: baseGrams, pieces: null },
      {
        raw: `${addon.name} ${addonGrams} г`,
        name: addon.name,
        grams: addonGrams,
        pieces: null,
      },
    ]
  }

  return [
    {
      raw: baseName,
      name: baseName,
      // null → toItem uses catalog portionGrams when available
      grams: null,
      pieces: seg.pieces,
    },
    {
      raw: `${addon.name} ${addon.grams} г`,
      name: addon.name,
      grams: addon.grams,
      pieces: null,
    },
  ]
}

/** Split meal lists on commas — not on «и» (breaks dish names). */
function splitList(text: string): string[] {
  return protectDecimals(text)
    .split(/[,;\n]+/)
    .map((p) => restoreDecimals(p).trim())
    .filter(Boolean)
}

/**
 * «бутерброд и кофе» → two items. Skip long / weighted phrases
 * («мясо и картошка 300 г», dish titles).
 */
function splitSimpleAndList(text: string): string[] | null {
  if (/[,;\n]/.test(text)) return null
  const parts = text
    .split(/\s+и\s+/i)
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length < 2 || parts.length > 6) return null
  if (parts.some((p) => p.length > 36 || /\d/.test(p))) return null
  return parts
}

function splitSegments(text: string, foods: FoodRef[] = []): Segment[] {
  const andParts = splitSimpleAndList(text)
  const chunks = andParts ?? splitList(text)
  const segments: Segment[] = []
  for (const raw of chunks) {
    const { name, grams, pieces } = extractGrams(raw)
    // Keep only a strong full-phrase catalog hit (e.g. dish «Кофе с молоком»).
    // Weak base hits («Кофе» for «кофе с молоком») must still expand add-ons.
    const matched = name && foods.length > 0 ? findBestFood(name, foods, 70) : null
    if (matched && scoreFoodMatch(name, matched) >= 88) {
      segments.push({ raw, name, grams, pieces })
      continue
    }
    segments.push(...expandWithParts({ raw, name, grams, pieces }))
  }
  return segments
}

function toItem(
  name: string,
  grams: number | null,
  foods: FoodRef[],
  eatingOut: boolean,
  pieces: number | null = null,
): MealItem {
  if (!eatingOut) {
    const resolved = resolveCatalogMatch(name, foods, { minScore: 70 })
    if (resolved.kind === 'match') {
      const matched = resolved.food
      const g = mealQuantityToGrams({ grams, pieces }, matched, matched.name)
      const macros = scalePer100g(matched.per100g, g)
      return {
        name: matched.name,
        grams: g,
        foodId: matched.id,
        ...macros,
        source: 'library',
      }
    }
  }
  const g =
    grams != null && grams > 0
      ? grams
      : pieces != null && pieces > 0
        ? mealQuantityToGrams({ grams: null, pieces }, null, name)
        : eatingOut
          ? restaurantPortionGrams(name)
          : defaultGramsForBase(name)
  return unmatchedMealItem(name, g)
}

/** If the whole phrase is a known product/dish — one line, no splitting. */
function tryMatchWholeFood(
  text: string,
  foods: FoodRef[],
  mealType: MealType | undefined,
  eatingOut: boolean,
): ParsedMealDraft | null {
  if (eatingOut || foods.length === 0) return null
  // Multi-item lists must go through splitSegments, not a single fuzzy hit.
  if (/[,;\n]/.test(text)) return null

  const collapsed = text.replace(/\s+/g, ' ').trim()
  const qty = extractGrams(collapsed)
  if (!qty.name) return null

  // Prefer dishes / longer names — lower min score for near-exact titles
  const resolved = resolveCatalogMatch(qty.name, foods, { minScore: 70 })
  if (resolved.kind !== 'match') return null
  const matched = resolved.food

  const g = mealQuantityToGrams(qty, matched, matched.name)
  const macros = scalePer100g(matched.per100g, g)
  const item: MealItem = {
    name: matched.name,
    grams: g,
    foodId: matched.id,
    ...macros,
    source: 'library',
  }

  return {
    mealType: mealType ?? defaultMealTypeForNow(),
    items: [item],
    totals: sumMacros([item]),
    isApproximate: false,
    eatingOut: false,
    parseSource: 'library',
    notes:
      matched.kind === 'dish'
        ? 'Найдено готовое блюдо из справочника — без разбивки на ингредиенты.'
        : 'Совпало с продуктом из справочника.',
  }
}

function parseAsSingleDish(
  text: string,
  foods: FoodRef[],
  mealType: MealType | undefined,
  eatingOut: boolean,
): ParsedMealDraft {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  const extracted = extractGrams(collapsed)
  const rawName = extracted.name || collapsed
  const grams =
    extracted.grams != null && extracted.grams > 0
      ? extracted.grams
      : extracted.pieces != null && extracted.pieces > 0
        ? mealQuantityToGrams(extracted, null, rawName)
        : eatingOut
          ? restaurantPortionGrams(rawName)
          : DEFAULT_GRAMS

  let name = rawName
  const cut = rawName.search(/,\s*заправка|,?\s*украшен/i)
  if (cut > 10) name = rawName.slice(0, cut).trim()
  if (name.length > 64) name = `${name.slice(0, 61).trim()}…`

  // Try library dish before generic estimate
  const whole = tryMatchWholeFood(collapsed, foods, mealType, false)
  if (whole) return { ...whole, eatingOut, isApproximate: eatingOut || whole.isApproximate }

  const item = toItem(name, grams, foods, true, extracted.pieces)
  const unmatched = item.source === 'unknown'
  return {
    mealType: mealType ?? defaultMealTypeForNow(),
    items: [item],
    totals: sumMacros([item]),
    isApproximate: true,
    eatingOut,
    parseSource: 'local',
    notes: unmatched
      ? 'Сложное блюдо — КБЖУ не заданы. Уточните в справочнике, оцените ИИ или подключите DeepSeek.'
      : 'Локальная оценка (без LLM): одно блюдо по весу в конце. Подключите DeepSeek для умнее.',
  }
}

export function parseMealLocal(
  text: string,
  foods: FoodRef[],
  mealType?: MealType,
  eatingOutHint = false,
): ParsedMealDraft {
  const eatingOut = eatingOutHint || textSuggestsEatingOut(text)
  const cleaned = stripEatingOutMarkers(text) || text

  const whole = tryMatchWholeFood(cleaned, foods, mealType, eatingOut)
  if (whole) return whole

  if (isComplexMealText(cleaned)) {
    return parseAsSingleDish(cleaned, foods, mealType, eatingOut)
  }

  const segments = eatingOut
    ? splitList(cleaned).map((raw) => {
        const { name, grams, pieces } = extractGrams(raw)
        return { raw, name, grams, pieces }
      })
    : splitSegments(cleaned, foods)

  const items: MealItem[] = segments.map((seg) =>
    toItem(seg.name, seg.grams, foods, eatingOut, seg.pieces),
  )

  const expanded =
    !eatingOut &&
    segments.length > 1 &&
    /\sс\s/i.test(cleaned) &&
    !/\sи\s/i.test(cleaned)

  return {
    mealType: mealType ?? defaultMealTypeForNow(),
    items,
    totals: sumMacros(items),
    isApproximate: eatingOut || items.some((i) => i.source === 'estimate' || i.source === 'unknown'),
    eatingOut,
    parseSource: 'local',
    notes: eatingOut
      ? items.every((i) => i.source === 'unknown')
        ? 'Вне дома — КБЖУ не заданы (нужна оценка ИИ или ручной ввод).'
        : 'Локальная оценка «вне дома» (без LLM).'
      : expanded
        ? 'Локальный разбор: составные позиции (кофе с молоком и т.п.).'
        : items.some((i) => i.source === 'unknown')
          ? 'Есть позиции не из справочника — КБЖУ не подставлялись.'
          : items.some((i) => i.source === 'estimate')
            ? 'Локальная оценка без LLM — грубые средние по типу продукта.'
            : undefined,
  }
}
