import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import {
  HOLD_MARK,
  DEADLINE_MARK,
  MAX_DECISIONS,
  DUE_SOON_DAYS,
  ESTIMATED_SOON_DAYS,
  LEDGER_QUIET_DAYS,
  readLedgerTurn,
  closedHoldKeys,
  jstDate,
  isValidDate,
  latestRecord,
  parseHold,
  parseDeadline,
  deadlineStatus,
  linkedIssues,
  classifyItem,
  buildInventory,
  selectDecisions,
  renderReport,
  planRecord,
  snippet,
  parsePeriod,
  estimateDeadline,
  parseNotionRows,
  casesFromNotion,
  reconcileNotion,
  applyAssessments,
  waitOf,
} from '../../scripts/lib/inventory.mjs'

/**
 * 週次タスク棚卸しの判定（scripts/lib/inventory.mjs）のテスト。
 * 公開リポジトリのため、リポジトリ名・案件名は架空のものを使う。
 * NOW は日本時間 2026-11-09 09:00。
 */
const NOW = new Date('2026-11-09T00:00:00Z')
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString()
const base = { kind: 'pr' as const, title: '何かの変更', body: '', created_at: daysAgo(20), updated_at: daysAgo(10) }
const holdComment = (reason: string, recheck: string, at = daysAgo(5), id = 1) => ({
  id,
  body: `${HOLD_MARK}\n保留理由: ${reason}\n再確認日: ${recheck}`,
  created_at: at,
  updated_at: at,
})
const deadlineComment = (date: string, at = daysAgo(3), id = 50) => ({
  id,
  body: `${DEADLINE_MARK}\n期限: ${date}\n根拠: 人間の指示`,
  created_at: at,
  updated_at: at,
})
const due = (date: string) => ({ date, source: '本文' })

describe('isValidDate', () => {
  it('暦の上で実在しない日付を受け付けない', () => {
    expect(isValidDate('2026-11-30')).toBe(true)
    expect(isValidDate('2028-02-29')).toBe(true)
    expect(isValidDate('2026-13-01')).toBe(false)
    expect(isValidDate('2026-02-30')).toBe(false)
    expect(isValidDate('2026-1-1')).toBe(false)
    expect(isValidDate(null)).toBe(false)
  })
  it('実在しない再確認日の保留は無効、期限は読めないものとして扱う（Codex の指摘の再現）', () => {
    expect(parseHold([holdComment('理由', '2026-13-01')])).toMatchObject({ valid: false })
    expect(classifyItem({ ...base, hold: parseHold([holdComment('理由', '2026-13-01')]) }, NOW).category).not.toBe('保留中')
    expect(parseDeadline({ body: '期限: 2026-02-30' })).toMatchObject({ invalid: true })
    expect(deadlineStatus({ date: '2026-13-01', source: '本文' }, NOW).state).toBe('unknown')
    expect(planRecord([], 'hold', { reason: 'r', recheck: '2026-13-01' }, { expectLatest: 'none', today: '2026-11-09' }).action).toBe('error')
    expect(planRecord([], 'deadline', { date: '2026-02-30', basis: 'b' }, { expectLatest: 'none', today: '2026-11-09' }).action).toBe('error')
  })
})

describe('jstDate', () => {
  it('日本時間の日付にする（UTC 15:00 は翌日）', () => {
    expect(jstDate(new Date('2026-11-08T15:00:00Z'))).toBe('2026-11-09')
    expect(jstDate(new Date('2026-11-08T14:59:00Z'))).toBe('2026-11-08')
  })
})

describe('latestRecord・parseHold', () => {
  it('印のあるコメントがなければ null', () => {
    expect(parseHold([{ body: 'ふつうのコメント', created_at: daysAgo(1) }])).toBeNull()
    expect(parseHold(null)).toBeNull()
  })
  it('最新の保留の記録を採り、件数と id を返す', () => {
    const h = parseHold([holdComment('古い理由', '2026-11-10', daysAgo(9), 1), holdComment('印刷担当の回答待ち', '2026-11-20', daysAgo(2), 2)])
    expect(h).toMatchObject({ id: 2, count: 2, reason: '印刷担当の回答待ち', recheck: '2026-11-20', valid: true, edited: false })
  })
  it('全角コロンも読める。再確認日が日付でなければ無効', () => {
    expect(parseHold([{ body: `${HOLD_MARK}\n保留理由：理由\n再確認日：来週`, created_at: daysAgo(1) }])).toMatchObject({ valid: false })
  })
  it('保留理由が空欄なら、次の行を理由として取り込まず無効にする', () => {
    expect(parseHold([{ body: `${HOLD_MARK}\n保留理由:\n再確認日: 2026-11-20`, created_at: daysAgo(1) }])).toMatchObject({ reason: null, valid: false })
  })
  it('再確認日が「解除」なら保留を解いたものとして扱う', () => {
    expect(parseHold([holdComment('理由', '2026-12-01', daysAgo(3), 1), { id: 2, body: `${HOLD_MARK}\n再確認日: 解除`, created_at: daysAgo(1) }])).toMatchObject({ released: true })
  })
  it('作成後に編集された記録は edited で知らせる', () => {
    const c = { ...holdComment('理由', '2026-12-01'), updated_at: daysAgo(1) }
    expect(latestRecord([c], HOLD_MARK)?.edited).toBe(true)
  })
})

describe('parseDeadline・deadlineStatus', () => {
  it('期限の記録 → 本文の「期限:」→ マイルストーンの順に使う', () => {
    const milestone = { due_on: '2026-11-20T07:00:00Z', title: 'ラソラ' }
    expect(parseDeadline({ body: '期限: 2026-11-12', comments: [deadlineComment('2026-11-11')], milestone })).toMatchObject({ date: '2026-11-11', source: '期限の記録' })
    expect(parseDeadline({ body: '- 期限: 2026-11-12', milestone })).toMatchObject({ date: '2026-11-12', source: '本文' })
    expect(parseDeadline({ body: '', milestone })).toMatchObject({ date: '2026-11-20' })
  })
  it('期限が書かれていなければ null（イベント日などから推測しない）', () => {
    expect(parseDeadline({ body: 'イベントは 11/13〜17 開催' })).toBeNull()
    expect(parseDeadline()).toBeNull()
  })
  it('読めない期限は invalid、「期限: 解除」は期限なし', () => {
    expect(parseDeadline({ body: '期限: 来週中' })).toMatchObject({ invalid: true })
    expect(parseDeadline({ body: '期限: 2026-11-12', comments: [{ id: 9, body: `${DEADLINE_MARK}\n期限: 解除`, created_at: daysAgo(1) }] })).toBeNull()
  })
  it('超過・7 日以内・それより先・不明を分ける（日本時間の日付で比べる）', () => {
    expect(deadlineStatus(due('2026-11-08'), NOW)).toMatchObject({ state: 'overdue', daysLeft: -1, urgent: true })
    expect(deadlineStatus(due('2026-11-09'), NOW)).toMatchObject({ state: 'soon', daysLeft: 0, urgent: true })
    expect(deadlineStatus(due('2026-11-16'), NOW)).toMatchObject({ state: 'soon', urgent: true })
    expect(deadlineStatus(due('2026-11-17'), NOW)).toMatchObject({ state: 'later', urgent: false })
    expect(deadlineStatus(null, NOW)).toMatchObject({ state: 'unknown', urgent: false })
  })
})

describe('linkedIssues・snippet', () => {
  it('Refs・Closes・Issue #・同じリポジトリの issues/ の URL を拾い、ただの #番号は拾わない', () => {
    expect(linkedIssues('Refs #12\nCloses #3\n[Issue #7](x)\nhttps://github.com/o/r/issues/9\nPR #5 の続き', 'o/r')).toEqual([12, 3, 7, 9])
    expect(linkedIssues(null)).toEqual([])
  })
  it('別のリポジトリの Issue の URL は拾わない', () => {
    expect(linkedIssues('https://github.com/o/other/issues/4', 'o/site')).toEqual([])
    expect(linkedIssues('https://github.com/O/Site/issues/4', 'o/site')).toEqual([4])
  })
  it('一致した行を記号を除いて返し、長い行は 60 字で切る', () => {
    expect(snippet('## マージ前に判断が必要なこと\n本文', /マージ前に判断/)).toBe('マージ前に判断が必要なこと')
    expect(snippet('あ'.repeat(70) + '判断待ち', /判断待ち/)?.endsWith('…')).toBe(true)
    expect(snippet('なし', /判断待ち/)).toBeNull()
  })
})

describe('classifyItem', () => {
  it('再確認日が先の保留は「保留中」で、長期停止の警告を出さない', () => {
    const r = classifyItem({ ...base, updated_at: daysAgo(40), hold: parseHold([holdComment('理由A', '2026-11-30')]) }, NOW)
    expect(r.category).toBe('保留中')
    expect(r.stale).toBe(false)
    expect(r.reasons[0]).toContain('再確認日 2026-11-30')
  })
  it('再確認日になった保留は「要判断」に戻る（当日を含む）', () => {
    expect(classifyItem({ ...base, hold: parseHold([holdComment('理由A', '2026-11-09')]) }, NOW).category).toBe('要判断')
    expect(classifyItem({ ...base, hold: parseHold([holdComment('理由A', '2026-11-08')]) }, NOW).reasons[0]).toContain('になった')
  })
  it('保留中でも期限が近ければ「要判断」に出す', () => {
    const r = classifyItem({ ...base, hold: parseHold([holdComment('理由A', '2026-11-30')]), deadline: due('2026-11-12') }, NOW)
    expect(r.category).toBe('要判断')
    expect(r.reasons[0]).toContain('期限が近い')
  })
  it('読めない・編集された保留の記録は、そのことを理由に書く', () => {
    const r = classifyItem({ ...base, hold: parseHold([{ body: `${HOLD_MARK}\n保留理由: 理由`, created_at: daysAgo(2), updated_at: daysAgo(1) }]) }, NOW)
    expect(r.category).not.toBe('保留中')
    expect(r.reasons.join()).toContain('読めない')
    expect(r.reasons.join()).toContain('編集されている')
  })
  it('タイトルの「マージしない」「実習」は作成から 7 日たてば「終了候補」。7 日未満は対象外', () => {
    expect(classifyItem({ ...base, title: '企画書 Version 1（マージしない・レビュー用）' }, NOW).category).toBe('終了候補')
    expect(classifyItem({ ...base, title: '【実習・マージ禁止】', created_at: daysAgo(3), updated_at: daysAgo(3) }, NOW).category).not.toBe('終了候補')
  })
  it('本文の一般的な「マージ禁止設定」では終了候補にしない', () => {
    expect(classifyItem({ ...base, body: '手順書・マージ禁止設定の上に検査を足す。' }, NOW).category).toBe('不明')
  })
  it('[TEST] の Issue は終了候補', () => {
    expect(classifyItem({ ...base, kind: 'issue', title: '[TEST] 引き継ぎ検証' }, NOW).category).toBe('終了候補')
  })
  it('台帳が 15/15 なら「要判断」', () => {
    const body = '<!-- ai-ledger:start -->\n| 項目 | 値 |\n|---|---|\n| 工程 | 15/15 最終承認待ちで停止（Draft のまま） |\n<!-- ai-ledger:end -->'
    const r = classifyItem({ ...base, body }, NOW)
    expect(r.category).toBe('要判断')
    expect(r.reasons[0]).toContain('15/15')
  })
  it('判断待ちの記載があれば「要判断」で、該当する行を理由に示す', () => {
    const r = classifyItem({ ...base, body: '## マージ前に判断が必要なこと\n- 待ち時間' }, NOW)
    expect(r.category).toBe('要判断')
    expect(r.reasons[0]).toContain('マージ前に判断が必要なこと')
  })
  it('記載がなく 30 日以上更新がなければ「終了候補」。期限が近ければ終了候補にしない', () => {
    const old = { ...base, created_at: daysAgo(60), updated_at: daysAgo(31) }
    expect(classifyItem(old, NOW).category).toBe('終了候補')
    expect(classifyItem({ ...old, deadline: due('2026-11-10') }, NOW).category).toBe('不明')
    expect(classifyItem(base, NOW).category).toBe('不明')
  })
  it('14 日以上の更新なしは長期停止。新規と今週の更新を区別する', () => {
    expect(classifyItem({ ...base, body: '承認待ち', updated_at: daysAgo(14) }, NOW).stale).toBe(true)
    expect(classifyItem({ ...base, created_at: daysAgo(2), updated_at: daysAgo(1) }, NOW)).toMatchObject({ isNew: true, changed: false })
    expect(classifyItem({ ...base, updated_at: daysAgo(2) }, NOW)).toMatchObject({ isNew: false, changed: true })
  })
  it('期限の表示: 不明・超過・残り日数・読めない', () => {
    expect(classifyItem(base, NOW).due.text).toBe('期限不明')
    expect(classifyItem({ ...base, deadline: due('2026-11-07') }, NOW).due.text).toContain('期限超過 2 日')
    expect(classifyItem({ ...base, deadline: due('2026-11-12') }, NOW).due.text).toContain('あと 3 日')
    expect(classifyItem({ ...base, deadline: { invalid: true, source: '本文' } }, NOW).due.text).toContain('読めない')
  })
})

describe('buildInventory', () => {
  it('PR が参照する同じリポジトリの Issue だけを PR にまとめる', () => {
    const inv = buildInventory(
      [
        { ...base, repo: 'o/site', number: 5, url: 'u5', body: 'Refs #4\n承認待ち' },
        { ...base, repo: 'o/site', number: 4, kind: 'issue' as const, url: 'u4', title: '案件' },
        { ...base, repo: 'o/other', number: 4, kind: 'issue' as const, url: 'x4', title: '別' },
      ],
      NOW,
    )
    expect(inv.find((i) => i.repo === 'o/site' && i.number === 4)?.pairedPr).toBe(5)
    expect(inv.find((i) => i.repo === 'o/other')?.pairedPr).toBeNull()
  })
  it('自分の期限を持つ Issue はまとめず、単独で緊急として出す', () => {
    const inv = buildInventory(
      [
        { ...base, repo: 'o/site', number: 5, url: 'u5', body: 'Refs #4\n承認待ち' },
        { ...base, repo: 'o/site', number: 4, kind: 'issue' as const, url: 'u4', title: '案件', deadline: due('2026-11-11') },
      ],
      NOW,
    )
    expect(inv.find((i) => i.number === 4)?.pairedPr).toBeNull()
    expect(selectDecisions(inv).urgent.map((i) => i.number)).toEqual([4])
  })
  it('PR が保留中でも、再確認日が来た Issue は単独で判断事項に出す（Codex の指摘の再現）', () => {
    const inv = buildInventory(
      [
        { ...base, repo: 'o/r', number: 1, url: 'u1', body: 'Refs #2', hold: parseHold([holdComment('PR 側', '2026-12-01')]) },
        { ...base, repo: 'o/r', number: 2, kind: 'issue' as const, url: 'u2', title: 'Issue 側', hold: parseHold([holdComment('Issue 側', '2026-11-09')]) },
      ],
      NOW,
    )
    const md = renderReport(inv, NOW, { repos: ['o/r'], notion: 'ok' })
    expect(md).toContain('要判断 1・保留中 1')
    expect(selectDecisions(inv).others.map((i) => i.number)).toEqual([2])
  })
  it('記録のない Issue でも、自分が要判断で PR が要判断でなければ単独で出す', () => {
    const inv = buildInventory(
      [
        { ...base, repo: 'o/r', number: 1, url: 'u1', body: 'Refs #2' },
        { ...base, repo: 'o/r', number: 2, kind: 'issue' as const, url: 'u2', title: 'デザイン承認待ち' },
      ],
      NOW,
    )
    expect(inv.find((i) => i.number === 2)?.pairedPr).toBeNull()
  })
  it('別のリポジトリの Issue の URL を参照する PR は、同じ番号の Issue をまとめない', () => {
    const inv = buildInventory(
      [
        { ...base, repo: 'o/site', number: 5, url: 'u5', body: 'https://github.com/o/other/issues/4' },
        { ...base, repo: 'o/site', number: 4, kind: 'issue' as const, url: 'u4', title: '承認待ちの Issue' },
      ],
      NOW,
    )
    expect(inv.find((i) => i.number === 4)?.pairedPr).toBeNull()
  })
})

describe('selectDecisions', () => {
  const mk = (n: number, extra: object) => ({ ...base, repo: 'o/r', number: n, url: `u${n}`, body: '承認待ち', ...extra })
  it('期限超過・期限間近は、更新が新しくても先頭に並ぶ', () => {
    const inv = buildInventory(
      [mk(1, { updated_at: daysAgo(25) }), mk(2, { updated_at: daysAgo(0), created_at: daysAgo(1), deadline: due('2026-11-11') }), mk(3, { deadline: due('2026-11-05') })],
      NOW,
    )
    const { urgent, others } = selectDecisions(inv)
    expect(urgent.map((i) => i.number)).toEqual([3, 2])
    expect(others.map((i) => i.number)).toEqual([1])
  })
  it('緊急が 6 件以上なら上限を超えてもすべて出し、緊急でないものは補わない', () => {
    const inv = buildInventory(
      [...Array.from({ length: 7 }, (_, i) => mk(i + 1, { deadline: due('2026-11-12') })), mk(20, {})],
      NOW,
    )
    const { urgent, others, omitted } = selectDecisions(inv)
    expect(urgent).toHaveLength(7)
    expect(urgent.length).toBeGreaterThan(MAX_DECISIONS)
    expect(others).toHaveLength(0)
    expect(omitted).toBe(1)
  })
  it('緊急がなければ要判断 → 不明 → 終了候補の順で 5 件まで。保留中は入れない', () => {
    const inv = buildInventory(
      [
        ...Array.from({ length: 4 }, (_, i) => mk(i + 1, {})),
        mk(10, { body: '' }),
        mk(11, { title: '[TEST] x', body: '' }),
        mk(12, { hold: parseHold([holdComment('理由', '2026-12-01')]) }),
      ],
      NOW,
    )
    const { urgent, others, omitted } = selectDecisions(inv)
    expect(urgent).toHaveLength(0)
    expect(others.map((i) => i.number)).toEqual([1, 2, 3, 4, 10])
    expect(omitted).toBe(1)
  })
})

describe('renderReport', () => {
  const inv = buildInventory(
    [
      { ...base, repo: 'o/site', number: 5, url: 'u5', body: 'Refs #4\n承認待ち', created_at: daysAgo(2), updated_at: daysAgo(1) },
      { ...base, repo: 'o/site', number: 4, kind: 'issue' as const, url: 'u4', title: '案件の Issue' },
      { ...base, repo: 'o/site', number: 9, url: 'u9', hold: parseHold([holdComment('先方の回答待ち', '2026-12-01')]) },
    ],
    NOW,
  )
  it('すべて取得でき Notion も照合済みなら「不完全」と書かない', () => {
    const md = renderReport(inv, NOW, { repos: ['o/site'], failed: [], notion: 'ok' })
    expect(md).toContain('# 週次タスク棚卸し 2026-11-09\n')
    expect(md).not.toContain('不完全')
    expect(md).toContain('1/1 リポジトリを取得')
    expect(md).toContain('要判断 1・保留中 1・終了候補 0・不明 0')
    expect(md).toContain('先方の回答待ち')
    expect(md).not.toContain('案件の Issue')
  })
  it('取得に失敗したリポジトリがあれば、冒頭で不完全と明示し、件数を「取得できた範囲」と書く', () => {
    const md = renderReport(inv, NOW, { repos: ['o/site', 'o/x'], failed: ['o/x（HTTP 403）'], notion: 'ok' })
    expect(md).toContain('# 週次タスク棚卸し 2026-11-09（不完全）')
    expect(md).toContain('完全な一覧ではない')
    expect(md).toContain('1/2 リポジトリを取得（失敗: o/x（HTTP 403））')
    expect(md).toContain('取得できた範囲で 開いている')
  })
  it('Notion を照合していなければ不完全（既定でも不完全）', () => {
    expect(renderReport(inv, NOW, { repos: ['o/site'], failed: [], notion: '未照合（接続できない）' })).toContain('Notion 未照合（接続できない）')
    expect(renderReport(inv, NOW)).toContain('（不完全）')
  })
  it('空なら判断事項も一覧も「なし」', () => {
    const md = renderReport([], NOW, { repos: ['o/site'], notion: 'ok' })
    expect(md).toContain('緊急 0 件')
    expect(md).toContain('## 要判断（0）\n- なし')
  })
})

describe('planRecord（保留・期限の記録の追記）', () => {
  const today = '2026-11-09'
  it('最新の記録の id を --expect-latest に要求する', () => {
    expect(planRecord([], 'hold', { reason: 'r', recheck: '2026-12-01' }, { today })).toMatchObject({ action: 'error', latestId: 'none' })
  })
  it('記録がなく expectLatest=none なら追記の本文を作る', () => {
    const p = planRecord([], 'hold', { reason: '印刷担当の回答待ち', recheck: '2026-11-20' }, { expectLatest: 'none', today })
    expect(p.action).toBe('write')
    expect(p.body).toContain(HOLD_MARK)
    expect(parseHold([{ id: 1, body: p.body, created_at: daysAgo(0) }])).toMatchObject({ valid: true, recheck: '2026-11-20' })
  })
  it('同じ内容が最新にあれば skip（重複を作らない）', () => {
    const c = [holdComment('印刷担当の回答待ち', '2026-11-20', daysAgo(1), 7)]
    expect(planRecord(c, 'hold', { reason: '印刷担当の回答待ち', recheck: '2026-11-20' }, { expectLatest: 7, today }).action).toBe('skip')
  })
  it('指示の時点から最新の記録が変わっていれば conflict（古い記録を前提に上書きしない）', () => {
    const c = [holdComment('A', '2026-11-20', daysAgo(3), 7), holdComment('B', '2026-11-25', daysAgo(1), 8)]
    expect(planRecord(c, 'hold', { reason: 'C', recheck: '2026-11-30' }, { expectLatest: 7, today })).toMatchObject({ action: 'conflict', latestId: 8 })
  })
  it('入力の誤り（空の理由・日付の形式・今日以前・改行・根拠のない期限）は error', () => {
    expect(planRecord([], 'hold', { reason: '', recheck: '2026-12-01' }, { expectLatest: 'none', today }).action).toBe('error')
    expect(planRecord([], 'hold', { reason: 'r', recheck: '12/1' }, { expectLatest: 'none', today }).action).toBe('error')
    expect(planRecord([], 'hold', { reason: 'r', recheck: '2026-11-09' }, { expectLatest: 'none', today }).action).toBe('error')
    expect(planRecord([], 'hold', { reason: 'a\n再確認日: 2027-01-01', recheck: '2026-12-01' }, { expectLatest: 'none', today }).action).toBe('error')
    expect(planRecord([], 'deadline', { date: '2026-11-12', basis: '' }, { expectLatest: 'none', today }).action).toBe('error')
    expect(planRecord([], 'other', {}, { expectLatest: 'none', today }).action).toBe('error')
  })
  it('解除と期限の記録も作れる', () => {
    const rel = planRecord([holdComment('A', '2026-11-20', daysAgo(1), 7)], 'hold', { recheck: '解除' }, { expectLatest: 7, today })
    expect(rel.body).toContain('再確認日: 解除')
    const d = planRecord([], 'deadline', { date: '2026-11-12', basis: '印刷の入稿締切（人間の指示）' }, { expectLatest: 'none', today })
    expect(parseDeadline({ comments: [{ id: 1, body: d.body, created_at: daysAgo(0) }] })).toMatchObject({ date: '2026-11-12' })
  })
})

describe('推定の期限・影響・PR のない案件・Notion との照合', () => {
  const TABLE = [
    '| プロジェクト | 現在地 |',
    '| 催し A（2026/11/20〜22） | 状態キー: studio PR なし（ブランチ claude/a） / abc1234 / 承認待ち） |',
    '| 備品 A | 状態キー: studio PR #46 / abc1235 / 承認待ち（最終成果物）） |',
    '| サイト | 状態キー: site PR #1 / a1 / 承認待ち）（状態キー: site PR #2 / a2 / マージ完了） |',
    '| 報告書 | 状態キー: reports PR #6 / a3 / 承認待ち（提出承認）） |',
    '| 商品の検討 | 状態キー: 検討 Version 5 / 試作 v0.1 / 試用待ち） |',
  ].join('\n')
  const readme = { ...base, repo: 'o/web', number: 13, url: 'u13', title: 'README の 2 行を直す', body: '承認待ち', created_at: daysAgo(71), updated_at: daysAgo(71) }
  const goods = { ...base, repo: 'o/studio', number: 46, url: 'u46', title: '備品 A', body: '承認待ち', created_at: daysAgo(1), updated_at: daysAgo(0) }
  const rows = parseNotionRows(TABLE)
  const run = (assess: Parameters<typeof applyAssessments>[1], extra: object[] = []) =>
    buildInventory(applyAssessments([readme, goods, ...casesFromNotion(rows, 'o'), ...(extra as (typeof goods)[])], assess, NOW), NOW)
  const ASSESS = [
    { ref: 'studio#46', impact: '高', why: '催し A で使う', due: { date: '2026-11-19', basis: '催し A の会期初日の前日' } },
    { ref: 'web#13', impact: '低', why: '説明文だけ' },
  ]

  it('年つきの会期だけを読み、初日の前日を推定の期限にする。会期が終わっていれば出さない', () => {
    expect(parsePeriod('催し（2026/11/20〜22）')).toEqual({ start: '2026-11-20', end: '2026-11-22' })
    expect(parsePeriod('催し（2026-11-29〜12-02）')).toEqual({ start: '2026-11-29', end: '2026-12-02' })
    expect(parsePeriod('催し 11/20〜22')).toBeNull()
    expect(parsePeriod('2027-01-04〜2027-01-06')).toEqual({ start: '2027-01-04', end: '2027-01-06' })
    expect(parsePeriod('2026年12月30日〜2027年1月2日')).toEqual({ start: '2026-12-30', end: '2027-01-02' })
    expect(parsePeriod('2027-01-04〜2027')).toBeNull()
    expect(parsePeriod('2026/12/30〜1/2')).toBeNull() // 終わりの年がなければ補わない
    expect(estimateDeadline(parsePeriod('2026/11/20〜22'), NOW)).toMatchObject({ date: '2026-11-19', estimated: true })
    expect(estimateDeadline(parsePeriod('2026/11/1〜3'), NOW)).toBeNull()
  })
  it('PR のない案件と、期限の近い備品が、71 日前の説明文の修正より上に出る', () => {
    const { urgent, others } = selectDecisions(run(ASSESS))
    expect(urgent.map((i) => i.title).sort()).toEqual(['催し A（2026/11/20〜22）', '備品 A'].sort())
    expect(others.map((i) => i.number)).not.toContain(13)
  })
  it('評価がなくても、会期のある案件は緊急に出し、期限不明・未評価の件数を警告する', () => {
    const md = renderReport(run([]), NOW, { repos: ['o/web'], notion: 'ok' })
    expect(md).toContain('推定期限 2026-11-19（あと 10 日・根拠: 会期初日 2026-11-20 の前日）')
    expect(md).toMatch(/期限不明 \d+ 件・影響が未評価 \d+ 件。この中に緊急の案件がないとは言えない/)
  })
  it('明示の期限は推定で変えない。根拠のない推定・理由のない影響は使わない', () => {
    const [a] = applyAssessments([{ ...goods, deadline: due('2026-12-20') }], ASSESS, NOW)
    expect(a.deadline).toEqual(due('2026-12-20'))
    const [b] = applyAssessments([goods], [{ ref: 'studio#46', impact: '高', due: { date: '2026-11-19' } }], NOW)
    expect(b).toMatchObject({ deadline: null, impact: '不明' })
  })
  it('保留中は推定の期限で呼び戻さず、保留中の PR に含まれる Issue も再通知しない', () => {
    const held = { ...base, repo: 'o/studio', number: 50, url: 'u50', body: 'Refs #51', hold: parseHold([holdComment('人間の判断', '2026-12-01')]) }
    const issue = { ...base, repo: 'o/studio', number: 51, kind: 'issue' as const, url: 'u51', title: '承認待ちの Issue' }
    const inv = run([{ ref: 'studio#50', impact: '高', why: 'x', due: { date: '2026-11-10', basis: 'y' } }], [held, issue])
    expect(inv.filter((i) => i.category === '保留中').map((i) => i.number)).toEqual([50, 51])
    const { urgent, others } = selectDecisions(inv)
    expect([...urgent, ...others].map((i) => i.number)).not.toContain(50)
    expect([...urgent, ...others].map((i) => i.number)).not.toContain(51)
  })
  it('PR にひもづかない状態キーも案件として拾う', () => {
    expect(casesFromNotion(rows, 'o').map((c) => c.title)).toEqual(['催し A（2026/11/20〜22）', '商品の検討'])
  })
  it('表と GitHub の食い違いを出す。提出待ちは古い行に数えない', () => {
    const r = reconcileNotion(rows, [readme, goods], ['o/site', 'o/web', 'o/studio', 'o/reports'])
    expect(r.stale.map((k) => k.ref)).toEqual(['site#1'])
    expect(r.missing).toEqual(['web#13'])
    expect(renderReport(run([]), NOW, { repos: ['o/web'], notion: 'ok', reconcile: r })).toContain('古い: site#1（表は「承認待ち」だが、開いていない）')
  })
  it('待ち先を分け、本人の判断が要るものだけを判断事項に入れる', () => {
    expect(['承認待ち（最終成果物）', '実行待ち（記録のマージだけ）', '先方待ち', '確認待ち', 'AI待ち', '保留', '完了', '終了（目的消失）', '進行中'].map(waitOf)).toEqual(['判断', '実行', '先方', '確認', 'AI', '保留', '完了', '完了', null])
    const mk = (n: number) => ({ ...goods, number: n, url: `u${n}`, title: `案件${n}` })
    const table = [1, 2, 3, 4].map((n) => `| 案件${n} | 状態キー: studio PR #${n} / a${n} / ${['判断待ち', '実行待ち', '先方待ち', '確認待ち'][n - 1]}） |`).join('\n')
    const inv = buildInventory(applyAssessments([1, 2, 3, 4].map(mk), [], NOW, parseNotionRows(table)), NOW)
    const { urgent, others } = selectDecisions(inv)
    expect([...urgent, ...others].map((i) => i.number)).toEqual([1])
    const md = renderReport(inv, NOW, { repos: ['o/studio'], notion: 'ok' })
    expect(md).toMatch(/## あなたの操作だけが残るもの\n- .*案件2/)
    expect(md).toMatch(/## まとめて確認.*\n1\. .*案件4/)
    expect(md).toContain('## 待つだけのもの（先方 1・AI 0）')
  })
  it('会期が終わっても完了の記録がない案件は、判断ではなく「まとめて確認」に回す', () => {
    const ended = parseNotionRows('| 催し B（2026/11/1〜3） | 状態キー: studio PR なし（ブランチ claude/b） / b1 / 承認待ち） |')
    const inv = buildInventory(applyAssessments(casesFromNotion(ended, 'o'), [], NOW, ended), NOW)
    expect(inv[0].wait).toBe('確認')
    const used = applyAssessments([goods], [{ ref: 'studio#46', impact: '高', why: 'x', period: '2026-11-01〜03（催し B）' }], NOW)
    expect(used[0]).toMatchObject({ wait: '確認', deadline: null })
    expect(selectDecisions(inv)).toMatchObject({ urgent: [], others: [] })
  })
})

describe('事実確認を二度聞かない', () => {
  const at = (d: string) => new Date(`${d}T00:00:00Z`)
  const pr = (n: number) => ({ ...base, repo: 'o/studio', number: n, url: `u${n}`, title: `備品${n}`, body: '承認待ち' })
  const assess = [1, 2, 3].map((n) => ({ ref: `studio#${n}`, impact: '高', why: 'x', period: '2026-11-01〜03（催し）' }))
  const table = (states: string[]) => states.map((s, i) => `| 備品${i + 1} | 状態キー: studio PR #${i + 1} / a${i + 1} / ${s}） |`).join('\n')
  // 毎回まっさらな状態から、表の文面だけを渡す（別のセッションで実行したのと同じ条件）
  const report = (states: string[], now: Date, open = [1, 2, 3], notion = 'ok') => {
    const rows = parseNotionRows(table(states))
    return renderReport(buildInventory(applyAssessments(open.map(pr), assess, now, rows), now), now, { repos: ['o/studio'], notion })
  }
  const asked = (md: string) => [...md.split('## まとめて確認')[1].split('\n## ')[0].matchAll(/^\d+\. .*(備品\d)/gm)].map((m) => m[1])

  it('初回は聞き、質問済みと書かれた翌週は、別のセッションでも・返事がなくても聞かない', () => {
    expect(asked(report(['承認待ち', '承認待ち', '承認待ち'], at('2026-11-09')))).toEqual(['備品1', '備品2', '備品3'])
    const next = report(Array(3).fill('確認待ち（質問済み 2026-11-09）'), at('2026-11-16'))
    expect(asked(next)).toEqual([])
    expect(next).toContain('回答待ち（質問済み。聞き直さない） 3 件')
    expect(next).toContain('緊急 0 件はすべて表示・ほか 0 件')
  })
  it('PR のない Issue にも質問済みを記録でき、開いている間は「古い行」にも「行なし」にも数えない', () => {
    const rows = parseNotionRows('| 催し後の Issue | 状態キー: studio Issue #9 / - / 確認待ち（質問済み 2026-11-09）） |')
    const it9 = { ...pr(9), kind: 'issue' as const }
    const inv = buildInventory(applyAssessments([it9], [{ ref: 'studio#9', impact: '中', why: 'x', period: '2026-11-01〜03' }], at('2026-11-16'), rows), at('2026-11-16'))
    expect(inv[0]).toMatchObject({ wait: '確認', asked: true })
    expect(reconcileNotion(rows, [it9], ['o/studio'])).toEqual({ stale: [], missing: [], unknown: [] })
  })
  it('一部だけ答えたとき、答えた案件は次の節目へ進み、残りは回答待ちのまま。どちらも聞き直さない', () => {
    const md = report(['実行待ち（確認済み 2026-11-10・業務は完了）', '確認待ち（質問済み 2026-11-09）', '承認待ち'], at('2026-11-16'))
    expect(asked(md)).toEqual(['備品3'])
    expect(md).toMatch(/## あなたの操作だけが残るもの\n- .*備品1/)
    expect(md).toMatch(/聞き直さない） 1 件: .*備品2/)
  })
  it('GitHub と Notion に反映した後は、PR が開いていても閉じていても聞かない', () => {
    const states = ['完了', '終了（目的消失）', '完了']
    for (const open of [[1, 2, 3], [3]]) {
      const md = report(states, at('2026-11-16'), open)
      expect(asked(md)).toEqual([])
      expect(md).toContain('緊急 0 件はすべて表示・ほか 0 件')
    }
  })
  it('Notion を読めない回は、質問済みか分からないので聞かず、件数だけを出す', () => {
    const md = report([], at('2026-11-16'), [1, 2, 3], '未照合（接続できない）')
    expect(asked(md)).toEqual([])
    expect(md).toContain('質問済みか分からないため、今回は聞かない 3 件')
  })
})

describe('保留の再確認日（Notion が「保留」のまま）', () => {
  const HELD = parseNotionRows('| 案件H | 状態キー: r PR #1 / a1 / 保留） |')
  const pr = (extra: object = {}) => ({ ...base, repo: 'o/r', number: 1, url: 'u1', title: '案件H', body: 'Refs #2', hold: parseHold([holdComment('本人の判断', '2026-11-20')]), ...extra })
  const issue = (extra: object = {}) => ({ ...base, repo: 'o/r', number: 2, kind: 'issue' as const, url: 'u2', title: '承認待ちの Issue', ...extra })
  const decide = (date: string, items: Parameters<typeof applyAssessments>[0]) => {
    const now = new Date(`${date}T00:00:00Z`)
    const { urgent, others } = selectDecisions(buildInventory(applyAssessments(items, [], now, HELD), now))
    return [...urgent, ...others].map((i) => i.number)
  }
  it('前日は出さず、当日と翌日は判断事項に出す。関連する Issue は PR にまとまる', () => {
    expect(decide('2026-11-19', [pr(), issue()])).toEqual([])
    expect(decide('2026-11-20', [pr(), issue()])).toEqual([1])
    expect(decide('2026-11-21', [pr(), issue()])).toEqual([1])
  })
  it('再確認日が来た保留は、影響が「低」でも、ほかの候補が 5 件を超えても出す', () => {
    const now = new Date('2026-11-20T00:00:00Z')
    const others = Array.from({ length: 8 }, (_, i) => ({ ...base, repo: 'o/r', number: 10 + i, url: `u${i}`, body: '承認待ち' }))
    const inv = buildInventory(applyAssessments([...others, pr()], [{ ref: 'r#1', impact: '低', why: '記録だけ' }], now, HELD), now)
    expect(selectDecisions(inv).others[0].number).toBe(1)
  })
  it('日本時間の日付で切り替わる', () => {
    const inv = (iso: string) => buildInventory(applyAssessments([pr()], [], new Date(iso), HELD), new Date(iso))[0].category
    expect(inv('2026-11-19T14:59:00Z')).toBe('保留中')
    expect(inv('2026-11-19T15:00:00Z')).toBe('要判断')
  })
  it('明示の期限が 7 日以内になれば保留の途中でも出す。8 日前はまだ出さない', () => {
    const held = pr({ hold: parseHold([holdComment('本人の判断', '2026-12-31')]), deadline: due('2026-11-24') })
    expect(decide('2026-11-16', [held])).toEqual([])
    expect(decide('2026-11-17', [held])).toEqual([1])
  })
  it('Issue だけに近い期限があれば、PR が保留中でも Issue を単独で出す', () => {
    expect(decide('2026-11-10', [pr(), issue({ deadline: due('2026-11-12') })])).toEqual([2])
    // 会期が終わった Issue も、自分の節目がなければ PR の保留に従う（Codex の指摘の再現）
    const now = new Date('2026-11-10T00:00:00Z')
    const past = buildInventory(applyAssessments([pr(), issue({ title: '催し（2026/11/1〜3）の承認待ち' })], [], now, HELD), now)
    expect(past[1].category).toBe('保留中')
    expect(renderReport(past, now, { repos: ['o/r'], notion: 'ok' })).toContain('返事がなくても次の作業は止まらない）\n- なし')
    // 推定の期限では、PR も Issue も保留から呼び戻さない
    expect(decide('2026-11-10', [pr(), issue({ title: '催し（2026/11/20〜22）の承認待ち' })])).toEqual([])
  })
  it('同じ Issue を動いている PR も参照していれば、保留に隠さない（並び順によらない）', () => {
    const live = { ...base, repo: 'o/r', number: 3, url: 'u3', body: 'Refs #2\n承認待ち' }
    for (const items of [[pr(), live, issue()], [live, pr(), issue()]]) {
      const inv = buildInventory(items, NOW)
      expect(inv.find((i) => i.number === 2)).toMatchObject({ pairedPr: 3, category: '要判断' })
    }
  })
  it('再確認日の記録がない「保留」は、日付が決まるまで判断事項に残す', () => {
    expect(decide('2026-11-10', [pr({ hold: null })])).toEqual([1])
    expect(buildInventory(applyAssessments([pr({ hold: null })], [], NOW, HELD), NOW)[0].reasons.join()).toContain('再確認日の記録がない')
  })
  it('PR のない案件は、表の「保留（再確認 日付）」で同じように戻る', () => {
    const rows = parseNotionRows('| 案件N | 状態キー: 検討 / v1 / 保留（再確認 2026-11-20）） |')
    const cat = (d: string) => buildInventory(applyAssessments(casesFromNotion(rows, 'o'), [], new Date(`${d}T00:00:00Z`), rows), new Date(`${d}T00:00:00Z`))
    expect(cat('2026-11-19')[0].category).toBe('保留中')
    expect(selectDecisions(cat('2026-11-20')).others.map((i) => i.title)).toEqual(['案件N'])
  })
})

describe('緊急の基準と、取得できなかった情報の扱い', () => {
  it('明示は 7 日以内、推定は 14 日以内が緊急。手順書の数字もコードと同じ', () => {
    const urgent = (date: string, estimated: boolean) => deadlineStatus({ date, source: 'x', estimated }, NOW).urgent
    expect([urgent('2026-11-16', false), urgent('2026-11-17', false)]).toEqual([true, false])
    expect([urgent('2026-11-23', true), urgent('2026-11-24', true)]).toEqual([true, false])
    const skill = readFileSync('.claude/skills/inventory/SKILL.md', 'utf8')
    expect(skill).toContain(`明示の期限が ${DUE_SOON_DAYS} 日以内・推定の期限が ${ESTIMATED_SOON_DAYS} 日以内`)
    expect(skill).not.toMatch(/(?<!明示の|推定の)期限(?:まで|が) ?\d+ 日以内/)
  })
  it('先方待ちは一覧だけ。期限が迫れば、催促の判断として出す', () => {
    const rows = parseNotionRows('| 案件S | 状態キー: r PR #1 / a1 / 先方待ち） |')
    const run = (deadline: ReturnType<typeof due> | null) => buildInventory(applyAssessments([{ ...base, repo: 'o/r', number: 1, url: 'u1', deadline }], [], NOW, rows), NOW)
    expect(selectDecisions(run(null))).toMatchObject({ urgent: [], others: [] })
    expect(renderReport(run(null), NOW, { repos: ['o/r'], notion: 'ok' })).toContain('先方待ち: ')
    expect(selectDecisions(run(due('2026-11-12'))).urgent).toHaveLength(1)
  })
  it('取得できなかったリポジトリの PR は「古い行」にせず、確認できなかった PR として出す', () => {
    const rows = parseNotionRows('| 案件X | 状態キー: x PR #7 / a1 / 判断待ち） |\n| 案件Y | 状態キー: x PR #8 / a2 / 完了） |')
    const r = reconcileNotion(rows, [], ['o/site'])
    expect(r).toMatchObject({ stale: [], unknown: [{ ref: 'x#7' }] })
    const md = renderReport([], NOW, { repos: ['o/site', 'o/x'], failed: ['o/x（HTTP 403）'], notion: 'ok', reconcile: r })
    expect(md).toContain('開いているか確認できなかった PR（1）')
    expect(md).toContain('x#7: 案件X（表は「判断待ち」）')
  })
  it('Notion を読めなければ、PR のない案件が抜けている可能性を冒頭に書く', () => {
    expect(renderReport([], NOW, { repos: ['o/r'], notion: '未照合（接続できない）' })).toContain('ここにない案件が「ない」とは言えない')
  })
  it('括弧の中の「完了」で、残っている操作を隠さない', () => {
    expect(waitOf('実行待ち（印刷は完了・記録のマージだけ）')).toBe('実行')
    expect([waitOf('印刷完了待ち'), waitOf('未完了'), waitOf('マージ・公開完了（受信確認は未確認）')]).toEqual(['判断', null, '完了'])
  })
  it('会期が表の案件名にしかなくても、開いている PR・Issue の期限と会期後の確認に使う（Codex の指摘の再現）', () => {
    const table = '| 催し C（2026/11/20〜22） | 状態キー: studio PR #60 / a1 / 判断待ち） |\n| 催し D（2026/11/1〜3） | 状態キー: studio Issue #61 / - / 判断待ち） |'
    const items = [
      { ...base, repo: 'o/studio', number: 60, url: 'u60', title: '催し用の備品を追加' },
      { ...base, repo: 'o/studio', number: 61, kind: 'issue' as const, url: 'u61', title: '催しの後片付け' },
    ]
    const inv = buildInventory(applyAssessments(items, [], NOW, parseNotionRows(table)), NOW)
    expect(selectDecisions(inv).urgent.map((i) => i.number)).toEqual([60])
    expect(inv[0].due.text).toContain('推定期限 2026-11-19')
    expect(inv[1].wait).toBe('確認')
  })
  it('表が「完了」でも PR が開いていれば、食い違いとして出す', () => {
    const rows = parseNotionRows('| 備品 A | 状態キー: studio PR #46 / a1 / 完了） |')
    const reconcile = reconcileNotion(rows, [{ ...base, repo: 'o/studio', number: 46 }], ['o/studio'])
    expect(renderReport([], NOW, { repos: ['o/studio'], notion: 'ok', reconcile })).toContain('古い: studio#46（表は「完了」だが、まだ開いている）')
  })
  it('1 行に状態キーが複数あっても、括弧の有無によらず 1 つずつ読む（Codex の指摘の再現）', () => {
    const states = (line: string) => parseNotionRows(line)[0].keys.map((k) => [k.number, k.state])
    expect(states('| 案件 | 状態キー: r PR #1 / a1 / 判断待ち、状態キー: r PR #2 / a2 / 完了 |')).toEqual([[1, '判断待ち'], [2, '完了']])
    expect(states('| 案件 | ①（状態キー: r PR #1 / a1 / 実行待ち（記録だけ））②（状態キー: 検討 / v1 / 保留（再確認 2026-11-20）） |')).toEqual([[1, '実行待ち（記録だけ）'], [null, '保留（再確認 2026-11-20']])
  })
  it('まとめた Issue の影響が大きければ PR に引き継ぎ、影響「低」の PR と一緒に隠さない（Codex の指摘の再現）', () => {
    const items = [
      { ...base, repo: 'o/r', number: 1, url: 'u1', body: 'Refs #2\n承認待ち' },
      { ...base, repo: 'o/r', number: 2, kind: 'issue' as const, url: 'u2', title: '承認待ちの Issue' },
    ]
    const run = (issueImpact: string) => buildInventory(applyAssessments(items, [{ ref: 'r#1', impact: '低', why: '記録' }, { ref: 'r#2', impact: issueImpact, why: '来場者に影響' }], NOW), NOW)
    expect(selectDecisions(run('高')).others[0]).toMatchObject({ number: 1, impact: '高', why: '関連 Issue #2: 来場者に影響' })
    expect(selectDecisions(run('低')).others).toEqual([])
  })
  it('会期より後の期限がある判断待ちは、会期が終わっても判断事項に残す（Codex の指摘の再現）', () => {
    const run = (deadline: ReturnType<typeof due> | null, assessed = false) => {
      const item = { ...base, repo: 'o/r', number: 1, url: 'u1', title: '催し（2026/11/1〜3）の報告', body: '承認待ち', deadline }
      const a = assessed ? [{ ref: 'r#1', impact: '高', why: 'x', due: { date: '2026-11-10', basis: '提出の約束' } }] : []
      return buildInventory(applyAssessments([item], a, NOW, parseNotionRows('| 報告 | 状態キー: r PR #1 / a1 / 判断待ち） |')), NOW)
    }
    expect(selectDecisions(run(due('2026-11-10'))).urgent).toHaveLength(1)
    expect(selectDecisions(run(null, true)).urgent).toHaveLength(1)
    // 会期より前の期限（印刷の締め切りなど）は、催しが終われば事実の確認に回す
    expect(run(due('2026-10-30'))[0].wait).toBe('確認')
    expect(run(null)[0].wait).toBe('確認')
  })
  it('PR が閉じた後も業務が残る案件は残し、判断待ちのまま閉じた PR は古い行として出す（Codex の指摘の再現）', () => {
    const states = ['提出待ち', '実行待ち（印刷）', '先方待ち', '確認待ち（質問済み 2026-11-02）', '保留', '判断待ち', '完了']
    const rows = parseNotionRows(states.map((s, i) => `| 案件${i + 1} | 状態キー: reports PR #${i + 1} / a${i + 1} / ${s}） |`).join('\n'))
    const got = ['o/reports']
    const cases = casesFromNotion(rows, 'o', [], got)
    expect(cases.map((c) => c.number)).toEqual([1, 2, 3, 4, 5])
    expect(reconcileNotion(rows, [], got).stale.map((k) => k.ref)).toEqual(['reports#6'])
    const md = renderReport(buildInventory(applyAssessments(cases, [], NOW, rows), NOW), NOW, { repos: got, notion: 'ok' })
    expect(md).toContain('案件1（#1 は閉じたが業務が残る）')
    expect(md).toMatch(/## あなたの操作だけが残るもの\n- .*案件2/)
    // 開いている PR は二重に数えず、取得できなかったリポジトリの分は「確認できなかった PR」に任せる
    expect(casesFromNotion(rows, 'o', [{ ...base, repo: 'o/reports', number: 1 }], got).map((c) => c.number)).toEqual([2, 3, 4, 5])
    expect(casesFromNotion(rows, 'o', [], [])).toEqual([])
  })
  it('PR が実行待ち・保留中でも、判断待ちの節目を持つ Issue は単独で出す（Codex の指摘の再現）', () => {
    const run = (prState: string, issueKey: string, hold: ReturnType<typeof parseHold> = null) => {
      const rows = parseNotionRows(`| P | 状態キー: r PR #1 / a1 / ${prState}） |${issueKey ? `\n| I | 状態キー: r Issue #2 / - / ${issueKey}） |` : ''}`)
      const items = [
        { ...base, repo: 'o/r', number: 1, url: 'u1', body: 'Refs #2\n承認待ち', hold },
        { ...base, repo: 'o/r', number: 2, kind: 'issue' as const, url: 'u2', title: '承認待ちの Issue' },
      ]
      return selectDecisions(buildInventory(applyAssessments(items, [], NOW, rows), NOW)).others.map((i) => i.number)
    }
    expect(run('実行待ち', '判断待ち')).toEqual([2])
    expect(run('実行待ち', '')).toEqual([]) // 自分の節目がない Issue は PR に従う
    const held = parseHold([holdComment('本人の判断', '2026-12-01')])
    expect(run('保留', '判断待ち', held)).toEqual([2])
    expect(run('保留', '保留', held)).toEqual([])
  })
})

describe('進捗台帳がある PR は、本文の言葉より台帳で判断待ちを決める', () => {
  const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString()
  const ledger = (step: string, extra: Record<string, string> = {}) =>
    `<!-- ai-ledger:start -->\n| 項目 | 値 |\n|---|---|\n| 工程 | ${step} |\n${Object.entries({ 停止理由: 'なし', ...extra }).map(([k, v]) => `| ${k} | ${v} |`).join('\n')}\n<!-- ai-ledger:end -->`
  const pr = (body: string, extra: object = {}) => ({ ...base, repo: 'o/r', number: 1, url: 'u1', title: '一覧の表示を直す', created_at: ago(1), updated_at: ago(0), body, ...extra })
  const cat = (body: string, extra: object = {}) => classifyItem(pr(body, extra), NOW).category
  const decided = (body: string, extra: object = {}) => {
    const { urgent, others } = selectDecisions(buildInventory(applyAssessments([pr(body, extra)], [], NOW), NOW))
    return urgent.length + others.length
  }

  it.each([
    ['ケース1: 作業中・言葉なし', `一覧の表示を直す。\n\n${ledger('8/15 Codex 待ち')}`, '不明'],
    ['ケース2: 作業中・機能の説明に言葉がある', `判断待ちの一覧（受信箱）の表示を直す。\n\n${ledger('8/15 Codex 待ち')}`, '不明'],
    ['ケース3: 作業中・今後の予定に言葉がある', `実装が終わったら、最終承認を受ける予定。\n\n${ledger('6/15 検査')}`, '不明'],
    ['ケース4: 停止', `一覧の表示を直す。\n\n${ledger('15/15 停止（マージは人間）')}`, '要判断'],
    ['ケース5: 台帳なし', '承認待ち。', '要判断'],
    ['10/10 で最終承認待ち（「停止」と書かない）', ledger('10/10 最終承認待ち（報告書を提出）'), '要判断'],
    ['15/15 で最終承認待ち', ledger('15/15 最終承認待ちで停止（Draft のまま）'), '要判断'],
    ['CI 待ち', `マージ前に人間が判断すること\n${ledger('8/15 CI 待ち')}`, '不明'],
    ['プレビュー確認待ちは AI の番', ledger('13/15 プレビュー確認待ち'), '不明'],
    ['再レビュー待ち（人間の指示で継続）は AI の番', ledger('12/15 再レビュー待ち（4 回目。人間の指示で継続）', { 停止理由: 'なし（人間の指示で再開 2026-12-24）' }), '不明'],
    ['途中の工程での明示的な判断待ち', ledger('5/15 人間の判断待ち（配色）'), '要判断'],
    ['途中の工程で、代表の操作を待つ', ledger('6/15 代表の操作待ち（権限の追加）'), '要判断'],
    ['レビュー上限で停止', ledger('12/15 停止（レビュー上限）', { 停止理由: 'レビューと修正 commit の上限に達した' }), '要判断'],
    ['工程を更新せずに Codex だけ CAPPED', ledger('12/15 再レビュー待ち', { Codex: 'CAPPED（abc1234・5/5 回）' }), '要判断'],
    ['工程は作業中だが、停止理由がある（食い違い）', ledger('8/15 CI 待ち', { 停止理由: '技術的な問題で権限が必要' }), '要判断'],
    ['停止理由が「なし（最終承認待ち）」', ledger('14/15 後始末', { 停止理由: 'なし（最終承認待ち）' }), '要判断'],
    ['引き継ぎの記録は停止ではない', ledger('9/15 Codex 待ち', { 停止理由: '引き継ぎ（旧セッション https://example.com・2026-11-08）' }), '不明'],
  ])('%s', (_, body, expected) => {
    expect(cat(body)).toBe(expected)
    expect(decided(body)).toBe(expected === '要判断' ? 1 : 0) // 作業中は、件数にも判断事項にも入れない
  })

  it('作業中の案件は「待つだけのもの」に出し、本文の言葉を使わなかったことを理由に残す', () => {
    const inv = buildInventory(applyAssessments([pr(`承認待ち案件の表示を改善する\n${ledger('8/15 CI 待ち')}`)], [], NOW), NOW)
    expect(inv[0]).toMatchObject({ category: '不明', working: true, wait: 'AI', recommend: 'AI の作業が終わるまで待つ（判断は不要）' })
    expect(inv[0].reasons.join('／')).toContain('台帳が作業中のため判断待ちとみなさない')
    expect(renderReport(inv, NOW, { repos: ['o/r'], notion: 'ok' })).toContain('- AI待ち: [o/r PR #1]')
  })
  it('台帳が作業中のまま 1 日以上更新がなければ、AI が止まったとみなして出す', () => {
    const at = (hours: number) => ({ created_at: ago(40), updated_at: new Date(NOW.getTime() - hours * 3_600_000).toISOString() })
    expect(LEDGER_QUIET_DAYS).toBe(1)
    expect(cat(ledger('8/15 Codex 待ち'), at(23))).toBe('不明')
    const r = classifyItem(pr(ledger('8/15 Codex 待ち'), at(24)), NOW)
    expect(r).toMatchObject({ category: '要判断', working: false })
    expect(r.reasons[0]).toContain('AI が途中で止まった可能性')
    expect(cat(ledger('8/15 Codex 待ち'), at(24 * 35))).toBe('要判断')
  })
  it('更新日時が分からなければ、作業中と決めつけない', () => {
    expect(classifyItem({ ...pr(`承認待ち\n${ledger('8/15 CI 待ち')}`), created_at: undefined, updated_at: undefined }, NOW)).toMatchObject({ category: '要判断', working: false })
  })
  it('壊れた台帳・工程の読めない台帳は、これまでどおり本文の言葉で判定する', () => {
    const broken = '承認待ち\n<!-- ai-ledger:start -->\n| 工程 | 8/15 CI 待ち |'
    expect(readLedgerTurn(broken)?.turn).toBeNull()
    expect(cat(broken)).toBe('要判断')
    expect(cat(broken.replace('承認待ち', ''))).toBe('不明')
    expect(cat(`承認待ち\n${ledger('作業中')}`)).toBe('要判断')
    expect(classifyItem(pr(ledger('作業中')), NOW).reasons.join()).toContain('工程が読めない')
    expect(readLedgerTurn('本文だけ')).toBeNull()
  })
  it('作業中でも、迫った期限・表の判断待ちは隠さない', () => {
    const body = ledger('8/15 CI 待ち')
    expect(decided(body, { deadline: due('2026-11-08') })).toBe(1)
    expect(decided(body, { deadline: due('2026-11-12') })).toBe(1)
    const inv = buildInventory(applyAssessments([pr(body)], [], NOW, parseNotionRows('| 案件 | 状態キー: r PR #1 / a1 / 判断待ち） |')), NOW)
    expect(selectDecisions(inv).others).toHaveLength(1)
    // 判断事項に出すときは「判断は不要」と勧めない（Codex の指摘の再現）
    const soon = buildInventory(applyAssessments([pr(body, { deadline: due('2026-11-10') })], [], NOW), NOW)
    for (const e of [inv[0], soon[0], classifyItem(pr(body, { deadline: due('2026-11-10') }), NOW)]) expect(e.recommend).toContain('進め方を決める')
    expect(renderReport(soon, NOW, { repos: ['o/r'], notion: 'ok' })).not.toContain('判断は不要')
  })
  it('表が「AI待ち」のままでも、止まった PR・人の番の PR は判断事項に出す（Codex の指摘の再現）', () => {
    const run = (body: string, days: number) => {
      const rows = parseNotionRows('| 案件 | 状態キー: r PR #1 / a1 / AI待ち） |')
      const { urgent, others } = selectDecisions(buildInventory(applyAssessments([pr(body, { created_at: ago(9), updated_at: ago(days), deadline: parseDeadline({ body }) })], [], NOW, rows), NOW))
      return urgent.length + others.length
    }
    expect(run(ledger('8/15 CI 待ち'), 2)).toBe(1)
    expect(run(ledger('15/15 停止（承認待ち）'), 0)).toBe(1)
    expect(run(ledger('8/15 CI 待ち'), 0)).toBe(0)
    expect(run(`期限: 2026-11-12\n${ledger('8/15 CI 待ち')}`, 0)).toBe(1) // 期限が迫れば、AI待ちでも隠さない
    expect(run('承認待ち', 0)).toBe(0) // 台帳がなければ、これまでどおり表の待ち先に従う
  })
  it('保留・テスト用の判定は、台帳より先のまま', () => {
    const hold = (d: string) => ({ hold: parseHold([holdComment('本人の判断', d)]) })
    expect(cat(ledger('15/15 停止'), hold('2026-11-10'))).toBe('保留中')
    expect(cat(ledger('8/15 CI 待ち'), hold('2026-11-09'))).toBe('要判断')
    expect(cat(ledger('15/15 停止'), { title: '[TEST] 接続の確認' })).toBe('終了候補')
  })
  it('Issue の本文に台帳の書式があっても、Issue は本文の言葉で判定する', () => {
    expect(cat(`承認待ち\n${ledger('8/15 CI 待ち')}`, { kind: 'issue' })).toBe('要判断')
  })
  it('同じ案件が 2 回届いたら、更新の新しい 1 件だけにする', () => {
    const inv = buildInventory([pr('承認待ち', { updated_at: ago(3) }), pr(ledger('8/15 CI 待ち')), { ...pr('承認待ち'), number: 2, url: 'u2' }], NOW)
    expect(inv.map((i) => [i.number, i.category])).toEqual([[1, '不明'], [2, '要判断']])
  })
})

describe('閉じた案件の保留（PR #117 の既知の制約）', () => {
  const now = (d: string) => new Date(`${d}T00:00:00Z`)
  const rows = parseNotionRows('| 案件H | 状態キー: r PR #1 / a1 / 保留） |\n| 案件D | 状態キー: r PR #2 / a2 / 完了） |\n| 案件W | 状態キー: r PR #3 / a3 / 先方待ち） |\n| 案件X | 状態キー: x PR #4 / a4 / 保留） |')
  const run = (d: string, record: object | null) => {
    const closed = new Map(record ? [['r#1', record]] : [])
    return buildInventory(applyAssessments(casesFromNotion(rows, 'o', [], ['o/r'], closed), [], now(d), rows), now(d)).find((i) => i.number === 1)
  }
  const hold = { hold: parseHold([holdComment('本人の判断', '2026-12-01')]) }

  it('コメントを読みに行くのは、取得できたリポジトリの、表が「保留」で閉じている案件だけ', () => {
    expect(closedHoldKeys(rows, [], ['o/r'])).toEqual([{ repo: 'r', number: 1 }])
    expect(closedHoldKeys(rows, [{ ...base, repo: 'o/r', number: 1 }], ['o/r'])).toEqual([])
  })
  it('再確認日の前日までは保留中、当日に判断事項へ戻る', () => {
    expect(run('2026-11-30', hold)?.category).toBe('保留中')
    expect(run('2026-12-01', hold)?.category).toBe('要判断')
  })
  it('GitHub の記録がない・読めない・期限が迫ったときは、隠さない', () => {
    expect(run('2026-11-09', null)?.category).toBe('不明')
    const unreadable = { hold: { reason: null, recheck: null, valid: false, unreadable: true } }
    expect(run('2026-11-09', unreadable)?.reasons.join()).toContain('保留の記録を取得できなかった')
    expect(run('2026-11-09', { ...hold, deadline: due('2026-11-12') })?.category).toBe('要判断')
    expect(renderReport([], NOW, { repos: ['o/r'], unread: ['r#1（HTTP 502）'], notion: 'ok' })).toContain('不完全')
  })
  it('マージ済みでも承認の確認が残る案件は残し、残りがなければ完了とする', () => {
    expect([waitOf('マージ済み（最終成果物の承認の確認待ち）'), waitOf('マージ済み（承認待ち）'), waitOf('マージ済み')]).toEqual(['確認', '判断', '完了'])
    const merged = parseNotionRows('| 案件M | 状態キー: r PR #5 / a5 / マージ済み（承認待ち）） |\n| 案件N | 状態キー: r PR #6 / a6 / マージ済み） |')
    expect(casesFromNotion(merged, 'o', [], ['o/r']).map((c) => c.number)).toEqual([5])
    expect(reconcileNotion(merged, [], ['o/r']).stale).toEqual([])
  })
})
