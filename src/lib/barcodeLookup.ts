import { httpsCallable } from 'firebase/functions'
import { getFirebaseFunctions, isFirebaseConfigured } from '../firebase'
import type { MacroSet } from '../types'

export type BarcodeProductHit = {
  name: string
  brand?: string
  barcode: string
  package?: string
  per100g: MacroSet
  source: 'lenta' | 'samokat' | 'openfoodfacts'
  url?: string
}

export type BarcodeLookupResult = {
  found: boolean
  product?: BarcodeProductHit
  message?: string
}

const DEFAULT_ADDRESS = 'Новосибирск, Красный проспект 1'

export function isBarcodeLookupConfigured(): boolean {
  return isFirebaseConfigured()
}

export async function lookupBarcodeProduct(
  barcode: string,
  options?: { address?: string },
): Promise<BarcodeLookupResult> {
  const code = barcode.replace(/\D/g, '')
  if (code.length < 8) {
    return { found: false, message: 'Штрихкод слишком короткий' }
  }
  if (!isBarcodeLookupConfigured()) {
    return { found: false, message: 'Firebase не настроен — поиск по штрихкоду недоступен' }
  }

  const callable = httpsCallable<
    { barcode: string; address?: string },
    BarcodeLookupResult
  >(getFirebaseFunctions(), 'lookupBarcode')

  const { data } = await callable({
    barcode: code,
    address: options?.address?.trim() || DEFAULT_ADDRESS,
  })
  return data
}
