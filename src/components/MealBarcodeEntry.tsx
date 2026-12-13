import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  parsePackageGrams,
  resolveBarcodeForMeal,
  type BarcodeLinkCandidate,
} from '../lib/barcodeMeal'
import type { BarcodeProductHit } from '../lib/barcodeLookup'
import { isBarcodeScanSupported, scanProductBarcode } from '../lib/barcodeScan'
import { generateAliases } from '../lib/foodAliases'
import { inferFoodCategory } from '../lib/foodCategory'
import { barcodesMatch } from '../lib/parseNutritionText'
import type { FoodItem } from '../types'

type PendingBarcodeLink = {
  hit: BarcodeProductHit
  candidates: BarcodeLinkCandidate[]
}

type SaveFood = (
  input: Omit<FoodItem, 'id' | 'updatedAt'> & { id?: string },
) => Promise<FoodItem>

type Options = {
  foods: FoodItem[]
  onSaveFood: SaveFood
  /** Append the resolved product to the meal. */
  onAddFood: (food: FoodItem, note?: string) => void
  /** Parse, save, or estimate in progress. */
  busy?: boolean
  /** Speech dictation in progress. Blocks the scanner only. */
  listening?: boolean
  onError?: (message: string | null) => void
  onInfo?: (message: string | null) => void
  /** Drop an in-progress scan when the edited meal changes. */
  resetKey?: string
}

function foodInputFromExisting(
  food: FoodItem,
  barcode: string,
): Omit<FoodItem, 'id' | 'updatedAt'> & { id: string } {
  return {
    id: food.id,
    name: food.name,
    aliases: food.aliases,
    per100g: food.per100g,
    kind: food.kind ?? 'ingredient',
    ...(food.recipe ? { recipe: food.recipe } : {}),
    ...(food.brand ? { brand: food.brand } : {}),
    ...(food.category ? { category: food.category } : {}),
    ...(food.portionGrams != null ? { portionGrams: food.portionGrams } : {}),
    ...(food.menuId ? { menuId: food.menuId } : {}),
    barcode,
  }
}

/**
 * Scan or type a barcode and add the product to a meal draft.
 * Shared by the add-meal screen and the meal editor.
 */
export function useMealBarcode({
  foods,
  onSaveFood,
  onAddFood,
  busy = false,
  listening = false,
  onError,
  onInfo,
  resetKey,
}: Options): {
  scanBusy: boolean
  scan: () => Promise<void>
  dismiss: () => void
  panels: ReactNode
} {
  const [scanBusy, setScanBusy] = useState(false)
  const [showEntry, setShowEntry] = useState(false)
  const [code, setCode] = useState('')
  const [pending, setPending] = useState<PendingBarcodeLink | null>(null)
  const scanBusyRef = useRef(false)
  const foodsRef = useRef(foods)
  const onSaveFoodRef = useRef(onSaveFood)
  const onAddFoodRef = useRef(onAddFood)
  const onErrorRef = useRef(onError)
  const onInfoRef = useRef(onInfo)
  const busyRef = useRef(busy)
  const listeningRef = useRef(listening)
  foodsRef.current = foods
  onSaveFoodRef.current = onSaveFood
  onAddFoodRef.current = onAddFood
  onErrorRef.current = onError
  onInfoRef.current = onInfo
  busyRef.current = busy
  listeningRef.current = listening

  const setBusyFlag = (value: boolean) => {
    scanBusyRef.current = value
    setScanBusy(value)
  }

  const dismiss = () => {
    setPending(null)
    setShowEntry(false)
    setCode('')
  }

  const resetKeyRef = useRef(resetKey)
  useEffect(() => {
    if (resetKeyRef.current === resetKey) return
    resetKeyRef.current = resetKey
    setPending(null)
    setShowEntry(false)
    setCode('')
  }, [resetKey])

  const finishAdd = (food: FoodItem, note?: string) => {
    setPending(null)
    setShowEntry(false)
    setCode('')
    const text = note ?? `«${food.name}» добавлен`
    onErrorRef.current?.(null)
    onInfoRef.current?.(text)
    onAddFoodRef.current(food, text)
  }

  const linkBarcodeToFood = async (food: FoodItem, hit: BarcodeProductHit) => {
    const digits = hit.barcode.replace(/\D/g, '')
    const saved =
      food.barcode && barcodesMatch(food.barcode, digits)
        ? food
        : await onSaveFoodRef.current(foodInputFromExisting(food, digits))
    finishAdd(saved, `Штрихкод привязан к «${saved.name}»`)
  }

  const createFoodFromHit = async (hit: BarcodeProductHit) => {
    const portionGrams = parsePackageGrams(hit.package)
    const saved = await onSaveFoodRef.current({
      name: hit.name,
      aliases: generateAliases(hit.name),
      per100g: hit.per100g,
      kind: 'ingredient',
      ...(hit.brand ? { brand: hit.brand } : {}),
      category: inferFoodCategory(hit.name),
      ...(portionGrams != null ? { portionGrams } : {}),
      barcode: hit.barcode.replace(/\D/g, ''),
    })
    finishAdd(saved, `«${saved.name}» добавлен в каталог и в приём`)
  }

  const runAction = async (action: () => Promise<void>) => {
    if (scanBusyRef.current || busyRef.current) return
    setBusyFlag(true)
    onErrorRef.current?.(null)
    try {
      await action()
    } catch (err) {
      onInfoRef.current?.(null)
      onErrorRef.current?.(err instanceof Error ? err.message : 'Ошибка штрихкода')
    } finally {
      setBusyFlag(false)
    }
  }

  const applyCode = async (rawCode: string) => {
    const digits = rawCode.replace(/\D/g, '')
    if (digits.length < 8) {
      onInfoRef.current?.(null)
      onErrorRef.current?.('Штрихкод слишком короткий')
      return
    }
    if (scanBusyRef.current) return
    setBusyFlag(true)
    onErrorRef.current?.(null)
    onInfoRef.current?.('Ищу продукт по штрихкоду…')
    setPending(null)
    try {
      const resolved = await resolveBarcodeForMeal(digits, foodsRef.current)
      if (resolved.kind === 'known') {
        finishAdd(resolved.food)
        return
      }
      if (resolved.kind === 'not_found') {
        onInfoRef.current?.(null)
        onErrorRef.current?.(resolved.message)
        return
      }
      if (resolved.kind === 'auto_link') {
        await linkBarcodeToFood(resolved.food, resolved.hit)
        return
      }
      if (resolved.kind === 'create') {
        await createFoodFromHit(resolved.hit)
        return
      }
      onInfoRef.current?.(null)
      setPending({ hit: resolved.hit, candidates: resolved.candidates })
    } catch (err) {
      onInfoRef.current?.(null)
      onErrorRef.current?.(err instanceof Error ? err.message : 'Ошибка поиска')
    } finally {
      setBusyFlag(false)
    }
  }

  const scan = async () => {
    if (busyRef.current || listeningRef.current || scanBusyRef.current) return
    onErrorRef.current?.(null)
    onInfoRef.current?.(null)
    try {
      if (isBarcodeScanSupported()) {
        setBusyFlag(true)
        const found = await scanProductBarcode()
        setBusyFlag(false)
        if (!found) {
          onInfoRef.current?.('Сканирование отменено')
          return
        }
        await applyCode(found)
        return
      }
      setShowEntry(true)
      onInfoRef.current?.(
        'Введите штрихкод вручную (сканер есть в Android-приложении).',
      )
    } catch (err) {
      setBusyFlag(false)
      onInfoRef.current?.(null)
      onErrorRef.current?.(err instanceof Error ? err.message : 'Ошибка сканера')
    }
  }

  const fieldsBlocked = scanBusy || busy

  const panels = (
    <>
      {showEntry && (
        <div className="barcode-manual-row">
          <input
            type="text"
            inputMode="numeric"
            autoComplete="off"
            autoFocus
            placeholder="Штрихкод"
            value={code}
            disabled={fieldsBlocked}
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || fieldsBlocked || !code.trim()) return
              e.preventDefault()
              void applyCode(code)
            }}
            aria-label="Штрихкод вручную"
          />
          <button
            type="button"
            className="secondary-btn"
            disabled={fieldsBlocked || !code.trim()}
            onClick={() => void applyCode(code)}
          >
            {scanBusy ? 'Ищу…' : 'Найти'}
          </button>
          <button
            type="button"
            className="ghost-btn"
            disabled={fieldsBlocked}
            onClick={() => {
              setShowEntry(false)
              setCode('')
              onInfoRef.current?.(null)
            }}
            aria-label="Отмена"
          >
            Отмена
          </button>
        </div>
      )}
      {pending && (
        <div className="draft-pick-panel barcode-link-panel">
          <p className="draft-pick-title">Связать штрихкод с продуктом из каталога?</p>
          <p className="muted small barcode-link-hit">
            Найдено: <strong>{pending.hit.name}</strong>
            {pending.hit.brand ? ` · ${pending.hit.brand}` : ''}
            {' · '}
            {Math.round(pending.hit.per100g.kcal)} ккал / 100 г
          </p>
          <ul className="draft-food-list">
            {pending.candidates.map(({ food, score }) => (
              <li key={food.id}>
                <button
                  type="button"
                  className="draft-food-option"
                  disabled={fieldsBlocked}
                  onClick={() => void runAction(() => linkBarcodeToFood(food, pending.hit))}
                >
                  <strong>{food.name}</strong>
                  <span className="muted small">
                    {food.brand ? `${food.brand} · ` : ''}
                    {Math.round(food.per100g.kcal)} ккал / 100 г
                    {food.portionGrams != null && food.portionGrams > 0
                      ? ` · порция ${food.portionGrams} г`
                      : ''}
                    {` · ≈${Math.round(score)}%`}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <div className="btn-row barcode-link-actions">
            <button
              type="button"
              className="secondary-btn"
              disabled={fieldsBlocked}
              onClick={() => void runAction(() => createFoodFromHit(pending.hit))}
            >
              Создать новый: {pending.hit.name}
            </button>
            <button
              type="button"
              className="ghost-btn"
              disabled={fieldsBlocked}
              onClick={() => setPending(null)}
            >
              Отмена
            </button>
          </div>
        </div>
      )}
    </>
  )

  return { scanBusy, scan, dismiss, panels }
}
