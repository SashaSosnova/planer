import type { MacroSet } from '../types'
import { round1 } from './nutrition'

/**
 * Parse free-form Russian nutrition lines from store cards, e.g.
 * «Белки – 15г, жиры – 5г, углеводы – 3г, 117 кКал»
 * Assumes values are already per 100 g when the card states that (Lenta).
 */
export function parseNutritionText(raw: string | null | undefined): MacroSet | null {
  if (!raw) return null
  const text = raw
    .replace(/\u00a0/g, ' ')
    .replace(/,/g, '.')
    .toLowerCase()

  const protein = matchNumber(text, /белк[аи]\s*[–\-:=]?\s*([\d.]+)/i)
  const fat = matchNumber(text, /жир[ыа]?\s*[–\-:=]?\s*([\d.]+)/i)
  const carbs = matchNumber(
    text,
    /(?:углевод(?:ы|ов)?|углев\.?)\s*[–\-:=]?\s*([\d.]+)/i,
  )
  const kcal =
    matchNumber(text, /([\d.]+)\s*(?:ккал|ккал\.|kcal)/i) ??
    matchNumber(text, /энерг(?:етическая\s+ценность|ия)[^\d]*([\d.]+)/i) ??
    matchNumber(text, /калор(?:ийн?ость)?[^\d]*([\d.]+)/i)

  if (kcal == null && protein == null && fat == null && carbs == null) return null

  const macros: MacroSet = {
    kcal: round1(kcal ?? estimateKcal(protein, fat, carbs)),
    protein: round1(protein ?? 0),
    fat: round1(fat ?? 0),
    carbs: round1(carbs ?? 0),
  }
  if (macros.kcal <= 0 && macros.protein <= 0 && macros.fat <= 0 && macros.carbs <= 0) {
    return null
  }
  return macros
}

function matchNumber(text: string, re: RegExp): number | null {
  const m = text.match(re)
  if (!m?.[1]) return null
  const n = Number(m[1])
  return Number.isFinite(n) && n >= 0 ? n : null
}

function estimateKcal(
  protein: number | null,
  fat: number | null,
  carbs: number | null,
): number {
  return (protein ?? 0) * 4 + (fat ?? 0) * 9 + (carbs ?? 0) * 4
}

/** Digits only, strip leading zeros for comparison (keep at least one digit). */
export function normalizeBarcodeDigits(code: string): string {
  const digits = code.replace(/\D/g, '')
  const trimmed = digits.replace(/^0+/, '')
  return trimmed || '0'
}

/**
 * Query variants for store search: scanned EAN-13 often lives in Lenta as GTIN-14
 * with a leading packaging digit (commonly `1`).
 */
export function barcodeSearchVariants(code: string): string[] {
  const digits = code.replace(/\D/g, '')
  if (!digits) return []
  const out: string[] = []
  const push = (v: string) => {
    if (v && !out.includes(v)) out.push(v)
  }
  push(digits)
  if (digits.length === 13) {
    push(`1${digits}`)
    push(`0${digits}`)
  }
  if (digits.length === 12) {
    // UPC-A → EAN-13
    push(`0${digits}`)
    push(`10${digits}`)
  }
  if (digits.length === 8) {
    push(digits)
  }
  if (digits.length < 14) {
    push(digits.padStart(14, '0'))
  }
  return out
}

/** True when store EAN and scanned code refer to the same GTIN. */
export function barcodesMatch(a: string, b: string): boolean {
  const da = normalizeBarcodeDigits(a)
  const db = normalizeBarcodeDigits(b)
  if (da === db) return true
  if (da.endsWith(db) || db.endsWith(da)) {
    const shorter = da.length <= db.length ? da : db
    return shorter.length >= 8
  }
  return false
}
