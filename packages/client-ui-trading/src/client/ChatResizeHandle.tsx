/**
 * Chat column left-edge drag/keyboard resize handle (writes --dshtrading-chat-user-w on body).
 */
import { useEffect, useRef } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import { CHAT_WIDTH_DEFAULT, chatWidthStore, clampChatWidth } from './chat-width-store.ts'
import { currentSessionId } from './current-session.ts'
import type { FoldStore } from './fold-store.ts'
import css from './chat-resize-handle.module.css'

export interface ChatResizeHandleInjected { hooks: { folded: FoldStore } }

export type ChatResizeHandleProps = PropsRuntime<'shell.overlay'> & PropsLocale<'dshtrading.market'> & InjectFace<ChatResizeHandleInjected> & {
  useSessions?: <T>(selector: (state: SessionListState) => T) => T
}

function applyWidth(width: number, persist: boolean): void {
  const clamped = clampChatWidth(width)
  document.body.style.setProperty('--dshtrading-chat-user-w', `${clamped}px`)
  if (persist) chatWidthStore().set(clamped)
}

export function ChatResizeHandle({ t, useFolded, useSessions }: ChatResizeHandleProps) {
  const folded = useFolded(v => v)
  const chatOn = useSessions!((state: SessionListState) => currentSessionId(state)) !== undefined
  const ref = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    document.body.style.setProperty('--dshtrading-chat-user-w', `${chatWidthStore().getSnapshot()}px`)
    return () => { document.body.style.removeProperty('--dshtrading-chat-user-w') }
  }, [])

  if (!chatOn || folded) return null

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0 || ref.current === null) return
    e.preventDefault()
    const handle = ref.current
    const startX = e.clientX
    const startWidth = chatWidthStore().getSnapshot()
    handle.setPointerCapture(e.pointerId)
    document.body.dataset.dshtradingChatResizing = 'on'
    const finish = (width: number): void => {
      handle.removeEventListener('pointermove', onMove)
      handle.removeEventListener('pointerup', onUp)
      handle.removeEventListener('pointercancel', onCancel)
      delete document.body.dataset.dshtradingChatResizing
      applyWidth(width, true)
    }
    const onMove = (m: PointerEvent): void => applyWidth(startWidth + (startX - m.clientX), false)
    const onUp = (u: PointerEvent): void => finish(startWidth + (startX - u.clientX))
    const onCancel = (): void => finish(startWidth)
    handle.addEventListener('pointermove', onMove)
    handle.addEventListener('pointerup', onUp)
    handle.addEventListener('pointercancel', onCancel)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const delta = (e.shiftKey ? 60 : 20) * (e.key === 'ArrowLeft' ? 1 : -1)
    applyWidth(chatWidthStore().getSnapshot() + delta, true)
  }

  return (
    <div
      ref={ref}
      className={css.handle}
      role="separator"
      aria-orientation="vertical"
      aria-label={t('chat.resize')}
      tabIndex={0}
      data-dshtrading-chat-resize-handle=""
      onPointerDown={onPointerDown}
      onDoubleClick={() => applyWidth(CHAT_WIDTH_DEFAULT, true)}
      onKeyDown={onKeyDown}
    />
  )
}
