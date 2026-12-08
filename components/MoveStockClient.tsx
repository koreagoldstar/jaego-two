'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { prepareOutboundLotAction } from '@/app/(dashboard)/move/actions'
import {
  ALREADY_SHIPPED_MESSAGE,
  SHIPPED_BEFORE_CONFIRM,
  UNIT_NOT_IN_STOCK_MESSAGE,
  findItemByBarcode,
} from '@/lib/items/barcodeLookup'
import { parseUnitSuffixIndex } from '@/lib/items/lotCodes'
import {
  DUPLICATE_UNIT_SCAN_MESSAGE,
  markRecentlyOutboundScanned,
  wasRecentlyOutboundScanned,
} from '@/lib/items/recentUnitScan'
import { buildStockUnitOptions, formatStockUnitLabel, type StockUnitOption } from '@/lib/items/stockUnits'
import { formatMissingUnitScanMessage, resolveScanLotId } from '@/lib/items/resolveScanLot'
import type { Item, ItemStockLot } from '@/lib/supabase/types'
import { StockUnitPicker } from '@/components/stock/StockUnitPicker'
import { BarcodeCamera } from '@/components/BarcodeCamera'
import { ChevronDown, Loader2, X } from 'lucide-react'
import { getDataUser } from '@/lib/supabase/dataUser'

export function MoveStockClient() {
  const searchParams = useSearchParams()
  const preItem = searchParams.get('item')
  const preLot = searchParams.get('lot')

  const [items, setItems] = useState<Item[]>([])
  const [lotsByItem, setLotsByItem] = useState<Record<string, StockUnitOption[]>>({})
  const [loading, setLoading] = useState(true)
  const [selectedId, setSelectedId] = useState<string>('')
  const [selectedLotId, setSelectedLotId] = useState<string>('')
  const [project, setProject] = useState('')
  const [projectOptions, setProjectOptions] = useState<string[]>([])
  const [projectItemMap, setProjectItemMap] = useState<Record<string, string[]>>({})
  const [projectRemainingMap, setProjectRemainingMap] = useState<Record<string, number>>({})
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)
  const [scanLine, setScanLine] = useState<string | null>(null)
  const [lastScanAt, setLastScanAt] = useState<string | null>(null)
  const [scanCount, setScanCount] = useState(0)
  const [pendingScan, setPendingScan] = useState<{
    code: string
    itemId: string
    itemName: string
    lotId: string | null
  } | null>(null)
  const [outConfirmPending, setOutConfirmPending] = useState(false)
  const [forceUnplannedOutbound, setForceUnplannedOutbound] = useState(false)
  const [activeUnitScanCode, setActiveUnitScanCode] = useState<string | null>(null)
  const [showPicker, setShowPicker] = useState(false)

  const resolveRef = useRef<(code: string) => Promise<void>>(async () => {})
  const submittingRef = useRef(false)

  const load = useCallback(async () => {
    const supabase = createClient()
    const {
      data: { user },
    } = await getDataUser(supabase)
    if (!user) return
    // 조회 5개를 한 번에 — 단계별로 기다리면 DB 왕복 시간만큼 화면이 늦게 뜸
    const [{ data }, lotRes, projectRes, txRes, statusRes] = await Promise.all([
      supabase.from('items').select('*').eq('user_id', user.id).order('name'),
      supabase
        .from('item_stock_lots')
        .select('id, item_id, lot_code, quantity, created_at')
        .eq('user_id', user.id)
        .order('created_at', { ascending: true }),
      supabase.from('project_usage_plans').select('project_name, item_id, planned_qty').eq('user_id', user.id),
      supabase
        .from('stock_transactions')
        .select('project, item_id, direction, amount')
        .eq('user_id', user.id)
        .not('project', 'is', null)
        .neq('project', ''),
      supabase.from('project_status').select('project_name').eq('user_id', user.id),
    ])
    const lotRows = lotRes.error ? [] : (lotRes.data ?? [])
    setItems((data ?? []) as Item[])
    const lotsGrouped: Record<string, ItemStockLot[]> = {}
    for (const row of lotRows as ItemStockLot[]) {
      const itemId = String(row.item_id ?? '')
      if (!itemId) continue
      if (!lotsGrouped[itemId]) lotsGrouped[itemId] = []
      lotsGrouped[itemId].push({
        id: row.id,
        user_id: user.id,
        item_id: itemId,
        lot_code: row.lot_code,
        quantity: row.quantity,
        note: null,
        created_at: row.created_at,
      })
    }
    const unitOptions: Record<string, StockUnitOption[]> = {}
    for (const [itemId, lots] of Object.entries(lotsGrouped)) {
      unitOptions[itemId] = buildStockUnitOptions(lots)
    }
    setLotsByItem(unitOptions)
    const completedProjects = new Set(
      ((statusRes.data ?? []) as Array<{ project_name?: string }>)
        .map(r => (r.project_name ?? '').trim())
        .filter(Boolean),
    )
    const rows = ((projectRes.data ?? []) as Array<{ project_name?: string; item_id?: string; planned_qty?: number }>).filter(
      r => !completedProjects.has((r.project_name ?? '').trim()),
    )
    const txRows = (txRes.data ?? []) as Array<{
      project?: string | null
      item_id?: string
      direction?: 'in' | 'out'
      amount?: number
    }>
    const names = Array.from(new Set(rows.map(r => (r.project_name ?? '').trim()).filter(Boolean))).sort((a, b) =>
      a.localeCompare(b)
    )
    const byProject: Record<string, string[]> = {}
    const plannedMap = new Map<string, number>()
    for (const row of rows) {
      const name = (row.project_name ?? '').trim()
      const itemId = (row.item_id ?? '').trim()
      if (!name || !itemId) continue
      const planned = Math.max(0, Number(row.planned_qty) || 0)
      if (planned <= 0) continue
      byProject[name] = byProject[name] ? [...byProject[name], itemId] : [itemId]
      const key = `${name}::${itemId}`
      plannedMap.set(key, (plannedMap.get(key) ?? 0) + planned)
    }
    const shippedMap = new Map<string, number>()
    for (const tx of txRows) {
      const projectName = (tx.project ?? '').trim()
      const itemId = (tx.item_id ?? '').trim()
      if (!projectName || !itemId) continue
      const amount = Math.max(0, Number(tx.amount) || 0)
      const delta = tx.direction === 'out' ? amount : -amount
      const key = `${projectName}::${itemId}`
      shippedMap.set(key, (shippedMap.get(key) ?? 0) + delta)
    }
    const remainingEntries: Array<[string, number]> = []
    plannedMap.forEach((planned, key) => {
      const shipped = Math.max(0, shippedMap.get(key) ?? 0)
      remainingEntries.push([key, planned - shipped])
    })
    for (const key of Object.keys(byProject)) {
      byProject[key] = Array.from(new Set(byProject[key]))
    }
    setProjectOptions(names)
    setProjectItemMap(byProject)
    setProjectRemainingMap(Object.fromEntries(remainingEntries))
    setLoading(false)
  }, [])

  useEffect(() => {
    load()
  }, [load])

  useEffect(() => {
    if (preItem && items.some(i => i.id === preItem)) {
      setSelectedId(preItem)
      setScanLine('URL로 품목이 지정되었습니다.')
      const units = lotsByItem[preItem] ?? []
      if (preLot && units.some(u => u.lotId === preLot)) {
        setSelectedLotId(preLot)
      }
    }
  }, [preItem, preLot, items, lotsByItem])

  useEffect(() => {
    if (!selectedId) {
      setSelectedLotId('')
      return
    }
    const units = lotsByItem[selectedId] ?? []
    setSelectedLotId(prev => (prev && units.some(u => u.lotId === prev) ? prev : ''))
  }, [selectedId, lotsByItem])

  const resolveBarcode = useCallback(async (code: string) => {
    setMsg(null)
    if (pendingScan) {
      setMsg({ type: 'err', text: '이전 스캔을 먼저 확인/취소하세요.' })
      return
    }
      const trimmed = code.trim()
      if (!trimmed) return

      if (wasRecentlyOutboundScanned(trimmed)) {
        window.alert(DUPLICATE_UNIT_SCAN_MESSAGE)
        setMsg({ type: 'err', text: DUPLICATE_UNIT_SCAN_MESSAGE })
        return
      }

      const supabase = createClient()
    const {
      data: { user },
    } = await getDataUser(supabase)
    if (!user) return

    const hit = await findItemByBarcode(supabase, user.id, trimmed)
      if (hit?.alreadyShipped) {
        window.alert(ALREADY_SHIPPED_MESSAGE)
        setMsg({ type: 'err', text: ALREADY_SHIPPED_MESSAGE })
        return
      }
      if (hit?.shippedBefore && !window.confirm(SHIPPED_BEFORE_CONFIRM)) return
      if (hit?.unitNotInStock) {
        window.alert(UNIT_NOT_IN_STOCK_MESSAGE)
        setMsg({ type: 'err', text: UNIT_NOT_IN_STOCK_MESSAGE })
        return
      }

      let lotId = hit?.lotId ?? null
      let unitMismatch = hit?.unitMismatch ?? false
      if (hit?.itemId) {
        const units = lotsByItem[hit.itemId] ?? []
        if (!lotId) {
          lotId = resolveScanLotId(trimmed, units)
        }
        if (!lotId && parseUnitSuffixIndex(trimmed) !== null) {
          const prep = await prepareOutboundLotAction(hit.itemId, trimmed)
          if (prep.ok) {
            lotId = prep.lotId
            unitMismatch = false
            if (prep.adjusted) {
              setMsg({ type: 'ok', text: `라벨 QR 기준으로 재고 번호를 맞췄습니다: ${trimmed}` })
              await load()
            }
          } else {
            setMsg({
              type: 'err',
              text: formatMissingUnitScanMessage(trimmed, units) ?? prep.error,
            })
            return
          }
        } else if (unitMismatch) {
          setMsg({
            type: 'err',
            text: formatMissingUnitScanMessage(trimmed, units) ?? '라벨 QR과 재고 단위가 맞지 않습니다.',
          })
          return
        }
      }

      if (hit) {
      const { itemId: id } = hit
      const selectedProject = project.trim()
      if (selectedProject && !forceUnplannedOutbound) {
        const allowed = projectItemMap[selectedProject] ?? []
        if (allowed.length > 0 && !allowed.includes(id)) {
          setMsg({ type: 'err', text: `이 품목은 프로젝트 "${selectedProject}" 예정 품목이 아닙니다. 강제 출고를 켜면 진행할 수 있습니다.` })
          return
        }
        const remaining = projectRemainingMap[`${selectedProject}::${id}`]
        if (typeof remaining === 'number' && remaining <= 0) {
          setMsg({ type: 'err', text: `이 품목은 프로젝트 "${selectedProject}" 잔여가 없어 출고할 수 없습니다. 강제 출고를 켜면 진행할 수 있습니다.` })
          return
        }
      }
      const item = items.find(i => i.id === id)
      setActiveUnitScanCode(parseUnitSuffixIndex(trimmed) !== null ? trimmed : null)
      setPendingScan({ code: trimmed, itemId: id, itemName: item?.name ?? '품목', lotId })
      return
    }
    setMsg({ type: 'err', text: `등록되지 않은 코드: ${trimmed}` })
  }, [items, pendingScan, project, projectItemMap, projectRemainingMap, forceUnplannedOutbound, lotsByItem, load])

  resolveRef.current = resolveBarcode

  /** 무선 스캐너 입력(키보드처럼 들어옴) */
  useEffect(() => {
    let buffer = ''
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null
      if (el?.closest('input, textarea, select') || el?.isContentEditable) return

      if (e.key === 'Enter') {
        const code = buffer.trim()
        buffer = ''
        if (code.length >= 2) {
          e.preventDefault()
          void resolveRef.current(code)
        }
        return
      }
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        buffer += e.key
        if (buffer.length > 128) buffer = buffer.slice(-128)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const selected = useMemo(() => items.find(i => i.id === selectedId), [items, selectedId])
  const selectedProject = project.trim()
  const selectedRemaining = useMemo(() => {
    if (!selectedProject || !selectedId) return null
    return projectRemainingMap[`${selectedProject}::${selectedId}`] ?? null
  }, [selectedProject, selectedId, projectRemainingMap])
  const outBlockedByRemaining =
    !forceUnplannedOutbound && selectedProject && selectedRemaining !== null && selectedRemaining <= 0
  const projectItems = useMemo(() => {
    if (!selectedProject) return []
    const ids = new Set(projectItemMap[selectedProject] ?? [])
    return items.filter(i => {
      if (!ids.has(i.id)) return false
      if (forceUnplannedOutbound) return true
      const remaining = projectRemainingMap[`${selectedProject}::${i.id}`]
      return typeof remaining !== 'number' || remaining > 0
    })
  }, [selectedProject, projectItemMap, projectRemainingMap, items, forceUnplannedOutbound])
  const pickerItems = selectedProject && !forceUnplannedOutbound ? projectItems : items
  const availableUnits = useMemo(
    () => (selectedId ? lotsByItem[selectedId] ?? [] : []),
    [selectedId, lotsByItem]
  )
  const selectedUnit = useMemo(
    () => availableUnits.find(u => u.lotId === selectedLotId) ?? null,
    [availableUnits, selectedLotId]
  )
  const outRequiresUnitPick = availableUnits.length > 0

  async function confirmPendingScan() {
    if (!pendingScan) return
    setSelectedId(pendingScan.itemId)
    let lotId = pendingScan.lotId
    if (!lotId) {
      lotId = resolveScanLotId(pendingScan.code, lotsByItem[pendingScan.itemId] ?? [])
    }
    if (!lotId && parseUnitSuffixIndex(pendingScan.code) !== null) {
      const prep = await prepareOutboundLotAction(pendingScan.itemId, pendingScan.code)
      if (!prep.ok) {
        setMsg({ type: 'err', text: prep.error })
        return
      }
      lotId = prep.lotId
      if (prep.adjusted) await load()
    }
    if (lotId) setSelectedLotId(lotId)
    setActiveUnitScanCode(
      parseUnitSuffixIndex(pendingScan.code) !== null ? pendingScan.code : null,
    )
    setScanLine(`스캔 확인: ${pendingScan.code}`)
    setLastScanAt(new Date().toISOString())
    setScanCount(prev => prev + 1)
    setPendingScan(null)
    if (typeof navigator !== 'undefined' && navigator.vibrate) {
      navigator.vibrate(35)
    }
  }

  function requestOut() {
    setMsg(null)
    setOutConfirmPending(false)
    if (!selectedId) {
      setMsg({ type: 'err', text: '스캔으로 품목을 먼저 선택하세요.' })
      return
    }
    if (outBlockedByRemaining) {
      setMsg({ type: 'err', text: '프로젝트 예정 잔여가 0 이하라 출고할 수 없습니다.' })
      return
    }
    if (outRequiresUnitPick && !selectedLotId && !activeUnitScanCode) {
      setMsg({ type: 'err', text: '출고할 재고 단위를 선택하세요.' })
      return
    }
    setOutConfirmPending(true)
  }

  async function run(direction: 'in' | 'out') {
    if (submittingRef.current) return
    setMsg(null)
    if (!selectedId) {
      setMsg({ type: 'err', text: '스캔으로 품목을 먼저 선택하세요.' })
      return
    }
    if (direction === 'in' && activeUnitScanCode) {
      const ok = window.confirm(
        `단위 QR(${activeUnitScanCode})는 출고용입니다.\n\n` +
          '입고하면 이 품목 기준으로 새 단위 번호(예: -006)가 생성됩니다.\n' +
          '출고한 그 번호(-001) 그대로 되돌리려면 거래 이력에서 출고를 삭제하세요.\n\n' +
          '품목 기준 입고를 진행할까요?',
      )
      if (!ok) return
      setActiveUnitScanCode(null)
      setSelectedLotId('')
    }
    if (direction === 'out' && outBlockedByRemaining) {
      setMsg({ type: 'err', text: '프로젝트 예정 잔여가 0 이하라 출고할 수 없습니다.' })
      return
    }
    if (direction === 'out' && outRequiresUnitPick && !selectedLotId) {
      setMsg({ type: 'err', text: '출고할 재고 단위를 선택하세요.' })
      return
    }
    submittingRef.current = true
    setBusy(true)
    try {
      let lotIdForOut = selectedLotId
      if (direction === 'out' && !lotIdForOut && activeUnitScanCode) {
        const prep = await prepareOutboundLotAction(selectedId, activeUnitScanCode)
        if (!prep.ok) {
          setMsg({ type: 'err', text: prep.error })
          return
        }
        lotIdForOut = prep.lotId
      }
      if (direction === 'out' && outRequiresUnitPick && !lotIdForOut && !activeUnitScanCode) {
        setMsg({ type: 'err', text: '출고할 재고 단위를 선택하세요.' })
        return
      }

      const supabase = createClient()
      const { data, error } = await supabase.rpc('apply_stock_move', {
        p_item_id: selectedId,
        p_direction: direction,
        p_amount: 1,
        p_note: note.trim() || null,
        p_project: project.trim() || null,
        ...(direction === 'out' && lotIdForOut ? { p_lot_id: lotIdForOut } : {}),
      })
      if (error) {
        setMsg({ type: 'err', text: error.message })
        return
      }
      if (data) {
        setMsg({ type: 'ok', text: direction === 'in' ? '입고 1건 완료' : '출고 1건 완료' })
        setNote('')
        if (direction === 'out') {
          if (activeUnitScanCode?.trim()) markRecentlyOutboundScanned(activeUnitScanCode)
          setOutConfirmPending(false)
          setSelectedId('')
          setSelectedLotId('')
          setActiveUnitScanCode(null)
          setScanLine(null)
          setPendingScan(null)
        }
        await load()
      }
    } finally {
      submittingRef.current = false
      setBusy(false)
    }
  }

  if (loading) {
    return (
      <div className="flex justify-center py-12 text-slate-500">
        <Loader2 className="w-8 h-8 animate-spin" />
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <p className="text-center text-xs text-slate-500 leading-relaxed px-1">
        QR을 스캔하면 붙어 있는 라벨 번호 기준으로 출고합니다. DB 번호가 다르면 자동으로 맞춘 뒤 출고합니다.
      </p>

      <BarcodeCamera
        onDecode={resolveBarcode}
        videoClassName="w-full max-h-[min(38vh,280px)] min-h-[200px] flex flex-col items-center justify-center bg-slate-950 text-slate-300 py-4"
      />

      {scanLine && (
        <p className="text-center text-xs text-emerald-700 font-medium bg-emerald-50 border border-emerald-100 rounded-xl py-2 px-3">
          {scanLine}
        </p>
      )}
      {pendingScan && (
        <div className="rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 space-y-2">
          <p className="text-xs text-blue-800">
            스캔 확인 대기: <span className="font-semibold">{pendingScan.itemName}</span> · {pendingScan.code}
          </p>
          <div className="flex gap-2 justify-end">
            <button
              type="button"
              onClick={() => setPendingScan(null)}
              className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs"
            >
              취소
            </button>
            <button
              type="button"
              onClick={confirmPendingScan}
              className="rounded-lg bg-blue-600 text-white px-2.5 py-1 text-xs font-medium"
            >
              확인
            </button>
          </div>
        </div>
      )}
      {lastScanAt && (
        <p className="text-center text-[11px] text-emerald-700 bg-emerald-50/70 border border-emerald-100 rounded-xl py-1.5 px-3">
          스캔 확인 · 총 {scanCount}건 · {new Date(lastScanAt).toLocaleTimeString('ko-KR')}
        </p>
      )}

      {selected ? (
        <div className="rounded-2xl bg-slate-900 text-white p-4 shadow-md space-y-1">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="text-[11px] text-slate-400 uppercase tracking-wide">선택된 품목</p>
              <p className="text-lg font-bold leading-snug truncate">{selected.name}</p>
              <p className="text-sm text-slate-300 tabular-nums mt-1">현재 재고 {selected.quantity}</p>
              {selectedRemaining !== null && (
                <p className="text-xs text-amber-300 mt-1">프로젝트 예정 잔여 {selectedRemaining}</p>
              )}
              {selected.barcode_code && (
                <p className="text-xs text-slate-500 mt-1 truncate">
                  <span>QR 코드 {selected.barcode_code}</span>
                </p>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                setSelectedId('')
                setSelectedLotId('')
                setActiveUnitScanCode(null)
                setScanLine(null)
                setMsg(null)
                setOutConfirmPending(false)
              }}
              className="shrink-0 p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300"
              aria-label="선택 해제"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>
      ) : pickerItems.length === 0 ? (
        <div className="rounded-2xl border-2 border-dashed border-slate-300 bg-slate-50/80 p-6 text-center text-sm text-slate-600">
          {selectedProject
            ? forceUnplannedOutbound
              ? '등록된 품목이 없습니다.'
              : '선택한 프로젝트에 연결된 품목이 없습니다. 프로젝트 예정 품목을 등록하거나 강제 출고를 켜세요.'
            : '등록된 품목이 없습니다. 재고 메뉴에서 품목을 먼저 등록한 뒤 다시 오세요.'}
        </div>
      ) : (
        <div className="rounded-2xl border-2 border-dashed border-slate-300 bg-slate-50/80 p-6 text-center text-sm text-slate-600">
          QR 코드를 스캔하거나, 아래「직접 품목 고르기」에서 품목을 선택하세요.
        </div>
      )}

      <button
        type="button"
        onClick={() => setShowPicker(s => !s)}
        className="w-full flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm font-medium text-slate-700"
      >
        <span>직접 품목 고르기 (스캔 없이)</span>
        <ChevronDown className={`w-5 h-5 shrink-0 transition-transform ${showPicker ? 'rotate-180' : ''}`} />
      </button>

      {showPicker && (
        <div className="rounded-2xl bg-white border border-slate-200 p-4 shadow-sm">
          <label className="block text-sm font-medium text-slate-700 mb-2">품목</label>
          <select
            value={selectedId}
            onChange={e => {
              setSelectedId(e.target.value)
              setSelectedLotId('')
              setScanLine(e.target.value ? '목록에서 선택했습니다.' : null)
            }}
            className="w-full rounded-xl border border-slate-200 px-3 py-3 text-base"
          >
            <option value="">선택…</option>
            {pickerItems.map(i => {
              const remaining = selectedProject ? projectRemainingMap[`${selectedProject}::${i.id}`] : undefined
              const blocked = typeof remaining === 'number' && remaining <= 0
              return (
                <option key={i.id} value={i.id}>
                  {i.name} (재고 {i.quantity}
                  {typeof remaining === 'number' ? ` / 잔여 ${remaining}` : ''}
                  {blocked ? ' / 출고잠금' : ''})
                </option>
              )
            })}
          </select>
        </div>
      )}

      {selectedId && availableUnits.length > 0 && (
        <div className="rounded-2xl bg-white border border-slate-200 p-4 shadow-sm space-y-2">
          <label className="block text-sm font-medium text-slate-700">출고할 재고 단위</label>
          {selectedUnit ? (
            <p className="text-xs text-orange-800 bg-orange-50 border border-orange-100 rounded-lg px-3 py-2">
              선택: {formatStockUnitLabel(selectedUnit)}
            </p>
          ) : (
            <p className="text-xs text-amber-800 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
              출고 전에 아래에서 단위를 선택하세요.
            </p>
          )}
          <StockUnitPicker
            units={availableUnits}
            selectedLotId={selectedLotId}
            onSelect={setSelectedLotId}
            disabled={busy || outConfirmPending}
            name="move-main-unit"
          />
        </div>
      )}

      <div className="rounded-2xl bg-white border border-slate-200 p-4 shadow-sm space-y-3">
        <label className="block text-sm font-medium text-slate-700">프로젝트 / 현장</label>
        <input
          list="project-options"
          value={project}
          onChange={e => setProject(e.target.value)}
          placeholder="예: OO방송, A행사"
          className="w-full rounded-xl border border-slate-200 px-3 py-2.5 text-sm"
        />
        <label className="block text-xs text-slate-500">
          프로젝트 불러오기
          <select
            value={project}
            onChange={e => setProject(e.target.value)}
            className="mt-1 w-full rounded-xl border border-slate-200 px-3 py-2 text-sm bg-white"
          >
            <option value="">선택…</option>
            {projectOptions.map(name => (
              <option key={`pick-${name}`} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <datalist id="project-options">
          {projectOptions.map(name => (
            <option key={name} value={name} />
          ))}
        </datalist>
        {selectedProject && (
          <p className="text-xs text-slate-500">
            {forceUnplannedOutbound
              ? '강제 출고 ON: 예정·잔여와 관계없이 모든 품목을 출고할 수 있습니다.'
              : `프로젝트 품목 ${projectItems.length}개가 연동됩니다. 스캔 시 해당 품목만 출고 선택됩니다.`}
          </p>
        )}
        <label className="flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
          <input
            type="checkbox"
            checked={forceUnplannedOutbound}
            onChange={e => setForceUnplannedOutbound(e.target.checked)}
            className="rounded border-slate-300"
          />
          예정 외 품목 강제 출고 허용
        </label>
      </div>

      <div className="rounded-2xl bg-white border border-slate-200 p-4 shadow-sm">
        <label className="block text-sm font-medium text-slate-700 mb-1">메모 (선택)</label>
        <input
          value={note}
          onChange={e => setNote(e.target.value)}
          placeholder="비고"
          className="w-full rounded-xl border border-slate-200 px-3 py-2.5 text-sm"
        />
      </div>

      {msg && (
        <p
          className={`text-sm rounded-xl px-3 py-2 ${
            msg.type === 'ok'
              ? 'bg-emerald-50 text-emerald-800 border border-emerald-100'
              : 'bg-red-50 text-red-700 border border-red-100'
          }`}
        >
          {msg.text}
        </p>
      )}

      {outConfirmPending && selected && (
        <div className="rounded-xl border border-orange-200 bg-orange-50 px-3 py-3 space-y-2">
          <p className="text-sm text-orange-900 font-medium">출고 확인</p>
          <p className="text-xs text-orange-800 leading-relaxed">
            <span className="font-semibold">{selected.name}</span>{' '}
            {selectedUnit ? formatStockUnitLabel(selectedUnit) : '1개'}를 출고할까요?
            {project.trim() ? (
              <>
                <br />
                프로젝트: {project.trim()}
              </>
            ) : null}
          </p>
          <div className="flex gap-2 justify-end">
            <button
              type="button"
              disabled={busy}
              onClick={() => setOutConfirmPending(false)}
              className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs disabled:opacity-50"
            >
              취소
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void run('out')}
              className="rounded-lg bg-orange-600 text-white px-3 py-1.5 text-xs font-semibold disabled:opacity-50"
            >
              {busy ? '처리 중…' : '확인 출고'}
            </button>
          </div>
        </div>
      )}

      <p className="text-xs text-slate-500 leading-relaxed px-1">
        <span className="font-medium text-slate-700">반품·재입고:</span> 출고 이력 삭제 시 예전 QR이 복구됩니다.
        이력 없이 넣으려면 품목 선택 후 <span className="font-medium">입고</span>(새 -00N 생성) 또는
        품목 QR(뒤에 번호 없음)만 스캔하세요.
      </p>
      <div className="grid grid-cols-2 gap-3 pt-1">
        <button
          type="button"
          disabled={busy || !selectedId || outConfirmPending}
          onClick={() => void run('in')}
          className="rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold py-5 text-lg shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
        >
          입고
        </button>
        <button
          type="button"
          disabled={busy || !selectedId || Boolean(outBlockedByRemaining) || outConfirmPending}
          onClick={requestOut}
          className="rounded-2xl bg-orange-500 hover:bg-orange-600 text-white font-semibold py-5 text-lg shadow-sm disabled:opacity-50 disabled:cursor-not-allowed"
        >
          출고
        </button>
      </div>
      {outBlockedByRemaining && (
        <p className="text-xs text-rose-600 bg-rose-50 border border-rose-100 rounded-lg px-2 py-1.5">
          이 품목은 프로젝트 예정 잔여가 0 이하라 출고가 잠겨 있습니다.
        </p>
      )}
    </div>
  )
}
