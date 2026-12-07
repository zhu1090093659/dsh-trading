/**
 * Updater bridge client backed by shared dsh-i18n BridgeClient.
 */
import { BridgeError, createBridgeClient } from '../../../dsh-i18n/src/ui/bridge-client.ts'
import type { UpdaterSnapshot } from '../updater-service.ts'

export { BridgeError as UpdaterBridgeError }

const client = createBridgeClient({
  basePath: '/dshtrading/api/updater',
  fetchImpl: (input, init) => globalThis.fetch(input, init),
})

export const fetchUpdaterState = (): Promise<UpdaterSnapshot> => client.get<UpdaterSnapshot>('/state')
export const requestUpdaterCheck = (force: boolean): Promise<UpdaterSnapshot> =>
  client.get<UpdaterSnapshot>('/check', { force: force ? '1' : '0' })
export const requestUpdaterApply = (): Promise<UpdaterSnapshot> => client.post<UpdaterSnapshot>('/apply', {})
export const requestUpdaterSettings = (settings: { autoInstall: boolean }): Promise<UpdaterSnapshot> =>
  client.post<UpdaterSnapshot>('/settings', settings)

interface DesktopBridge {
  relaunch?: () => void
}

export function desktopBridge(): DesktopBridge | undefined {
  if (typeof window === 'undefined' || !('desktop' in window)) return undefined
  return (window as { desktop?: DesktopBridge }).desktop
}
