/**
 * 指标使用说明帮助按钮（放在主图指标读数块或副图图例文字的最右边）：
 * 鼠标悬浮或点击弹出该指标的使用说明与当前/默认/可调范围参数表。
 * - 浮层经 createPortal 挂到 document.body（fixed 定位、自动夹在视口内），不受副图或图表容器裁剪。
 * - 悬浮移入浮层有 140ms 宽限过渡不闪退；点击按钮固定展开，再点按钮、点关闭、按 Esc 或点外部关闭。
 * - 按钮高度 14px 不超过副图图例/主图读数行既有行高，避免因行高变化引起图表高度跳动。
 * 所有可见文字均由调用方通过 labels / title / usage 传入，组件内不硬编码自然语言。
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'

export interface IndicatorHelpParamItem {
  readonly label: string
  readonly current: string
  readonly defaultValue: string
  readonly rangeText: string
}

export interface IndicatorHelpLabels {
  readonly button: string
  readonly heading: string
  readonly params: string
  readonly defaultWord: string
  readonly rangeWord: string
  readonly close: string
}

export interface IndicatorHelpContent {
  readonly title: string
  readonly usage: string
  readonly params: readonly IndicatorHelpParamItem[]
  readonly labels: IndicatorHelpLabels
}

export function buildIndicatorHelpContent(input: {
  readonly title: string
  readonly description: string | undefined
  readonly fallbackUsage: string
  readonly paramSpecs: readonly { readonly key: string; readonly label: string; readonly default: number; readonly min: number; readonly max: number }[]
  readonly currentParams: Readonly<Record<string, number>>
  readonly labels: IndicatorHelpLabels
}): IndicatorHelpContent {
  const usage = input.description !== undefined && input.description.trim() !== '' ? input.description : input.fallbackUsage
  const params: IndicatorHelpParamItem[] = input.paramSpecs.map(spec => ({
    label: spec.label,
    current: String(input.currentParams[spec.key] ?? spec.default),
    defaultValue: String(spec.default),
    rangeText: String(spec.min) + '–' + String(spec.max),
  }))
  return { title: input.title, usage, params, labels: input.labels }
}

const HOVER_CLOSE_GRACE_MS = 140

export function IndicatorHelpButton(props: { readonly help: IndicatorHelpContent }): ReactElement {
  const help = props.help
  const [pinned, setPinned] = useState(false)
  const [btnHovered, setBtnHovered] = useState(false)
  const [popHovered, setPopHovered] = useState(false)
  const open = pinned || btnHovered || popHovered
  const btnRef = useRef<HTMLButtonElement | null>(null)
  const popRef = useRef<HTMLDivElement | null>(null)
  const closeTimerRef = useRef<number | null>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  const clearCloseTimer = (): void => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }
  const scheduleHoverClose = (): void => {
    clearCloseTimer()
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      setBtnHovered(false)
      setPopHovered(false)
    }, HOVER_CLOSE_GRACE_MS)
  }

  useEffect(() => () => { clearCloseTimer() }, [])

  useLayoutEffect(() => {
    if (!open) {
      setPos(null)
      return
    }
    const rect = btnRef.current?.getBoundingClientRect()
    const vw = typeof window !== 'undefined' ? (window.innerWidth || 1024) : 1024
    const vh = typeof window !== 'undefined' ? (window.innerHeight || 768) : 768
    const width = 340
    const popH = popRef.current !== null && popRef.current.offsetHeight > 0 ? popRef.current.offsetHeight : 220
    const left = rect !== undefined && rect !== null ? Math.max(8, Math.min(rect.left, Math.max(8, vw - width - 12))) : 8
    const belowTop = (rect !== undefined && rect !== null ? rect.bottom : 0) + 4
    const top = belowTop + popH <= vh - 8 ? belowTop : Math.max(8, (rect?.top ?? 220) - popH - 4)
    const next = { left: Math.round(left), top: Math.round(top) }
    setPos(prev => (prev !== null && prev.left === next.left && prev.top === next.top ? prev : next))
  }, [open, help.usage, help.params])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        clearCloseTimer()
        setPinned(false)
        setBtnHovered(false)
        setPopHovered(false)
      }
    }
    const onDocPointerDown = (e: Event): void => {
      const target = e.target as Node | null
      if (target === null) return
      if (btnRef.current !== null && btnRef.current.contains(target)) return
      if (popRef.current !== null && popRef.current.contains(target)) return
      setPinned(false)
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onDocPointerDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onDocPointerDown, true)
    }
  }, [open])

  const closeAll = (): void => {
    clearCloseTimer()
    setPinned(false)
    setBtnHovered(false)
    setPopHovered(false)
  }

  const popup = open && typeof document !== 'undefined'
    ? createPortal(
        <div
          ref={popRef}
          role="dialog"
          aria-label={help.labels.heading}
          data-dshtrading-indicator-help-pop=""
          data-dshtrading-help-title={help.title}
          onMouseEnter={() => { clearCloseTimer(); setPopHovered(true) }}
          onMouseLeave={scheduleHoverClose}
          onPointerDown={e => e.stopPropagation()}
          onClick={e => e.stopPropagation()}
          style={{
            position: 'fixed',
            left: pos !== null ? pos.left : -9999,
            top: pos !== null ? pos.top : -9999,
            width: 340,
            maxWidth: 'calc(100vw - 20px)',
            maxHeight: 'min(460px, calc(100vh - 24px))',
            overflowY: 'auto',
            zIndex: 9999,
            padding: '10px 12px',
            borderRadius: 8,
            border: '1px solid var(--dsw-futu-border-default, #e2e8f0)',
            background: 'var(--dsw-futu-bg-base, #ffffff)',
            color: 'var(--dsw-futu-text-primary, #0f172a)',
            boxShadow: '0 8px 24px rgba(15, 23, 42, 0.18)',
            fontSize: '11.5px',
            lineHeight: 1.6,
            fontFamily: 'var(--dsw-futu-font-sans, system-ui, -apple-system, sans-serif)',
            textAlign: 'left',
            whiteSpace: 'normal',
            cursor: 'default',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 6 }}>
            <span style={{ fontWeight: 600, fontSize: '12px' }}>{help.title}</span>
            <button
              type="button"
              aria-label={help.labels.close}
              onClick={e => { e.preventDefault(); e.stopPropagation(); closeAll() }}
              style={{
                appearance: 'none', border: 'none', background: 'transparent', cursor: 'pointer',
                color: 'var(--dsw-futu-text-muted, #64748b)', fontSize: '15px', lineHeight: '16px',
                padding: '0 4px', borderRadius: 4, flexShrink: 0,
              }}
            >×</button>
          </div>
          {help.params.length > 0 && (
            <div style={{ marginBottom: 8, paddingBottom: 6, borderBottom: '1px solid var(--dsw-futu-border-subtle, #eef2f7)' }}>
              <div style={{ fontWeight: 600, color: 'var(--dsw-futu-text-muted, #64748b)', fontSize: '11px', marginBottom: 4 }}>{help.labels.params}</div>
              {help.params.map(p => (
                <div key={p.label} style={{ display: 'flex', justifyContent: 'space-between', gap: 10, fontVariantNumeric: 'tabular-nums' }}>
                  <span style={{ color: 'var(--dsw-futu-text-secondary, #334155)' }}>{p.label}</span>
                  <span style={{ color: 'var(--dsw-futu-text-primary, #0f172a)', fontFamily: 'var(--dsw-futu-font-mono, monospace)' }}>
                    {p.current + ' · ' + help.labels.defaultWord + ' ' + p.defaultValue + ' · ' + help.labels.rangeWord + ' ' + p.rangeText}
                  </span>
                </div>
              ))}
            </div>
          )}
          <div style={{ color: 'var(--dsw-futu-text-secondary, #334155)' }}>
            <div style={{ fontWeight: 600, color: 'var(--dsw-futu-text-muted, #64748b)', fontSize: '11px', marginBottom: 2 }}>{help.labels.heading}</div>
            <div>{help.usage}</div>
          </div>
        </div>,
        document.body,
      )
    : null

  return (
    <span
      data-dshtrading-indicator-help-wrap=""
      onMouseEnter={() => { clearCloseTimer(); setBtnHovered(true) }}
      onMouseLeave={scheduleHoverClose}
      onPointerDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
      onContextMenu={e => e.stopPropagation()}
      style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', pointerEvents: 'auto', flexShrink: 0, verticalAlign: 'middle' }}
    >
      <button
        ref={btnRef}
        type="button"
        data-dshtrading-indicator-help=""
        data-dshtrading-help-title={help.title}
        aria-label={help.labels.button}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={e => {
          e.preventDefault()
          e.stopPropagation()
          clearCloseTimer()
          setPinned(p => !p)
        }}
        style={{
          appearance: 'none',
          width: 14,
          height: 14,
          padding: 0,
          borderRadius: '50%',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: '9.5px',
          fontWeight: 700,
          lineHeight: '12px',
          fontFamily: 'var(--dsw-futu-font-sans, system-ui, sans-serif)',
          cursor: 'pointer',
          color: open ? 'var(--dsw-futu-accent, #3b82f6)' : 'var(--dsw-futu-text-muted, #94a3b8)',
          border: open ? '1px solid var(--dsw-futu-accent, #3b82f6)' : '1px solid var(--dsw-futu-border-default, #cbd5e1)',
          background: open ? 'rgba(59, 130, 246, 0.12)' : 'transparent',
          flexShrink: 0,
        }}
      >?
      </button>
      {popup}
    </span>
  )
}