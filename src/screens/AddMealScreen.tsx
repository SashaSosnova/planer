import { useEffect, useMemo, useRef, useState } from 'react'
import { MacroBar } from '../components/MacroBar'
import {
  MealDraftEditor,
  catalogPickGroups,
  emptyMealItem,
  foodMatchesCatalogQuery,
  mealItemFromFood,
  normalizeCatalogQuery,
  patchDraft,
  removeDraftItem,
} from '../components/MealDraftEditor'
import { todayIso } from '../lib/date'
import { isDeepseekConfigured } from '../lib/deepseek'
import {
  MEAL_TYPE_LABELS,
  MEAL_TYPE_ORDER,
  extractMealTypeFromText,
  mealInputTextFromItems,
  mealPreviewText,
  mealRawTextFromItems,
  nextMealType,
} from '../lib/labels'
import {
  applyDraftResolutionMeta,
  inferSavedFoodKind,
  mealItemsAreApproximate,
  mealItemsHaveUnresolved,
  resolveDraftMealType,
} from '../lib/mealDraft'
import { parseMeal } from '../lib/parseMeal'
import { estimateMealItemMacros } from '../lib/parseMealCatalogFirst'
import { cloneMealAsDraft, listRecentMeals } from '../lib/recentMeals'
import { scalePer100g, sumMacros } from '../lib/nutrition'
import type {
  AppData,
  FoodItem,
  Meal,
  MealItem,
  MealParseSource,
  MealType,
  ParsedMealDraft,
} from '../types'
import { BarcodeIcon } from '../components/BarcodeIcon'
import { CloseIcon } from '../components/CloseIcon'
import { DateField } from '../components/DateField'
import { MicIcon } from '../components/MicIcon'
import { LibraryMenuIcon } from '../components/MoreMenuIcons'
import {
  parsePackageGrams,
  resolveBarcodeForMeal,
  type BarcodeLinkCandidate,
} from '../lib/barcodeMeal'
import type { BarcodeProductHit } from '../lib/barcodeLookup'
import { isBarcodeScanSupported, scanProductBarcode } from '../lib/barcodeScan'
import { generateAliases } from '../lib/foodAliases'
import { inferFoodCategory } from '../lib/foodCategory'
import { MealSpeechCancelled, recognizeMealSpeech } from '../lib/mealDictation'
import { barcodesMatch } from '../lib/parseNutritionText'
import { resolveSpokenMeal } from '../lib/spokenMeal'
import { LibraryScreen } from './LibraryScreen'

type PendingBarcodeLink = {
  hit: BarcodeProductHit
  candidates: BarcodeLinkCandidate[]
}

const PARSE_SOURCE_LABEL: Record<MealParseSource, string> = {
  library: 'каталог',
  deepseek: 'AI',
  local: 'локально',
  cloud: 'AI',
}

/** Hide routine LLM chatter; DeepSeek only sets notes on rare fallbacks. */
function shouldShowParseNotes(source: MealParseSource): boolean {
  return source === 'library' || source === 'local' || source === 'deepseek'
}

type View = 'meal' | 'library'

type Props = {
  data: AppData
  /** Prefill parse field (e.g. from meal advice composition). */
  prefillText?: string
  initialMealType?: MealType
  /** Prefill meal date (e.g. when adding from a past day). */
  initialDate?: string
  /** Clone this meal into the draft (skip parse). */
  seedMealId?: string
  onBack: () => void
  onSaveMeal: (input: {
    date: string
    mealType: MealType
    rawText: string
    items: MealItem[]
    isApproximate: boolean
    eatingOut: boolean
  }) => Promise<unknown>
  onSaveFood: (input: Omit<FoodItem, 'id' | 'updatedAt'> & { id?: string }) => Promise<FoodItem>
  onDeleteFood: (id: string) => Promise<void>
  registerBackHandler?: (fn: () => boolean) => () => void
}

export function AddMealScreen({
  data,
  prefillText,
  initialMealType,
  initialDate,
  seedMealId,
  onBack,
  onSaveMeal,
  onSaveFood,
  onDeleteFood,
  registerBackHandler,
}: Props) {
  const [view, setView] = useState<View>('meal')
  const [date, setDate] = useState(() => {
    const today = todayIso()
    if (!initialDate) return today
    return initialDate > today ? today : initialDate
  })
  const [eatingOut, setEatingOut] = useState(false)
  const [mealType, setMealType] = useState<MealType>(initialMealType ?? 'breakfast')
  const [mealTypeTouched, setMealTypeTouched] = useState(Boolean(initialMealType))
  const [text, setText] = useState(prefillText?.trim() ?? '')
  const [draft, setDraft] = useState<ParsedMealDraft | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  const [savingFoodIndex, setSavingFoodIndex] = useState<number | null>(null)
  const [estimatingProduct, setEstimatingProduct] = useState(false)
  const [estimatingItemIndex, setEstimatingItemIndex] = useState<number | null>(null)
  const [listening, setListening] = useState(false)
  const [scanBusy, setScanBusy] = useState(false)
  const [showBarcodeEntry, setShowBarcodeEntry] = useState(false)
  const [barcodeDraft, setBarcodeDraft] = useState('')
  const [showCatalogPicker, setShowCatalogPicker] = useState(false)
  const [catalogQuery, setCatalogQuery] = useState('')
  const [pendingBarcodeLink, setPendingBarcodeLink] = useState<PendingBarcodeLink | null>(
    null,
  )
  const scanSupported = isBarcodeScanSupported()
  const viewRef = useRef(view)
  viewRef.current = view
  const seedAppliedRef = useRef(false)
  const textAreaRef = useRef<HTMLTextAreaElement>(null)
  const applyRepeatMeal = (meal: Meal) => {
    const next = cloneMealAsDraft(meal)
    setDraft(next)
    setEatingOut(next.eatingOut)
    setMealType(next.mealType)
    setMealTypeTouched(true)
    // List is already filled — keep the field free for additions.
    setText('')
    setInfo(next.notes ?? null)
    setError(null)
  }

  useEffect(() => {
    if (!seedMealId || seedAppliedRef.current) return
    const meal = data.meals.find((m) => m.id === seedMealId)
    if (!meal) return
    seedAppliedRef.current = true
    applyRepeatMeal(meal)
  }, [seedMealId, data.meals])

  const draftRef = useRef(draft)
  draftRef.current = draft

  useEffect(() => {
    if (!registerBackHandler) return
    return registerBackHandler(() => {
      if (viewRef.current === 'library') {
        setView('meal')
        return true
      }
      if (draftRef.current && draftRef.current.items.some((i) => i.name.trim())) {
        if (!confirm('Закрыть без сохранения черновика?')) return true
      }
      onBack()
      return true
    })
  }, [registerBackHandler, onBack])

  const requestLeave = () => {
    if (draft && draft.items.some((i) => i.name.trim())) {
      if (!confirm('Закрыть без сохранения черновика?')) return
    }
    onBack()
  }

  const clearDraftForDateChange = (next: string) => {
    if (draft && draft.items.some((i) => i.name.trim())) {
      if (!confirm('Сменить дату и сбросить черновик?')) return false
    }
    setDate(next > todayIso() ? todayIso() : next)
    setMealTypeTouched(false)
    setDraft(null)
    setInfo(null)
    return true
  }

  const foodsRef = useMemo(
    () =>
      data.foods.map((f) => ({
        id: f.id,
        name: f.name,
        aliases: f.aliases,
        per100g: f.per100g,
        kind: f.kind,
        ...(f.portionGrams != null && f.portionGrams > 0
          ? { portionGrams: f.portionGrams }
          : {}),
      })),
    [data.foods],
  )

  const recentMeals = useMemo(
    () => listRecentMeals(data.meals, Number.POSITIVE_INFINITY, mealType),
    [data.meals, mealType],
  )
  const [recentShown, setRecentShown] = useState(10)
  useEffect(() => {
    setRecentShown(10)
  }, [mealType])
  const visibleRecent = recentMeals.slice(0, recentShown)

  const dayMeals = data.meals
    .filter((m) => m.date === date)
    .sort((a, b) => a.createdAt - b.createdAt)
  const dayMealTypesKey = dayMeals.map((m) => m.mealType).join('|')
  const isToday = date === todayIso()

  useEffect(() => {
    if (mealTypeTouched) return
    const fromText = extractMealTypeFromText(text).mealType
    const next =
      fromText ?? nextMealType(dayMealTypesKey.split('|').filter(Boolean) as MealType[])
    setMealType((prev) => (prev === next ? prev : next))
  }, [date, dayMealTypesKey, text, mealTypeTouched])

  const dictate = async () => {
    if (busy || listening) return
    setListening(true)
    setError(null)
    setInfo(null)
    const base = text.trim()
    const hasDraft = Boolean(draftRef.current?.items.some((i) => i.name.trim()))
    let heard = ''
    try {
      heard = await recognizeMealSpeech()
    } catch (err) {
      setListening(false)
      if (err instanceof MealSpeechCancelled) return
      setError(err instanceof Error ? err.message : 'Не удалось распознать речь')
      return
    }
    setListening(false)
    const trimmed = heard.trim()
    if (!trimmed) {
      setError('Ничего не распознано. Скажите продукты и граммы в окне распознавания.')
      return
    }
    const resolved = resolveSpokenMeal(trimmed)
    if (!resolved.text.trim()) {
      setText(hasDraft ? trimmed : [base, trimmed].filter(Boolean).join('\n'))
      setError('Не получилось разобрать продукты. Например: молоко 100 грамм, хлеб 20 грамм.')
      return
    }
    // With an open draft, parse only the new phrase so the list is appended, not replaced.
    const next = hasDraft
      ? resolved.text
      : [base, resolved.text].filter(Boolean).join('\n')
    const typeOverride = resolved.mealType && !mealTypeTouched ? resolved.mealType : undefined
    await runParse(next, typeOverride)
  }

  const runParse = async (sourceText?: string, mealTypeOverride?: MealType) => {
    const raw = (sourceText ?? text).trim()
    if (!raw) {
      setError('Введите, что вы съели')
      return
    }
    setBusy(true)
    setError(null)
    setInfo(null)
    const selectedType = mealTypeOverride ?? mealType
    const typeTouched = mealTypeOverride ? true : mealTypeTouched
    if (mealTypeOverride) {
      setMealType(mealTypeOverride)
      setMealTypeTouched(true)
    }
    const appending = Boolean(draftRef.current?.items.some((i) => i.name.trim()))
    try {
      const result = await parseMeal(raw, foodsRef, selectedType, eatingOut)
      const nextType = resolveDraftMealType({
        text: raw,
        userMealType: selectedType,
        mealTypeTouched: typeTouched,
        parsedMealType: result.mealType,
        extractFromText: extractMealTypeFromText,
      })
      if (appending) {
        setDraft((prev) => {
          if (!prev) return { ...result, mealType: nextType }
          const items = [...prev.items, ...result.items]
          return {
            ...prev,
            items,
            totals: sumMacros(items.filter((row) => row.name.trim())),
            isApproximate: mealItemsAreApproximate(
              prev.eatingOut || result.eatingOut,
              items,
            ),
            eatingOut: prev.eatingOut || result.eatingOut,
            notes: result.notes ?? prev.notes,
            ...(mealTypeOverride ? { mealType: nextType } : {}),
          }
        })
        if (mealTypeOverride) setMealType(nextType)
        setEatingOut((prev) => prev || result.eatingOut)
      } else {
        setDraft({ ...result, mealType: nextType })
        setEatingOut(result.eatingOut)
        setMealType(nextType)
        setMealTypeTouched(true)
      }
      // Draft list is the source of truth after parse — clear the field so the next
      // "Добавить к списку" / dictation only brings new products (no wipe / no dupes).
      setText('')
      if (result.notes && shouldShowParseNotes(result.parseSource)) setInfo(result.notes)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось разобрать')
    } finally {
      setBusy(false)
    }
  }

  const confirmMeal = async () => {
    if (!draft) return
    const kept = draft.items.filter((i) => i.name.trim())
    if (kept.length === 0) {
      setError('Добавьте хотя бы один продукт')
      return
    }
    if (mealItemsHaveUnresolved(kept, data.foods)) {
      setError('Уточните продукты в каталоге или оцените КБЖУ перед сохранением')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const body =
        mealRawTextFromItems(kept) ||
        extractMealTypeFromText(text).cleaned.trim() ||
        text.trim()
      await onSaveMeal({
        date,
        mealType,
        rawText: body,
        items: kept,
        isApproximate: mealItemsAreApproximate(draft.eatingOut, kept),
        eatingOut: draft.eatingOut,
      })
      onBack()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить')
    } finally {
      setBusy(false)
    }
  }

  const saveToLibrary = async (index: number) => {
    if (!draft || savingFoodIndex != null) return
    const item = draft.items[index]
    if (!item || item.source === 'library') return
    if (!(item.grams > 0)) {
      setError('Укажите граммы, чтобы сохранить продукт на 100 г')
      return
    }
    setSavingFoodIndex(index)
    setError(null)
    try {
      const k = 100 / item.grams
      const saved = await onSaveFood({
        name: item.name.trim(),
        aliases: [],
        kind: inferSavedFoodKind(item.name),
        portionGrams: item.grams > 0 ? item.grams : undefined,
        per100g: {
          kcal: Math.round(item.kcal * k * 10) / 10,
          protein: Math.round(item.protein * k * 10) / 10,
          fat: Math.round(item.fat * k * 10) / 10,
          carbs: Math.round(item.carbs * k * 10) / 10,
        },
      })
      const macros = scalePer100g(saved.per100g, item.grams)
      setDraft((prev) =>
        prev
          ? patchDraft(
              prev,
              index,
              { foodId: saved.id, name: saved.name, source: 'library', ...macros },
              [...data.foods.filter((f) => f.id !== saved.id), saved],
            )
          : prev,
      )
      setInfo(`«${saved.name}» добавлен в каталог`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить продукт')
    } finally {
      setSavingFoodIndex(null)
    }
  }

  const estimateItemAt = async (index: number) => {
    if (!draft || estimatingItemIndex != null) return
    const item = draft.items[index]
    if (!item?.name.trim()) return
    setEstimatingItemIndex(index)
    setError(null)
    try {
      const grams = item.grams > 0 ? item.grams : 100
      const nextItem = await estimateMealItemMacros(item.name.trim(), grams)
      setDraft((prev) => {
        if (!prev) return prev
        const items = prev.items.map((it, i) => (i === index ? nextItem : it))
        const stillNeedsClarify = items.some((i) => {
          if (!i.name.trim() || i.source !== 'unknown') return false
          if (i.foodId && data.foods.some((f) => f.id === i.foodId)) return false
          return catalogPickGroups(i.name, data.foods).primary.length >= 1
        })
        return applyDraftResolutionMeta(
          {
            ...prev,
            items,
            totals: sumMacros(items.filter((row) => row.name.trim())),
            isApproximate: true,
          },
          stillNeedsClarify,
        )
      })
      setInfo(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось оценить')
    } finally {
      setEstimatingItemIndex(null)
    }
  }

  const selectMealType = (next: MealType) => {
    setMealTypeTouched(true)
    setMealType(next)
    setDraft((prev) => (prev ? { ...prev, mealType: next } : prev))
  }

  const appendFoodToDraft = (food: FoodItem, note?: string) => {
    const item = mealItemFromFood(food)
    setDraft((prev) => {
      if (!prev) {
        return {
          mealType,
          items: [item],
          totals: sumMacros([item]),
          isApproximate: false,
          eatingOut,
          parseSource: 'library',
        }
      }
      const items = [...prev.items, item]
      return {
        ...prev,
        items,
        totals: sumMacros(items.filter((row) => row.name.trim())),
        isApproximate: mealItemsAreApproximate(prev.eatingOut, items),
      }
    })
    setMealTypeTouched(true)
    setPendingBarcodeLink(null)
    setShowBarcodeEntry(false)
    setBarcodeDraft('')
    setShowCatalogPicker(false)
    setCatalogQuery('')
    setInfo(note ?? `«${food.name}» добавлен`)
    setError(null)
  }

  const catalogPickFoods = useMemo(() => {
    const q = normalizeCatalogQuery(catalogQuery)
    const list = [...data.foods]
    const filtered = q ? list.filter((f) => foodMatchesCatalogQuery(f, q)) : list
    return filtered.sort((a, b) => a.name.localeCompare(b.name, 'ru')).slice(0, 48)
  }, [data.foods, catalogQuery])

  const foodInputFromExisting = (
    food: FoodItem,
    barcode: string,
  ): Omit<FoodItem, 'id' | 'updatedAt'> & { id: string } => ({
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
  })

  const linkBarcodeToFood = async (food: FoodItem, hit: BarcodeProductHit) => {
    const code = hit.barcode.replace(/\D/g, '')
    const saved =
      food.barcode && barcodesMatch(food.barcode, code)
        ? food
        : await onSaveFood(foodInputFromExisting(food, code))
    appendFoodToDraft(saved, `Штрихкод привязан к «${saved.name}»`)
  }

  const createFoodFromHit = async (hit: BarcodeProductHit) => {
    const portionGrams = parsePackageGrams(hit.package)
    const saved = await onSaveFood({
      name: hit.name,
      aliases: generateAliases(hit.name),
      per100g: hit.per100g,
      kind: 'ingredient',
      ...(hit.brand ? { brand: hit.brand } : {}),
      category: inferFoodCategory(hit.name),
      ...(portionGrams != null ? { portionGrams } : {}),
      barcode: hit.barcode.replace(/\D/g, ''),
    })
    appendFoodToDraft(saved, `«${saved.name}» добавлен в каталог и в приём`)
  }

  const runBarcodeAction = async (action: () => Promise<void>) => {
    setScanBusy(true)
    setError(null)
    try {
      await action()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка штрихкода')
      setInfo(null)
    } finally {
      setScanBusy(false)
    }
  }

  const applyBarcodeCode = async (rawCode: string) => {
    const digits = rawCode.replace(/\D/g, '')
    if (digits.length < 8) throw new Error('Штрихкод слишком короткий')
    setScanBusy(true)
    setError(null)
    setInfo('Ищу продукт по штрихкоду…')
    setPendingBarcodeLink(null)
    try {
      const resolved = await resolveBarcodeForMeal(digits, data.foods)
      if (resolved.kind === 'known') {
        appendFoodToDraft(resolved.food)
        return
      }
      if (resolved.kind === 'not_found') {
        setInfo(null)
        throw new Error(resolved.message)
      }
      if (resolved.kind === 'auto_link') {
        await linkBarcodeToFood(resolved.food, resolved.hit)
        return
      }
      if (resolved.kind === 'create') {
        await createFoodFromHit(resolved.hit)
        return
      }
      setInfo(null)
      setPendingBarcodeLink({
        hit: resolved.hit,
        candidates: resolved.candidates,
      })
    } finally {
      setScanBusy(false)
    }
  }

  const onScanBarcode = async () => {
    if (busy || listening || scanBusy) return
    setError(null)
    setInfo(null)
    try {
      if (scanSupported) {
        setScanBusy(true)
        const code = await scanProductBarcode()
        setScanBusy(false)
        if (!code) {
          setInfo('Сканирование отменено')
          return
        }
        await applyBarcodeCode(code)
        return
      }
      setShowBarcodeEntry(true)
      setInfo('Введите штрихкод вручную (сканер есть в Android-приложении).')
    } catch (err) {
      setScanBusy(false)
      setError(err instanceof Error ? err.message : 'Ошибка сканера')
      setInfo(null)
    }
  }

  if (view === 'library') {
    return (
      <LibraryScreen
        data={data}
        onBack={() => setView('meal')}
        onSaveFood={onSaveFood}
        onDeleteFood={onDeleteFood}
        backLabel="← К добавлению"
      />
    )
  }

  return (
    <section className="screen">
      <header className="screen-header add-header">
        <div className="add-header-main">
          <button type="button" className="link-btn" onClick={requestLeave}>
            ← Назад
          </button>
          <h1>Добавить приём</h1>
        </div>
        <button type="button" className="link-btn add-library-link" onClick={() => setView('library')}>
          Каталог
        </button>
      </header>

      <div className="add-date-row">
        <DateField
          className="add-date-field"
          value={date}
          max={todayIso()}
          onChange={(next) => {
            clearDraftForDateChange(next)
          }}
        />
        <div className="meal-type-chips add-meal-type-chips" role="group" aria-label="Тип приёма">
          {MEAL_TYPE_ORDER.map((key) => (
            <button
              key={key}
              type="button"
              className={`meal-type-chip${mealType === key ? ' active' : ''}`}
              onClick={() => selectMealType(key)}
            >
              {MEAL_TYPE_LABELS[key]}
            </button>
          ))}
        </div>
        {!isToday && (
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              clearDraftForDateChange(todayIso())
            }}
          >
            Сегодня
          </button>
        )}
      </div>

      <label className="field">
        <textarea
          ref={textAreaRef}
          rows={4}
          value={text}
          onChange={(e) => {
            const el = e.target
            const value = el.value
            const selStart = el.selectionStart
            const selEnd = el.selectionEnd
            setText(value)
            // Keep the calculated list when typing more — "Добавить к списку" appends.
            const hinted = extractMealTypeFromText(value).mealType
            if (hinted && !draft) {
              setMealType(hinted)
              setMealTypeTouched(false)
            }
            // Restore caret after React commits the controlled value.
            queueMicrotask(() => {
              const node = textAreaRef.current
              if (!node || document.activeElement !== node) return
              if (node.value !== value) return
              try {
                node.setSelectionRange(selStart, selEnd)
              } catch {
                /* ignore */
              }
            })
          }}
          placeholder={draft ? 'Ещё продукты' : 'Творог 200 г\nЯблоко 100 г\n...'}
          aria-label="Что было съедено и сколько граммов"
          readOnly={listening}
        />
      </label>

      <div className="btn-row add-parse-actions">
        <button
          type="button"
          className="primary-btn"
          disabled={busy || listening || scanBusy || !text.trim()}
          onClick={() => void runParse()}
        >
          {busy ? 'Считаю…' : draft ? 'Добавить к списку' : 'Рассчитать'}
        </button>
        <button
          type="button"
          className={`dictation-btn${listening ? ' listening' : ''}`}
          disabled={busy || listening || scanBusy}
          aria-pressed={listening}
          aria-label="Надиктовать продукты"
          title="Скажите продукты и граммы"
          onClick={() => void dictate()}
        >
          <MicIcon size={22} />
        </button>
        <button
          type="button"
          className="dictation-btn barcode-scan-btn"
          disabled={busy || listening || scanBusy}
          aria-label="Сканер штрихкода"
          title="Добавить продукт по штрихкоду"
          onClick={() => {
            setShowCatalogPicker(false)
            void onScanBarcode()
          }}
        >
          <BarcodeIcon size={22} />
        </button>
        <button
          type="button"
          className={`dictation-btn${showCatalogPicker ? ' listening' : ''}`}
          disabled={busy || listening || scanBusy}
          aria-pressed={showCatalogPicker}
          aria-label="Из справочника"
          title="Добавить продукт из справочника"
          onClick={() => {
            setShowBarcodeEntry(false)
            setPendingBarcodeLink(null)
            setShowCatalogPicker((open) => !open)
            if (showCatalogPicker) setCatalogQuery('')
          }}
        >
          <LibraryMenuIcon size={22} />
        </button>
      </div>
      {listening && <p className="muted small dictation-hint">Говорите в открывшемся окне</p>}
      {showCatalogPicker && (
        <div className="draft-add-panel catalog-meal-picker">
          <label className="field">
            <span>Справочник</span>
            <input
              value={catalogQuery}
              onChange={(e) => setCatalogQuery(e.target.value)}
              placeholder="Найти продукт"
              autoFocus
              disabled={busy || listening || scanBusy}
            />
          </label>
          <div className="draft-food-picker">
            {data.foods.length === 0 ? (
              <p className="muted small">Справочник пуст — добавьте продукты в каталоге.</p>
            ) : catalogPickFoods.length === 0 ? (
              <p className="muted small">Ничего не найдено.</p>
            ) : (
              <ul className="draft-food-list">
                {catalogPickFoods.map((food) => (
                  <li key={food.id}>
                    <button
                      type="button"
                      className="draft-food-option"
                      disabled={busy || listening || scanBusy}
                      onClick={() =>
                        appendFoodToDraft(food, `«${food.name}» добавлен из справочника`)
                      }
                    >
                      <span className="food-row-title">
                        <strong>{food.name}</strong>
                        {food.brand && <span className="brand-chip">{food.brand}</span>}
                      </span>
                      <span className="muted small">
                        {Math.round(food.per100g.kcal)} ккал / 100 г
                        {food.portionGrams != null && food.portionGrams > 0
                          ? ` · порция ${food.portionGrams} г → ${Math.round(scalePer100g(food.per100g, food.portionGrams).kcal)} ккал`
                          : ''}
                        {food.kind === 'dish' ? ' · блюдо' : ''}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="btn-row draft-add-actions">
            <button
              type="button"
              className="icon-btn sm"
              disabled={busy || listening || scanBusy}
              onClick={() => {
                setShowCatalogPicker(false)
                setCatalogQuery('')
              }}
              aria-label="Закрыть"
              title="Закрыть"
            >
              <CloseIcon size={18} />
            </button>
          </div>
        </div>
      )}
      {showBarcodeEntry && (
        <div className="barcode-manual-row">
          <input
            type="text"
            inputMode="numeric"
            autoComplete="off"
            placeholder="Штрихкод"
            value={barcodeDraft}
            disabled={scanBusy || busy}
            onChange={(e) => setBarcodeDraft(e.target.value)}
            aria-label="Штрихкод вручную"
          />
          <button
            type="button"
            className="secondary-btn"
            disabled={scanBusy || busy || !barcodeDraft.trim()}
            onClick={() =>
              void applyBarcodeCode(barcodeDraft).catch((err) => {
                setError(err instanceof Error ? err.message : 'Ошибка поиска')
                setInfo(null)
              })
            }
          >
            {scanBusy ? 'Ищу…' : 'Найти'}
          </button>
          <button
            type="button"
            className="ghost-btn"
            disabled={scanBusy || busy}
            onClick={() => {
              setShowBarcodeEntry(false)
              setBarcodeDraft('')
            }}
          >
            Отмена
          </button>
        </div>
      )}
      {pendingBarcodeLink && (
        <div className="draft-pick-panel barcode-link-panel">
          <p className="draft-pick-title">Связать штрихкод с продуктом из каталога?</p>
          <p className="muted small barcode-link-hit">
            Найдено: <strong>{pendingBarcodeLink.hit.name}</strong>
            {pendingBarcodeLink.hit.brand ? ` · ${pendingBarcodeLink.hit.brand}` : ''}
            {' · '}
            {Math.round(pendingBarcodeLink.hit.per100g.kcal)} ккал / 100 г
          </p>
          <ul className="draft-food-list">
            {pendingBarcodeLink.candidates.map(({ food, score }) => (
              <li key={food.id}>
                <button
                  type="button"
                  className="draft-food-option"
                  disabled={scanBusy || busy}
                  onClick={() =>
                    void runBarcodeAction(() =>
                      linkBarcodeToFood(food, pendingBarcodeLink.hit),
                    )
                  }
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
              disabled={scanBusy || busy}
              onClick={() =>
                void runBarcodeAction(() => createFoodFromHit(pendingBarcodeLink.hit))
              }
            >
              Создать новый: {pendingBarcodeLink.hit.name}
            </button>
            <button
              type="button"
              className="ghost-btn"
              disabled={scanBusy || busy}
              onClick={() => setPendingBarcodeLink(null)}
            >
              Отмена
            </button>
          </div>
        </div>
      )}
      {error && (
        <div className="form-msg-block">
          <p className="form-msg error">{error}</p>
          {!isDeepseekConfigured() && (
            <p className="muted small">Умный разбор выключен — используется локальный парсер.</p>
          )}
        </div>
      )}
      {info && <p className="form-msg">{info}</p>}

      {!draft && recentMeals.length > 0 && (
        <div className="recent-meals">
          <h2 className="recent-meals-title">Недавние</h2>
          <ul className="recent-meals-list">
            {visibleRecent.map((meal) => (
              <li key={meal.id}>
                <button
                  type="button"
                  className="recent-meal-btn"
                  onClick={() => applyRepeatMeal(meal)}
                >
                  <span className="recent-meal-type">{MEAL_TYPE_LABELS[meal.mealType]}</span>
                  <span className="recent-meal-preview">{mealPreviewText(meal)}</span>
                  <span className="muted small">
                    {Math.round(meal.totals.kcal)} ккал
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {recentMeals.length > visibleRecent.length && (
            <button
              type="button"
              className="recent-meals-more"
              onClick={() => setRecentShown((n) => n + 10)}
            >
              Ещё
            </button>
          )}
        </div>
      )}

      {draft && (
        <div className="panel confirm-panel">
          <div className="section-head">
            <h2>{MEAL_TYPE_LABELS[draft.mealType]}</h2>
            <div className="badge-row">
              <span
                className={
                  draft.parseSource === 'deepseek' || draft.parseSource === 'library'
                    ? 'badge ok'
                    : 'badge'
                }
              >
                {PARSE_SOURCE_LABEL[draft.parseSource]}
              </span>
            </div>
          </div>
          <MacroBar
            totals={draft.totals}
            incomplete={mealItemsHaveUnresolved(draft.items, data.foods)}
          />

          <MealDraftEditor
            data={data}
            items={draft.items}
            collapsible
            onChangeItem={(index, patch) =>
              setDraft((prev) => {
                if (!prev) return prev
                const next = patchDraft(prev, index, patch, data.foods)
                if (next.notes !== prev.notes) {
                  setInfo(next.notes ?? null)
                }
                return next
              })
            }
            onRemoveItem={(index) =>
              setDraft((prev) => {
                if (!prev) return prev
                const next = removeDraftItem(prev, index, data.foods)
                if (next.notes !== prev.notes) {
                  setInfo(next.notes ?? null)
                }
                return next
              })
            }
            onAddItem={(seed) =>
              setDraft((prev) => {
                if (!prev) return prev
                const items = [...prev.items, { ...emptyMealItem(), ...seed }]
                return {
                  ...prev,
                  items,
                  totals: sumMacros(items),
                  isApproximate: mealItemsAreApproximate(prev.eatingOut, items),
                }
              })
            }
            onAddFromFood={(food) =>
              setDraft((prev) => {
                if (!prev) return prev
                const items = [...prev.items, mealItemFromFood(food)]
                return {
                  ...prev,
                  items,
                  totals: sumMacros(items),
                  isApproximate: mealItemsAreApproximate(prev.eatingOut, items),
                }
              })
            }
            estimatingProduct={estimatingProduct}
            estimatingItemIndex={estimatingItemIndex}
            onEstimateItem={(index) => estimateItemAt(index)}
            onEstimateProduct={async (line) => {
              setEstimatingProduct(true)
              setError(null)
              try {
                const result = await parseMeal(line, foodsRef, mealType)
                setDraft((prev) => {
                  if (!prev) return prev
                  const items = [...prev.items, ...result.items]
                  return {
                    ...prev,
                    items,
                    totals: sumMacros(items),
                    isApproximate: mealItemsAreApproximate(prev.eatingOut, items),
                    notes: result.notes ?? prev.notes,
                  }
                })
                if (result.notes && shouldShowParseNotes(result.parseSource)) {
                  setInfo(result.notes)
                }
              } finally {
                setEstimatingProduct(false)
              }
            }}
            onScanBarcode={() => void onScanBarcode()}
            scanBusy={scanBusy}
            onSaveToLibrary={(index) => void saveToLibrary(index)}
            savingFoodIndex={savingFoodIndex}
          />

          <div className="btn-row">
            <button
              type="button"
              className="primary-btn"
              disabled={busy || mealItemsHaveUnresolved(draft.items, data.foods)}
              title={
                mealItemsHaveUnresolved(draft.items, data.foods)
                  ? 'Сначала уточните продукты или оцените КБЖУ'
                  : undefined
              }
              onClick={() => void confirmMeal()}
            >
              Сохранить приём
            </button>
            <button
              type="button"
              className="icon-btn"
              onClick={() => {
                const kept = draft.items.filter((i) => i.name.trim())
                if (kept.length > 0) {
                  setText(mealInputTextFromItems(kept))
                }
                setDraft(null)
                setInfo(null)
              }}
              aria-label="Закрыть"
              title="Закрыть"
            >
              <CloseIcon size={20} />
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
