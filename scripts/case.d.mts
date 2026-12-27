import type { Rows } from './lib/case.mjs'

/** GitHub への通信。失敗は例外で返し、権限などで拒否されたものは denied を付ける。テストでは模擬の通信を渡す */
export type Api = (method: 'GET' | 'POST' | 'PATCH', path: string, fields?: unknown) => unknown
export type Result = { status: 'plan' | 'written' | 'skip' | 'conflict' | 'duplicate' | 'invalid' | 'failed'; reasons: string[]; number?: number; url?: string; rev?: number; rows?: Rows; title?: string; body?: string }
type Write = { repo: string; session: string; now: Date; write?: boolean; op?: string }

export function findCases(api: Api, input: { repo: string; id?: string; title?: string }): { number: number; state: string; card: boolean; id: string | null; title: string; url: string }[]
export function createCase(api: Api, input: Write & { title?: string; set: Rows; issue?: number | null }): Result
export function updateCase(api: Api, input: Write & { number: number; expectRev?: number | string; set: Rows; notes?: string[]; final?: boolean }): Result
export function repairCase(api: Api, input: { repo: string; number: number; write?: boolean }): Result
export function closeCase(api: Api, input: Write & { number: number; as?: string; expectRev?: number | string; evidence?: string; humanConfirmed?: string }): Result
export function checkCases(api: Api, input: { repo: string }): { findings: { kind: string; ref: string; detail: string }[]; unread: string[] }
