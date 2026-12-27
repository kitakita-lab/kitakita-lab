export const CASE_LABEL: string
export const CASE_START: string
export const CASE_END: string
export const PHASES: string[]
export const ROLES: string[]
export const FIELDS: string[]

export type Rows = { [field: string]: string }
export type Ref = { repo: string; number: number }
export type CaseComment = { id?: number | string; body?: string | null; created_at?: string; updated_at?: string; author_association?: string }
export type History = { rev: number; id: number | string | undefined; rows: Rows; at: string | null; edited: boolean }
export type CardDeadline = { date: string; source: string; estimated?: boolean } | { invalid: true; source: string; date?: undefined }
export type Card = {
  ok: true
  id: string
  project: string
  role: string
  phase: string
  recheck: string | null
  question: string
  next: string
  deadline: CardDeadline | null
  goal: string
  needsHuman: boolean
  prs: Ref[]
  output: string
  resume: string | null
  memo: string
  rev: number
  since: string | null
  behind: boolean
  rows: Rows
}
export type UnreadableCard = { ok: false; error: string }

export function isTrusted(association: string | null | undefined): boolean
export function isValidDate(s: string | null | undefined): boolean
export function parseTable(text: string | null | undefined): { rows: Rows; error?: undefined } | { rows?: undefined; error: string }
export function renderTable(rows: Rows): string
export function replaceTable(body: string, rows: Rows): string
export function sameRows(a: Rows, b: Rows): boolean
export function refKey(ref: Ref): string
export function caseRefs(body: string | null | undefined, repo: string): (Ref & { closing: boolean })[]
export function declaresNoCase(body: string | null | undefined): boolean
export function parseCardDeadline(value: string | null | undefined): CardDeadline | null
export function parsePhase(value: string | null | undefined): { phase: string; recheck: string | null } | null
export function caseHistory(comments: CaseComment[] | null | undefined): History[]
export function renderLog(input: { rows: Rows; session: string; at: string; op: string; notes?: string[] }): string
export function readCard(
  issue?: { body?: string | null; labels?: string[]; author_association?: string },
  comments?: CaseComment[] | null,
  repo?: string,
): Card | UnreadableCard | null
export function forbiddenIn(text: string | null | undefined): string[]
export function otherRepos(text: string | null | undefined, repo: string): string[]
export function validateRows(rows: Rows, options?: { today?: string }): string[]
