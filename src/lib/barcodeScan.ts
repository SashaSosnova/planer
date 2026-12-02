import { Capacitor } from '@capacitor/core'
import {
  BarcodeFormat,
  BarcodeScanner,
  GoogleBarcodeScannerModuleInstallState,
} from '@capacitor-mlkit/barcode-scanning'

export function isBarcodeScanSupported(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'
}

async function ensureGoogleScannerModule(): Promise<void> {
  const { available } = await BarcodeScanner.isGoogleBarcodeScannerModuleAvailable()
  if (available) return

  await BarcodeScanner.installGoogleBarcodeScannerModule()
  await new Promise<void>((resolve, reject) => {
    const handle = BarcodeScanner.addListener(
      'googleBarcodeScannerModuleInstallProgress',
      (event) => {
        if (event.state === GoogleBarcodeScannerModuleInstallState.COMPLETED) {
          void handle.then((h) => h.remove())
          resolve()
        } else if (event.state === GoogleBarcodeScannerModuleInstallState.FAILED) {
          void handle.then((h) => h.remove())
          reject(new Error('Не удалось установить модуль сканера Google'))
        }
      },
    )
  })
}

/**
 * Opens the Google system barcode UI (EAN/UPC). Returns digits or null if cancelled.
 */
export async function scanProductBarcode(): Promise<string | null> {
  if (!isBarcodeScanSupported()) {
    throw new Error('Сканер штрихкода доступен только в Android-приложении')
  }

  await ensureGoogleScannerModule()

  const { barcodes } = await BarcodeScanner.scan({
    formats: [
      BarcodeFormat.Ean13,
      BarcodeFormat.Ean8,
      BarcodeFormat.UpcA,
      BarcodeFormat.UpcE,
      BarcodeFormat.Code128,
    ],
  })

  const raw = barcodes[0]?.rawValue?.trim()
  if (!raw) return null
  const digits = raw.replace(/\D/g, '')
  return digits || null
}
