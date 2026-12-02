import { useMemo, useRef, useState } from 'react'
import { CatalogSections } from '../components/CatalogSections'
import { CategorySelect } from '../components/CategorySelect'
import { PlusIcon } from '../components/PlusIcon'
import { TrashIcon } from '../components/TrashIcon'
import {
  isBarcodeLookupConfigured,
  lookupBarcodeProduct,
  type BarcodeProductHit,
} from '../lib/barcodeLookup'
import { isBarcodeScanSupported, scanProductBarcode } from '../lib/barcodeScan'
import { generateAliases } from '../lib/foodAliases'
import {
  groupByFoodCategory,
  inferFoodCategory,
  resolveFoodCategory,
  type FoodCategoryId,
} from '../lib/foodCategory'
import {
  parsePortionGrams,
  per100FromPortionMacros,
  portionMacrosFromPer100,
} from '../lib/foodPortion'
import {
  isFoodPhotoParseConfigured,
  parseFoodsFromPhoto,
  parseFoodsFromText,
  type FoodLabelCandidate,
} from '../lib/parseFoodLabel'
import { scalePer100g } from '../lib/nutrition'
import type { AppData, FoodItem, MacroSet } from '../types'

function parsePackageGrams(pkg: string | undefined): number | undefined {
  if (!pkg) return undefined
  const m = pkg.replace(',', '.').match(/(\d+(?:\.\d+)?)\s*(г|g|гр)\b/i)
  if (!m) return undefined
  const n = Number(m[1])
  return Number.isFinite(n) && n > 0 && n <= 5000 ? Math.round(n * 10) / 10 : undefined
}

function sourceLabel(source: BarcodeProductHit['source']): string {
  if (source === 'lenta') return 'Лента'
  if (source === 'samokat') return 'Самокат'
  return 'Open Food Facts'
}

type KbjuBasis = 'per100' | 'portion'

function formatKbjuLine(m: MacroSet): string {
  return `${m.kcal} ${m.protein} ${m.fat} ${m.carbs}`
}

function foldBrand(value: string): string {
  return value.trim().toLowerCase().replace(/ё/g, 'е')
}

/** Unique brands, newest product first. */
function knownBrands(foods: FoodItem[]): string[] {
  const byKey = new Map<string, { label: string; at: number }>()
  for (const food of foods) {
    const label = food.brand?.trim()
    if (!label) continue
    const key = foldBrand(label)
    const at = food.updatedAt || 0
    const current = byKey.get(key)
    if (!current || at >= current.at) byKey.set(key, { label, at })
  }
  return [...byKey.values()]
    .sort((a, b) => b.at - a.at || a.label.localeCompare(b.label, 'ru'))
    .map((row) => row.label)
}

function BrandField({
  value,
  brands,
  onChange,
  placeholder,
  disabled,
}: {
  value: string
  brands: string[]
  onChange: (value: string) => void
  placeholder: string
  disabled?: boolean
}) {
  const query = foldBrand(value)
  const matches = query
    ? brands.filter((brand) => foldBrand(brand).includes(query))
    : brands.slice(0, 3)
  const exact = brands.find((brand) => foldBrand(brand) === query)
  const draft = value.trim()
  const showNew = Boolean(draft) && !exact

  return (
    <div className="brand-field">
      <label className="field">
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          aria-label="Марка"
          autoComplete="off"
          disabled={disabled}
        />
      </label>
      {(matches.length > 0 || showNew) && (
        <div className="brand-pick-row" role="listbox" aria-label="Марки, кафе и магазины">
          {matches.map((brand) => (
            <button
              key={foldBrand(brand)}
              type="button"
              className={`place-chip sm${exact && foldBrand(exact) === foldBrand(brand) ? ' active' : ''}`}
              disabled={disabled}
              onClick={() => onChange(brand)}
            >
              {brand}
            </button>
          ))}
          {showNew && (
            <button
              type="button"
              className="place-chip sm active"
              disabled={disabled}
              onClick={() => onChange(draft)}
            >
              + {draft}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function parseKbjuLine(line: string): MacroSet | null {
  const parts = line
    .trim()
    .split(/[\s;|/]+/)
    .map((p) => p.replace(',', '.'))
    .filter(Boolean)
  if (parts.length !== 4) return null
  const nums = parts.map(Number)
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null
  return { kcal: nums[0], protein: nums[1], fat: nums[2], carbs: nums[3] }
}

type ReviewRow = FoodLabelCandidate & {
  key: string
  selected: boolean
  kbju: string
  /** Editable portion grams as text */
  portion: string
  brand: string
  category: FoodCategoryId
}

type Props = {
  data: AppData
  onSave: (input: Omit<FoodItem, 'id' | 'updatedAt'> & { id?: string }) => Promise<FoodItem>
  onDelete: (id: string) => Promise<void>
}

type FormFieldsProps = {
  title: string
  name: string
  kbju: string
  brand: string
  category: FoodCategoryId
  portion: string
  kbjuBasis: KbjuBasis
  busy: boolean
  photoBusy: boolean
  showPhoto: boolean
  submitLabel: string
  error: string | null
  info: string | null
  photoStage: string | null
  onName: (v: string) => void
  onKbju: (v: string) => void
  onBrand: (v: string) => void
  onCategory: (v: FoodCategoryId) => void
  onPortion: (v: string) => void
  onKbjuBasis: (v: KbjuBasis) => void
  onSubmit: () => void
  onCancel: () => void
  onGallery?: () => void
  onCamera?: () => void
  onText?: () => void
  brands: string[]
}

function formatPreview(m: MacroSet): string {
  return `${m.kcal} ккал · Б ${m.protein} · Ж ${m.fat} · У ${m.carbs}`
}

function ProductFormCard({
  title,
  name,
  kbju,
  brand,
  category,
  portion,
  kbjuBasis,
  busy,
  photoBusy,
  showPhoto,
  submitLabel,
  error,
  info,
  photoStage,
  onName,
  onKbju,
  onBrand,
  onCategory,
  onPortion,
  onKbjuBasis,
  onSubmit,
  onCancel,
  onGallery,
  onCamera,
  onText,
  brands,
}: FormFieldsProps) {
  const portionGrams = parsePortionGrams(portion)
  const entered = parseKbjuLine(kbju)
  const preview =
    portionGrams != null && entered
      ? kbjuBasis === 'per100'
        ? {
            label: `Порция ${portionGrams} г`,
            macros: portionMacrosFromPer100(entered, portionGrams),
          }
        : {
            label: 'На 100 г',
            macros: per100FromPortionMacros(entered, portionGrams),
          }
      : null

  return (
    <div className="panel product-form-card">
      <h2 className="subhead" style={{ marginTop: 0 }}>
        {title}
      </h2>
      {showPhoto && (onGallery || onCamera || onText) && (
        <div className="product-import-row">
          {onGallery && (
            <button
              type="button"
              className="ghost-btn product-import-btn"
              disabled={busy || photoBusy}
              onClick={onGallery}
            >
              {photoBusy ? 'Читаю…' : 'Галерея'}
            </button>
          )}
          {onCamera && (
            <button
              type="button"
              className="ghost-btn product-import-btn"
              disabled={busy || photoBusy}
              onClick={onCamera}
            >
              Камера
            </button>
          )}
          {onText && (
            <button
              type="button"
              className="ghost-btn product-import-btn"
              disabled={busy || photoBusy}
              onClick={onText}
            >
              Текст
            </button>
          )}
        </div>
      )}
      <label className="field">
        <input
          value={name}
          onChange={(e) => onName(e.target.value)}
          placeholder="Название"
          aria-label="Название"
        />
      </label>
      <CategorySelect
        kind="food"
        value={category}
        onChange={(id) => onCategory(id as FoodCategoryId)}
        disabled={busy || photoBusy}
      />
      <BrandField
        value={brand}
        brands={brands}
        onChange={onBrand}
        placeholder="Марка / кафе / магазин (необязательно)"
        disabled={busy || photoBusy}
      />
      <div className="meal-type-chips-inline" role="group" aria-label="КБЖУ относительно">
        <button
          type="button"
          className={`meal-type-chip${kbjuBasis === 'per100' ? ' active' : ''}`}
          onClick={() => onKbjuBasis('per100')}
        >
          на 100 г
        </button>
        <button
          type="button"
          className={`meal-type-chip${kbjuBasis === 'portion' ? ' active' : ''}`}
          onClick={() => onKbjuBasis('portion')}
        >
          на порцию
        </button>
      </div>
      {kbjuBasis === 'portion' && (
        <label className="field">
          <input
            inputMode="decimal"
            enterKeyHint="next"
            value={portion}
            onChange={(e) => onPortion(e.target.value)}
            placeholder="Порция, г"
            aria-label="Порция в граммах"
            autoComplete="off"
          />
        </label>
      )}
      <label className="field">
        <input
          inputMode="text"
          enterKeyHint="next"
          value={kbju}
          onChange={(e) => onKbju(e.target.value)}
          placeholder={kbjuBasis === 'portion' ? 'Ккал Б Ж У на порцию' : 'Ккал Б Ж У на 100 г'}
          aria-label={kbjuBasis === 'portion' ? 'Ккал Б Ж У на порцию' : 'Ккал Б Ж У на 100 г'}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
        />
      </label>
      {kbjuBasis === 'per100' && (
        <label className="field">
          <input
            inputMode="decimal"
            enterKeyHint="next"
            value={portion}
            onChange={(e) => onPortion(e.target.value)}
            placeholder="Порция, г (необязательно)"
            aria-label="Порция в граммах"
            autoComplete="off"
          />
        </label>
      )}
      {preview && (
        <p className="muted small" style={{ margin: '0 0 8px' }}>
          {preview.label} → {formatPreview(preview.macros)}
          {portionGrams != null && (
            <>
              <br />В приёме пищи подставится порция {portionGrams} г.
            </>
          )}
        </p>
      )}
      <div className="btn-row">
        <button
          type="button"
          className="primary-btn"
          disabled={busy || photoBusy}
          onClick={onSubmit}
        >
          {busy ? 'Сохраняю…' : submitLabel}
        </button>
        <button type="button" className="ghost-btn" disabled={busy || photoBusy} onClick={onCancel}>
          Отмена
        </button>
      </div>
      {photoStage && <p className="form-msg muted">{photoStage}</p>}
      {error && <p className="form-msg error">{error}</p>}
      {info && <p className="form-msg">{info}</p>}
    </div>
  )
}

export function ProductsPanel({ data, onSave, onDelete }: Props) {
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  const [kbju, setKbju] = useState('')
  const [brand, setBrand] = useState('')
  const [category, setCategory] = useState<FoodCategoryId>('other')
  const [categoryTouched, setCategoryTouched] = useState(false)
  const [portion, setPortion] = useState('')
  const [kbjuBasis, setKbjuBasis] = useState<KbjuBasis>('per100')
  const [editId, setEditId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [info, setInfo] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  /** Tap brand chip → show only that brand / cafe (no top chip strip). */
  const [brandFilter, setBrandFilter] = useState<string | null>(null)

  const [photoBusy, setPhotoBusy] = useState(false)
  const [photoStage, setPhotoStage] = useState<string | null>(null)
  const [textImport, setTextImport] = useState(false)
  const [importText, setImportText] = useState('')
  const [reviewRows, setReviewRows] = useState<ReviewRow[] | null>(null)
  const [barcode, setBarcode] = useState('')
  const [barcodeDraft, setBarcodeDraft] = useState('')
  const [showBarcodeEntry, setShowBarcodeEntry] = useState(false)
  const [scanBusy, setScanBusy] = useState(false)
  const galleryRef = useRef<HTMLInputElement>(null)
  const cameraRef = useRef<HTMLInputElement>(null)
  const scanSupported = isBarcodeScanSupported()
  const lookupReady = isBarcodeLookupConfigured()

  const brands = useMemo(() => knownBrands(data.foods), [data.foods])

  const products = useMemo(
    () =>
      data.foods
        .filter((f) => f.kind !== 'dish')
        .sort((a, b) => a.name.localeCompare(b.name, 'ru')),
    [data.foods],
  )

  const toggleBrandFilter = (brandName: string) => {
    const next = brandName.trim()
    if (!next) return
    setBrandFilter((prev) => (prev?.toLowerCase() === next.toLowerCase() ? null : next))
  }

  const visibleProducts = useMemo(() => {
    let list = products
    if (brandFilter) {
      const b = brandFilter.toLowerCase()
      list = list.filter((f) => (f.brand?.trim().toLowerCase() ?? '') === b)
    }
    const q = query.trim().toLowerCase()
    if (!q) return list
    return list.filter(
      (f) =>
        f.name.toLowerCase().includes(q) ||
        f.aliases.some((a) => a.toLowerCase().includes(q)) ||
        (f.brand?.toLowerCase().includes(q) ?? false),
    )
  }, [products, query, brandFilter])

  const productGroups = useMemo(
    () => groupByFoodCategory(visibleProducts),
    [visibleProducts],
  )

  const catalogExpandAll = Boolean(query.trim() || brandFilter)

  const setNameAndMaybeCategory = (next: string) => {
    setName(next)
    if (!categoryTouched) setCategory(inferFoodCategory(next))
  }

  const setCategoryManual = (id: FoodCategoryId) => {
    setCategoryTouched(true)
    setCategory(id)
  }

  const clearForm = () => {
    setName('')
    setKbju('')
    setBrand('')
    setCategory('other')
    setCategoryTouched(false)
    setPortion('')
    setKbjuBasis('per100')
    setBarcode('')
    setBarcodeDraft('')
    setShowBarcodeEntry(false)
    setError(null)
    setInfo(null)
  }

  const applyBarcodeHit = (hit: BarcodeProductHit, note?: string) => {
    setAdding(true)
    setEditId(null)
    setReviewRows(null)
    setTextImport(false)
    setShowBarcodeEntry(false)
    setNameAndMaybeCategory(hit.name)
    setBrand(hit.brand ?? '')
    setKbjuBasis('per100')
    setKbju(formatKbjuLine(hit.per100g))
    const pkgGrams = parsePackageGrams(hit.package)
    setPortion(pkgGrams != null ? String(pkgGrams) : '')
    setBarcode(hit.barcode)
    setBarcodeDraft(hit.barcode)
    setInfo(
      note ??
        `${sourceLabel(hit.source)}: ${hit.per100g.kcal} ккал / 100 г. Проверьте и сохраните.`,
    )
  }

  const lookupAndFill = async (code: string) => {
    const digits = code.replace(/\D/g, '')
    if (digits.length < 8) throw new Error('Штрихкод слишком короткий')
    if (!lookupReady) throw new Error('Поиск по штрихкоду недоступен (нет Firebase)')
    setScanBusy(true)
    setError(null)
    setInfo(null)
    setPhotoStage('Ищу КБЖУ в Ленте…')
    try {
      const result = await lookupBarcodeProduct(digits)
      if (!result.found || !result.product) {
        setAdding(true)
        setBarcode(digits)
        setBarcodeDraft(digits)
        setShowBarcodeEntry(true)
        throw new Error(result.message ?? 'Продукт не найден')
      }
      applyBarcodeHit(result.product, result.message)
    } finally {
      setScanBusy(false)
      setPhotoStage(null)
    }
  }

  const onScanBarcode = async () => {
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
        await lookupAndFill(code)
        return
      }
      setAdding(true)
      setShowBarcodeEntry(true)
      setInfo('Введите штрихкод вручную (сканер есть в Android-приложении).')
    } catch (err) {
      setScanBusy(false)
      setError(err instanceof Error ? err.message : 'Ошибка сканера')
    }
  }

  const switchKbjuBasis = (next: KbjuBasis) => {
    if (next === kbjuBasis) return
    const grams = parsePortionGrams(portion)
    const macros = parseKbjuLine(kbju)
    if (grams != null && macros) {
      const converted =
        next === 'portion'
          ? portionMacrosFromPer100(macros, grams)
          : per100FromPortionMacros(macros, grams)
      setKbju(formatKbjuLine(converted))
    }
    setKbjuBasis(next)
  }

  const closeAdd = () => {
    setAdding(false)
    setReviewRows(null)
    setPhotoStage(null)
    setTextImport(false)
    setImportText('')
    clearForm()
  }

  const closeEdit = () => {
    setEditId(null)
    clearForm()
  }

  const openAdd = () => {
    setEditId(null)
    clearForm()
    setReviewRows(null)
    setTextImport(false)
    setImportText('')
    setAdding(true)
  }

  const candidatesToReview = (items: FoodLabelCandidate[]): ReviewRow[] =>
    items.map((item, i) => ({
      ...item,
      key: `${i}-${item.name}`,
      selected: true,
      kbju: formatKbjuLine(item.per100g),
      portion:
        item.portionGrams != null && item.portionGrams > 0 ? String(item.portionGrams) : '',
      brand: item.brand ?? brand.trim(),
      category: inferFoodCategory(item.name),
    }))

  const startEdit = (food: FoodItem) => {
    if (editId === food.id) {
      closeEdit()
      return
    }
    setAdding(false)
    setReviewRows(null)
    setEditId(food.id)
    setName(food.name)
    setKbjuBasis('per100')
    setKbju(formatKbjuLine(food.per100g))
    setPortion(food.portionGrams != null && food.portionGrams > 0 ? String(food.portionGrams) : '')
    setBrand(food.brand ?? '')
    setCategory(resolveFoodCategory(food))
    setCategoryTouched(Boolean(food.category))
    setBarcode(food.barcode ?? '')
    setBarcodeDraft(food.barcode ?? '')
    setError(null)
    setInfo(null)
  }

  const submit = async () => {
    setBusy(true)
    setError(null)
    setInfo(null)
    try {
      if (!name.trim()) throw new Error('Укажите название')
      const entered = parseKbjuLine(kbju)
      if (!entered) {
        throw new Error('КБЖУ: четыре числа через пробел, например 140 20 6 0')
      }
      const portionGrams = parsePortionGrams(portion)
      if (kbjuBasis === 'portion') {
        if (portionGrams == null) throw new Error('Укажите вес порции в граммах')
      } else if (portion.trim() && portionGrams == null) {
        throw new Error('Порция: число граммов, например 280')
      }
      const per100g =
        kbjuBasis === 'portion' && portionGrams != null
          ? per100FromPortionMacros(entered, portionGrams)
          : entered
      const wasEdit = Boolean(editId)
      const barcodeDigits = (barcode || barcodeDraft).replace(/\D/g, '')
      await onSave({
        id: editId ?? undefined,
        name,
        aliases: generateAliases(name),
        per100g,
        kind: 'ingredient',
        brand: brand.trim() || undefined,
        category,
        portionGrams: portionGrams ?? undefined,
        barcode: barcodeDigits.length >= 8 ? barcodeDigits : undefined,
      })
      if (wasEdit) {
        closeEdit()
        setInfo('Продукт обновлён')
      } else {
        closeAdd()
        setInfo('Продукт добавлен')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка')
    } finally {
      setBusy(false)
    }
  }

  const stageLabel = (stage: 'compress' | 'ocr' | 'parse') => {
    if (stage === 'compress') return 'Сжимаю фото…'
    if (stage === 'ocr') return 'Читаю текст с фото…'
    return 'Разбираю продукты…'
  }

  const onPickPhoto = async (file: File | null) => {
    if (!file) return
    if (!isFoodPhotoParseConfigured()) {
      setError('DeepSeek не настроен — добавьте VITE_DEEPSEEK_API_KEY')
      return
    }
    setPhotoBusy(true)
    setError(null)
    setInfo(null)
    setReviewRows(null)
    setTextImport(false)
    setPhotoStage('Сжимаю фото…')
    try {
      const result = await parseFoodsFromPhoto(file, {
        brandHint: brand.trim() || undefined,
        onProgress: (stage) => setPhotoStage(stageLabel(stage)),
      })
      setReviewRows(candidatesToReview(result.items))
      setPhotoStage(null)
      setInfo(`Найдено: ${result.items.length}. Проверьте и добавьте.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось разобрать фото')
      setPhotoStage(null)
    } finally {
      setPhotoBusy(false)
      if (galleryRef.current) galleryRef.current.value = ''
      if (cameraRef.current) cameraRef.current.value = ''
    }
  }

  const onParseImportText = async () => {
    if (!isFoodPhotoParseConfigured()) {
      setError('DeepSeek не настроен — добавьте VITE_DEEPSEEK_API_KEY')
      return
    }
    if (!importText.trim()) {
      setError('Вставьте текст с продуктами')
      return
    }
    setPhotoBusy(true)
    setError(null)
    setInfo(null)
    setReviewRows(null)
    setPhotoStage('Разбираю продукты…')
    try {
      const result = await parseFoodsFromText(importText, {
        brandHint: brand.trim() || undefined,
        onProgress: () => setPhotoStage('Разбираю продукты…'),
      })
      setReviewRows(candidatesToReview(result.items))
      setTextImport(false)
      setPhotoStage(null)
      setInfo(`Найдено: ${result.items.length}. Проверьте и добавьте.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось разобрать текст')
      setPhotoStage(null)
    } finally {
      setPhotoBusy(false)
    }
  }

  const saveReview = async () => {
    if (!reviewRows) return
    const selected = reviewRows.filter((r) => r.selected)
    if (selected.length === 0) {
      setError('Выберите хотя бы один продукт')
      return
    }
    setBusy(true)
    setError(null)
    setInfo(null)
    try {
      let saved = 0
      for (const row of selected) {
        const per100g = parseKbjuLine(row.kbju)
        if (!per100g || !row.name.trim()) continue
        const portionGrams = parsePortionGrams(row.portion)
        if (row.portion.trim() && portionGrams == null) {
          throw new Error(`«${row.name}»: порция — число граммов`)
        }
        await onSave({
          name: row.name,
          aliases: generateAliases(row.name),
          per100g,
          kind: 'ingredient',
          brand: row.brand.trim() || undefined,
          category: row.category,
          portionGrams: portionGrams ?? undefined,
        })
        saved += 1
      }
      if (saved === 0) throw new Error('Нет корректных строк для сохранения')
      const brands = [
        ...new Set(
          selected
            .map((r) => r.brand.trim())
            .filter(Boolean),
        ),
      ]
      closeAdd()
      setInfo(`Добавлено продуктов: ${saved}`)
      if (brands.length === 1) setBrandFilter(brands[0]!)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Ошибка сохранения')
    } finally {
      setBusy(false)
    }
  }

  const formProps = {
    name,
    kbju,
    brand,
    category,
    portion,
    kbjuBasis,
    busy,
    photoBusy,
    error,
    info: adding || editId ? info : null,
    photoStage: adding ? photoStage : null,
    onName: setNameAndMaybeCategory,
    onKbju: setKbju,
    onBrand: setBrand,
    onCategory: setCategoryManual,
    onPortion: setPortion,
    onKbjuBasis: switchKbjuBasis,
    onSubmit: () => void submit(),
    brands,
  }

  return (
    <div className="panel-stack">
      <div className="catalog-toolbar">
        <label className="field catalog-search">
          <span className="visually-hidden">Поиск продукта</span>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Найти продукт…"
            autoComplete="off"
          />
        </label>
        <button
          type="button"
          className="ghost-btn"
          onClick={() => void onScanBarcode()}
          aria-label="Сканер штрихкода"
          title="Сканер штрихкода"
          disabled={photoBusy || scanBusy || busy}
        >
          {scanBusy ? '…' : 'Штрихкод'}
        </button>
        <button
          type="button"
          className="primary-btn icon-cta"
          onClick={openAdd}
          aria-label="Новый продукт"
          title="Новый продукт"
          disabled={photoBusy || scanBusy}
        >
          <PlusIcon size={20} />
        </button>
      </div>

      {showBarcodeEntry && adding && !reviewRows && !textImport && (
        <div className="panel product-form-card">
          <h2 className="subhead" style={{ marginTop: 0 }}>
            Штрихкод
          </h2>
          <p className="muted small" style={{ margin: '0 0 8px' }}>
            Ищем КБЖУ на 100 г в Ленте (Новосибирск). Самокат позже — нужен
            личный вход.
          </p>
          <label className="field">
            <span className="visually-hidden">Штрихкод</span>
            <input
              inputMode="numeric"
              value={barcodeDraft}
              onChange={(e) => setBarcodeDraft(e.target.value)}
              placeholder="4600…"
              disabled={scanBusy || busy}
              autoComplete="off"
            />
          </label>
          <div className="btn-row">
            <button
              type="button"
              className="primary-btn"
              disabled={scanBusy || busy || !barcodeDraft.trim()}
              onClick={() => void lookupAndFill(barcodeDraft).catch((err) => {
                setError(err instanceof Error ? err.message : 'Ошибка поиска')
              })}
            >
              {scanBusy ? 'Ищу…' : 'Найти КБЖУ'}
            </button>
            {scanSupported && (
              <button
                type="button"
                className="ghost-btn"
                disabled={scanBusy || busy}
                onClick={() => void onScanBarcode()}
              >
                Камера
              </button>
            )}
            <button
              type="button"
              className="ghost-btn"
              disabled={scanBusy || busy}
              onClick={() => {
                setShowBarcodeEntry(false)
                if (!name.trim() && !kbju.trim()) closeAdd()
              }}
            >
              Закрыть
            </button>
          </div>
        </div>
      )}

      {/* No capture → gallery / system picker; capture → camera */}
      <input
        ref={galleryRef}
        type="file"
        accept="image/*"
        className="visually-hidden"
        aria-hidden
        tabIndex={-1}
        onChange={(e) => void onPickPhoto(e.target.files?.[0] ?? null)}
      />
      <input
        ref={cameraRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="visually-hidden"
        aria-hidden
        tabIndex={-1}
        onChange={(e) => void onPickPhoto(e.target.files?.[0] ?? null)}
      />

      {adding && !reviewRows && !textImport && (
        <ProductFormCard
          {...formProps}
          title="Новый продукт"
          showPhoto
          submitLabel="Добавить"
          onCancel={closeAdd}
          onGallery={() => galleryRef.current?.click()}
          onCamera={() => cameraRef.current?.click()}
          onText={() => {
            setError(null)
            setInfo(null)
            setPhotoStage(null)
            setTextImport(true)
          }}
        />
      )}

      {adding && !reviewRows && textImport && (
        <div className="panel product-form-card">
          <h2 className="subhead" style={{ marginTop: 0 }}>
            Продукты текстом
          </h2>
          <p className="muted small" style={{ margin: '0 0 8px' }}>
            Вставьте список: название, КБЖУ, при желании марка и порция.
          </p>
          <BrandField
            value={brand}
            brands={brands}
            onChange={setBrand}
            placeholder="Марка / кафе / магазин (для всех, необязательно)"
            disabled={photoBusy}
          />
          <label className="field">
            <span className="visually-hidden">Текст продуктов</span>
            <textarea
              rows={10}
              value={importText}
              onChange={(e) => setImportText(e.target.value)}
              placeholder={
                'Творог 5% Простоквашино\n70 16 0.5 1.5 на 100 г\n\nКуриная грудка\n110 23 1.5 0\nпорция 150 г'
              }
              disabled={photoBusy}
            />
          </label>
          <div className="btn-row">
            <button
              type="button"
              className="primary-btn"
              disabled={photoBusy || !importText.trim()}
              onClick={() => void onParseImportText()}
            >
              {photoBusy ? 'Читаю…' : 'Разобрать'}
            </button>
            <button
              type="button"
              className="ghost-btn"
              disabled={photoBusy}
              onClick={() => {
                setTextImport(false)
                setError(null)
                setInfo(null)
                setPhotoStage(null)
              }}
            >
              Назад
            </button>
            <button type="button" className="ghost-btn" disabled={photoBusy} onClick={closeAdd}>
              Отмена
            </button>
          </div>
          {photoStage && <p className="form-msg muted">{photoStage}</p>}
          {error && <p className="form-msg error">{error}</p>}
          {info && <p className="form-msg">{info}</p>}
        </div>
      )}

      {adding && reviewRows && (
        <div className="panel product-form-card">
          <h2 className="subhead" style={{ marginTop: 0 }}>
            Проверка
          </h2>
          <ul className="photo-import-list">
            {reviewRows.map((row) => (
              <li key={row.key} className="photo-import-row">
                <label className="photo-import-check">
                  <input
                    type="checkbox"
                    checked={row.selected}
                    onChange={(e) => {
                      const selected = e.target.checked
                      setReviewRows(
                        (prev) =>
                          prev?.map((r) => (r.key === row.key ? { ...r, selected } : r)) ?? null,
                      )
                    }}
                  />
                </label>
                <div className="photo-import-fields">
                  <input
                    value={row.name}
                    onChange={(e) => {
                      const next = e.target.value
                      setReviewRows(
                        (prev) =>
                          prev?.map((r) =>
                            r.key === row.key
                              ? { ...r, name: next, category: inferFoodCategory(next) }
                              : r,
                          ) ?? null,
                      )
                    }}
                    aria-label="Название"
                    placeholder="Название"
                  />
                  <CategorySelect
                    kind="food"
                    value={row.category}
                    onChange={(id) => {
                      setReviewRows(
                        (prev) =>
                          prev?.map((r) =>
                            r.key === row.key ? { ...r, category: id as FoodCategoryId } : r,
                          ) ?? null,
                      )
                    }}
                    disabled={busy || photoBusy}
                  />
                  <BrandField
                    value={row.brand}
                    brands={brands}
                    onChange={(next) => {
                      setReviewRows(
                        (prev) =>
                          prev?.map((r) => (r.key === row.key ? { ...r, brand: next } : r)) ?? null,
                      )
                    }}
                    placeholder="Марка / кафе / магазин"
                    disabled={busy || photoBusy}
                  />
                  <input
                    value={row.kbju}
                    onChange={(e) => {
                      const next = e.target.value
                      setReviewRows(
                        (prev) =>
                          prev?.map((r) => (r.key === row.key ? { ...r, kbju: next } : r)) ?? null,
                      )
                    }}
                    aria-label="КБЖУ на 100 г"
                    placeholder="Ккал Б Ж У на 100 г"
                    autoComplete="off"
                  />
                  <input
                    inputMode="decimal"
                    value={row.portion}
                    onChange={(e) => {
                      const next = e.target.value
                      setReviewRows(
                        (prev) =>
                          prev?.map((r) =>
                            r.key === row.key ? { ...r, portion: next } : r,
                          ) ?? null,
                      )
                    }}
                    aria-label="Порция в граммах"
                    placeholder="Порция, г"
                    autoComplete="off"
                  />
                  {(() => {
                    const pg = parsePortionGrams(row.portion)
                    const per100 = parseKbjuLine(row.kbju)
                    if (pg == null || !per100) return null
                    const p = portionMacrosFromPer100(per100, pg)
                    return (
                      <p className="muted small">
                        порция {pg} г → {p.kcal} ккал · Б {p.protein} · Ж {p.fat} · У {p.carbs}
                      </p>
                    )
                  })()}
                  {row.note && <p className="muted small">{row.note}</p>}
                </div>
              </li>
            ))}
          </ul>
          <div className="btn-row">
            <button
              type="button"
              className="primary-btn"
              disabled={busy || photoBusy}
              onClick={() => void saveReview()}
            >
              {busy ? 'Сохраняю…' : 'Добавить выбранные'}
            </button>
            <button
              type="button"
              className="ghost-btn"
              disabled={busy}
              onClick={() => {
                setReviewRows(null)
                setInfo(null)
                setError(null)
                // Keep pasted text so user can tweak and re-parse
                if (importText.trim()) setTextImport(true)
              }}
            >
              Назад
            </button>
            <button type="button" className="ghost-btn" disabled={busy} onClick={closeAdd}>
              Отмена
            </button>
          </div>
          {error && <p className="form-msg error">{error}</p>}
          {info && <p className="form-msg">{info}</p>}
        </div>
      )}

      {!adding && !editId && info && <p className="form-msg">{info}</p>}

      {brandFilter && (
        <div className="place-chip-row" role="status">
          <button
            type="button"
            className="place-chip active"
            onClick={() => setBrandFilter(null)}
            title="Сбросить фильтр по марке"
          >
            {brandFilter} ×
          </button>
        </div>
      )}

      <CatalogSections
        groups={productGroups}
        expandAll={catalogExpandAll}
        getKey={(food) => food.id}
        empty={
          <li className="muted">
            {products.length === 0
              ? 'Пока пусто — нажмите +.'
              : brandFilter
                ? `Нет продуктов марки «${brandFilter}».`
                : query.trim()
                  ? `Ничего не найдено по «${query.trim()}».`
                  : 'Пока пусто — нажмите +.'}
          </li>
        }
        renderItem={(food) => (
          <>
            <div className={`food-row food-row-icons${editId === food.id ? ' is-editing' : ''}`}>
              <div className="food-row-body">
                <div className="food-row-title">
                  <button
                    type="button"
                    className="food-row-open food-row-name-open"
                    onClick={() => startEdit(food)}
                    aria-expanded={editId === food.id}
                    aria-label={`Изменить ${food.name}`}
                  >
                    <strong>{food.name}</strong>
                  </button>
                  {food.brand && (
                    <button
                      type="button"
                      className={`brand-chip${
                        brandFilter?.toLowerCase() === food.brand.trim().toLowerCase()
                          ? ' active'
                          : ''
                      }`}
                      onClick={() => toggleBrandFilter(food.brand!)}
                      title={`Показать все от «${food.brand}»`}
                    >
                      {food.brand}
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  className="food-row-open food-row-meta-open"
                  onClick={() => startEdit(food)}
                  tabIndex={-1}
                  aria-hidden
                >
                  <p className="muted small">
                    {food.per100g.kcal} ккал · Б {food.per100g.protein} · Ж {food.per100g.fat} · У{' '}
                    {food.per100g.carbs} / 100 г
                    {food.portionGrams != null && food.portionGrams > 0 && (
                      <>
                        <br />
                        {(() => {
                          const p = scalePer100g(food.per100g, food.portionGrams)
                          return `порция ${food.portionGrams} г → ${p.kcal} ккал · Б ${p.protein} · Ж ${p.fat} · У ${p.carbs}`
                        })()}
                      </>
                    )}
                  </p>
                </button>
              </div>
              <div className="btn-row tight nowrap food-row-actions">
                <button
                  type="button"
                  className="icon-btn sm danger"
                  onClick={() => {
                    if (editId === food.id) closeEdit()
                    void onDelete(food.id)
                  }}
                  aria-label={`Удалить ${food.name}`}
                  title="Удалить"
                >
                  <TrashIcon size={18} />
                </button>
              </div>
            </div>
            {editId === food.id && (
              <ProductFormCard
                {...formProps}
                title="Изменить продукт"
                showPhoto={false}
                submitLabel="Сохранить"
                onCancel={closeEdit}
              />
            )}
          </>
        )}
      />
    </div>
  )
}
