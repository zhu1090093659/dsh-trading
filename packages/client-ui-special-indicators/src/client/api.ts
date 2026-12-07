/**
 * Special-indicators bridge client backed by shared dsh-i18n BridgeClient.
 */
import { BridgeError, createBridgeClient } from '../../../dsh-i18n/src/ui/bridge-client.ts'
import type {
  BasisHistory, BasisSnapshot, HkShortChart, HkShortSnapshot,
  SectorDetail, SectorRankingRow, SectorsSnapshot, SentimentHistory, SentimentSnapshot,
} from './wire.ts'

export { BridgeError as SpecialBridgeError }

export interface BridgePayload<T> { data: T; stale: boolean }
export interface BridgeStatus { configured: boolean; baseUrl: string; username: string }

const client = createBridgeClient({
  basePath: '/dshtrading/api/special-indicators',
  fetchImpl: (input, init) => globalThis.fetch(input, init),
})

async function bridgeMeta<T>(path: string, query?: Record<string, string | number>): Promise<BridgePayload<T>> {
  const wire = await client.get<{ data?: T; stale?: boolean }>(path, query)
  return { data: (wire.data === undefined ? wire : wire.data) as T, stale: wire.stale === true }
}

export const fetchStatus = async (): Promise<BridgeStatus> => (await bridgeMeta<BridgeStatus>('/status')).data
export const fetchBasisSnapshot = (): Promise<BridgePayload<BasisSnapshot>> => bridgeMeta('/basis/snapshot')
export const fetchBasisHistory = (days = 250): Promise<BridgePayload<BasisHistory>> => bridgeMeta('/basis/history', { days })
export const fetchSentimentSnapshot = (): Promise<BridgePayload<SentimentSnapshot>> => bridgeMeta('/sentiment/snapshot')
export const fetchSentimentHistory = (days = 250): Promise<BridgePayload<SentimentHistory>> => bridgeMeta('/sentiment/history', { days })
export const fetchHkShortSnapshot = (): Promise<BridgePayload<HkShortSnapshot>> => bridgeMeta('/hk-short/snapshot')
export const fetchHkShortChart = (): Promise<BridgePayload<HkShortChart>> => bridgeMeta('/hk-short/chart')
export const fetchSectorsSnapshot = (): Promise<BridgePayload<SectorsSnapshot>> => bridgeMeta('/sectors/snapshot')
export const fetchSectorsRanking = (window = 20): Promise<BridgePayload<SectorRankingRow[]>> => bridgeMeta('/sectors/ranking', { window })
export const fetchSectorDetail = async (code: string, days = 300): Promise<SectorDetail> =>
  (await bridgeMeta<SectorDetail>('/sectors/detail', { code, days })).data
