import type { Card, UnreadableCard } from './case.mjs'

export { readCard } from './case.mjs'

export const HOLD_MARK: string
export const DEADLINE_MARK: string
export const CATEGORIES: string[]
export const CARD_CATEGORY: '進行・待ち'
export const CARD_QUIET_DAYS: number
export const NUDGE_DAYS: number
export const STALE_DAYS: number
export const ABANDON_DAYS: number
export const NO_MERGE_GRACE_DAYS: number
export const WEEK_DAYS: number
export const LEDGER_QUIET_DAYS: number
export const DUE_SOON_DAYS: number
export const ESTIMATED_SOON_DAYS: number
export const IMPACTS: string[]
export const MAX_DECISIONS: number

export type Comment = { id?: number | string; body?: string | null; created_at?: string; updated_at?: string }
export type Record = { id: number | string | null; body: string; recordedAt?: string; edited: boolean; count: number }
type RecordMeta = { id?: number | string | null; recordedAt?: string; edited?: boolean; count?: number }
export type Hold =
  | (RecordMeta & { released: true })
  | (RecordMeta & { released?: undefined; reason: string | null; recheck: string | null; valid: boolean; unreadable?: boolean })
export type Deadline = { date: string; source: string; edited?: boolean; estimated?: boolean } | { invalid: true; source: string; date?: undefined }
export type Due = { state: 'overdue' | 'soon' | 'later' | 'unknown'; daysLeft: number | null; urgent: boolean }

export type Item = {
  repo: string
  kind: 'pr' | 'issue' | 'case'
  number: number | null
  title: string
  body?: string | null
  draft?: boolean
  created_at?: string
  updated_at?: string
  url?: string | null
  branch?: string | null
  period?: Period | null
  impact?: string
  why?: string | null
  wait?: string | null
  asked?: boolean
  tableWait?: string | null
  hold?: Hold | null
  deadline?: Deadline | null
  author_association?: string
  card?: Card | UnreadableCard | null
}

export type Classified = {
  category: '要判断' | '保留中' | '終了候補' | '不明' | '進行・待ち'
  reasons: string[]
  idleDays: number | null
  ageDays: number | null
  isNew: boolean
  changed: boolean
  stale: boolean
  working: boolean
  recommend: string
  hold: Hold | null
  deadline: Deadline | null
  due: Due & { text: string }
  /** 案件カードだけ */
  confirmFrom?: string | null
  prsClosed?: boolean
}
/** 案件カードの内訳の PR。unknown は、リポジトリを取得できず、開いているか分からないもの */
export type CardLink = { ref: string; state: 'open' | 'closed' | 'unknown'; category?: string; reason?: string; url?: string | null }
export type Entry = Item & Classified & { pairedPr: number | null; pairedCase?: string; noCard?: boolean; links?: CardLink[] }

export type Period = { start: string; end: string }
export type NotionKey = { repo: string | null; number: number | null; branch: string | null; head: string | null; state: string }
export type NotionRow = { name: string; period: Period | null; keys: NotionKey[] }
export type Reconcile = { stale: (NotionKey & { name: string; ref: string })[]; missing: string[]; unknown: (NotionKey & { name: string; ref: string })[] }
export type Assessment = { ref: string; impact?: string; why?: string; due?: { date?: string; basis?: string }; period?: string }

export function waitOf(state: string | null | undefined): string | null
export function parsePeriod(text: string | null | undefined): Period | null
export function estimateDeadline(period: Period | null | undefined, now: Date): Deadline | null
export function parseNotionRows(markdown: string | null | undefined): NotionRow[]
export function casesFromNotion(rows: NotionRow[], owner: string, items?: Item[], fetched?: string[], closed?: Map<string, { hold?: Hold | null; deadline?: Deadline | null }>): Item[]
export function closedHoldKeys(rows: NotionRow[], items: Item[], fetched: string[]): { repo: string | null; number: number | null }[]
export function readLedgerTurn(body: string | null | undefined): { turn: 'human' | 'ai' | null; reason: string } | null
export function reconcileNotion(rows: NotionRow[], items: Item[], fetched: string[]): Reconcile
export function applyAssessments(items: Item[], assessments: Assessment[] | null | undefined, now: Date, rows?: NotionRow[]): Item[]
export function jstDate(d: Date): string
export function isValidDate(s: string | null | undefined): boolean
export function latestRecord(comments: Comment[] | null | undefined, mark: string): Record | null
export function parseHold(comments: Comment[] | null | undefined): Hold | null
export function parseDeadline(input?: {
  body?: string | null
  comments?: Comment[] | null
  milestone?: { due_on?: string | null; title?: string } | null
  card?: Card | UnreadableCard | null
}): Deadline | null
export function deadlineStatus(deadline: Deadline | null | undefined, now: Date): Due
export function linkedIssues(body: string | null | undefined, repo?: string): number[]
export function snippet(text: string | null | undefined, re: RegExp): string | null
export function classifyItem(item: Omit<Item, 'repo' | 'number'> & Partial<Item>, now: Date): Classified
export function isMain(it: Entry): boolean
export function buildInventory(items: Item[], now: Date, options?: { fetched?: string[]; caseRepos?: string[] }): Entry[]
export function byPriority(a: Entry, b: Entry): number
export function selectDecisions(inventory: Entry[]): { urgent: Entry[]; others: Entry[]; omitted: number }
export function renderReport(
  inventory: Entry[],
  now: Date,
  status?: { repos?: string[]; caseRepos?: string[]; failedRepos?: string[]; failed?: string[]; unread?: string[]; notion?: string; reconcile?: Reconcile | null },
): string
export function planRecord(
  comments: Comment[] | null | undefined,
  kind: 'hold' | 'deadline' | string,
  values: { reason?: string; recheck?: string; date?: string; basis?: string },
  options?: { expectLatest?: string | number; today?: string },
): { action: 'write' | 'skip' | 'conflict' | 'error'; reasons: string[]; latestId?: string | number; body?: string }
