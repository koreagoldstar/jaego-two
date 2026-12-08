const RECENT_MS = 120_000

const recentOutbound = new Map<string, number>()

function key(code: string): string {
  return code.trim().toLowerCase()
}

/** 출고 직후 같은 단위 QR 재스캔 방지 */
export function wasRecentlyOutboundScanned(code: string): boolean {
  const k = key(code)
  if (!k) return false
  const at = recentOutbound.get(k)
  if (!at) return false
  if (Date.now() - at > RECENT_MS) {
    recentOutbound.delete(k)
    return false
  }
  return true
}

export function markRecentlyOutboundScanned(code: string): void {
  const k = key(code)
  if (!k) return
  recentOutbound.set(k, Date.now())
}

export const DUPLICATE_UNIT_SCAN_MESSAGE = '같은 QR 번호를 다시 스캔해 취소했습니다.'

/** 옛 라벨은 번호가 겹칠 수 있어 막지 않고 묻습니다 — 같은 스티커를 두 번 찍으면 재고가 2개 빠지므로 */
export const DUPLICATE_UNIT_SCAN_CONFIRM =
  '방금 같은 QR 번호를 스캔했습니다.\n\n같은 번호 라벨이 붙은 다른 실물이면 [확인]\n같은 물건을 또 찍은 거면 [취소]'
