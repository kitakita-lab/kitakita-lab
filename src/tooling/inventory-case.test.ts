import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { CASE_LABEL, readCard, renderLog, renderTable, type CaseComment, type Rows } from '../../scripts/lib/case.mjs'
import {
  CARD_CATEGORY, DEADLINE_MARK, HOLD_MARK, applyAssessments, buildInventory, casesFromNotion, isMain, parseDeadline, parseHold, parseNotionRows, reconcileNotion, renderReport, selectDecisions, type Item,
} from '../../scripts/lib/inventory.mjs'
import { LEDGER_END, LEDGER_START } from '../../scripts/lib/ledger.mjs'

/** 棚卸しが案件カードを読むときのテスト。名前はすべて架空。NOW は日本時間 2027-02-01 09:00 */
const NOW = new Date('2027-02-01T00:00:00Z')
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString()
const REPO = 'example-org/a'
const table: Rows = {
  識別名: '2027-02-sample-pop', '事業／プロジェクト': 'サンプル事業／春の催し', 担当業務: '制作', 節目: '進行中', 判断すること: 'なし', 次の工程: '原稿を作る',
  期限: '未定', 完成条件: '原稿が main に入る［記録で確認］', '関連 PR': 'なし', 成果物: 'なし', 再開先: 'https://claude.ai/code/session_x', 再開メモ: '案 A で進める', 版: '1',
}
const comment = (body: string, at = daysAgo(1), id = 1): CaseComment & { id: number; body: string; created_at: string; updated_at: string } => ({ id, body, created_at: at, updated_at: at, author_association: 'OWNER' })
const log = (rows: Partial<Rows>, at: string, id: number) => comment(renderLog({ rows: { ...table, ...rows } as Rows, session: '未取得', at, op: `t${id}` }), at, id)

const cardItem = (rows: Partial<Rows> = {}, extra: Partial<Item> & { comments?: ReturnType<typeof comment>[]; labels?: string[] } = {}): Item => {
  const { comments = [], labels = [CASE_LABEL], ...rest } = extra
  const body = rest.body ?? renderTable({ ...table, ...rows } as Rows)
  const repo = rest.repo ?? REPO
  const card = readCard({ body, labels, author_association: 'OWNER' }, comments, repo)
  return {
    repo, kind: 'issue', number: 1, title: '春の催しの POP', body, created_at: daysAgo(20), updated_at: daysAgo(1), author_association: 'OWNER',
    hold: parseHold(comments), deadline: parseDeadline({ body, comments, card }), card, ...rest,
  }
}
const pr = (number: number, body: string, extra: Partial<Item> = {}): Item => ({
  repo: REPO, kind: 'pr', number, title: `変更 ${number}`, body, created_at: daysAgo(5), updated_at: daysAgo(0), author_association: 'OWNER', deadline: parseDeadline({ body }), ...extra,
})
const ledger = (step: string, stop = 'なし') => `${LEDGER_START}\n| 項目 | 値 |\n|---|---|\n| 工程 | ${step} |\n| 停止理由 | ${stop} |\n${LEDGER_END}`
const human = ledger('15/15 最終承認待ちで停止')
const build = (items: Item[], options = {}) => buildInventory(applyAssessments(items, [], NOW), NOW, { fetched: [REPO], ...options })
const decide = (entries: Parameters<typeof selectDecisions>[0]) => {
  const { urgent, others } = selectDecisions(entries)
  return [...urgent, ...others]
}
const one = (item: Item, options = {}) => build([item], options)[0]

describe('調査時の main で確かめた誤動作の回帰テスト', () => {
  it('(1) 判断待ち以外の節目を「不明」にしない', () => {
    const wait = (phase: string) => {
      const r = one(cardItem({ 節目: phase, ...(phase === '判断待ち' ? { 判断すること: 'A か B か（推奨 A）' } : {}) }))
      return [r.category, r.wait]
    }
    expect(wait('進行中')).toEqual([CARD_CATEGORY, 'AI'])
    expect(wait('AI待ち')).toEqual([CARD_CATEGORY, 'AI'])
    expect(wait('先方待ち')).toEqual([CARD_CATEGORY, '先方'])
    expect(wait('実行待ち')).toEqual([CARD_CATEGORY, '実行'])
    expect(wait('確認待ち')).toEqual([CARD_CATEGORY, '確認'])
    expect(wait('保留（再確認 2027-03-01）')).toEqual(['保留中', '保留'])
    expect(wait('保留（再確認 2027-02-01）')).toEqual(['要判断', '保留'])
    expect(wait('判断待ち')).toEqual(['要判断', '判断'])
    expect(one(cardItem({ 節目: '判断待ち', 判断すること: 'A か B か（推奨 A）' })).reasons[0]).toContain('A か B か（推奨 A）')
  })
  it('(2) 完成条件や再開メモの言葉（最終承認・判断待ちなど）では、判断待ちにしない', () => {
    const r = one(cardItem({ 完成条件: '最終承認を受けて印刷する［人間の確認が必要］', 再開メモ: '判断待ち・承認待ち・保留の話をした' }))
    expect([r.category, r.wait]).toEqual([CARD_CATEGORY, 'AI'])
    expect(decide([r])).toEqual([])
  })
  it('(3) 期限は、記録のコメント → カードの行 → 本文 → マイルストーンの順。推定は推定として扱う', () => {
    expect(one(cardItem({ 期限: '2027-02-05（会期の前日）' })).due).toMatchObject({ state: 'soon', daysLeft: 4, urgent: true })
    const guess = one(cardItem({ 期限: '2027-02-12（推定・会期の前日）' }))
    expect(guess.deadline).toMatchObject({ estimated: true })
    expect(guess.due.text).toContain('推定')
    const body = `期限: 2027-05-05\n${renderTable({ ...table, 期限: '2027-04-04（会期）' })}`
    const record = comment(`${DEADLINE_MARK}\n期限: 2027-03-03\n根拠: 人間の指示`)
    const milestone = { due_on: '2027-06-06T00:00:00Z' }
    const card = readCard({ body, labels: [CASE_LABEL], author_association: 'OWNER' })
    expect(parseDeadline({ body, comments: [record], milestone, card })?.date).toBe('2027-03-03')
    expect(parseDeadline({ body, comments: [], milestone, card })?.date).toBe('2027-04-04')
    const undecided = readCard({ body: renderTable(table), labels: [CASE_LABEL], author_association: 'OWNER' })
    expect(parseDeadline({ body: '期限: 2027-05-05', comments: [], milestone, card: undecided })?.date).toBe('2027-05-05')
    expect(parseDeadline({ body: '', comments: [], milestone, card: undecided })?.date).toBe('2027-06-06')
  })
  it('(4) 長く動いていないカードを「終了候補」にしない', () => {
    for (const 節目 of ['先方待ち', '進行中', '確認待ち', '実行待ち']) {
      expect(one(cardItem({ 節目 }, { created_at: daysAgo(90), updated_at: daysAgo(60) })).category).not.toBe('終了候補')
    }
    expect(one(cardItem({ 節目: '先方待ち' }, { updated_at: daysAgo(60) })).reasons.join()).toContain('先方待ちが 60 日。催促するか')
  })
  it('(5) Refs 所有者/リポジトリ#番号 と「関連 PR」の両方で結び、1 件にする', () => {
    const a = build([cardItem(), pr(2, 'Refs example-org/a#1')])
    expect(a.filter(isMain).map((i) => i.number)).toEqual([1])
    expect(a.find((i) => i.number === 2)?.pairedCase).toBe('example-org/a#1')
    const b = build([cardItem({ '関連 PR': '#2、example-org/b#3' }), pr(2, ''), pr(3, '', { repo: 'example-org/b' })], { fetched: [REPO, 'example-org/b'] })
    expect(b.filter(isMain)).toHaveLength(1)
    expect(b.find((i) => i.number === 1)?.links?.map((l) => [l.ref, l.state])).toEqual([['example-org/a#2', 'open'], ['example-org/b#3', 'open']])
  })
  it('(6) 2 本の PR が同じカードを指し、片方だけが判断待ちでも、判断事項は 1 件', () => {
    const r = build([cardItem(), pr(2, `Refs #1\n${human}`), pr(3, `Refs #1\n${ledger('9/15 CI の確認')}`)])
    expect(r.filter(isMain)).toHaveLength(1)
    const decisions = decide(r)
    expect(decisions.map((d) => [d.kind, d.number])).toEqual([['issue', 1]])
    expect(decisions[0].reasons.join('／')).toContain('カードの節目が古い（「進行中」のまま）')
    expect(decisions[0].reasons.join('／')).toContain('example-org/a#2')
  })
})

describe('カードの読み方', () => {
  it('ラベルだけ・目印だけ・形の壊れたカードは、「カードが読めない」と出し、終了候補にも PR の下にも隠さない', () => {
    const broken = [
      cardItem({}, { number: 11, labels: [], updated_at: daysAgo(60), created_at: daysAgo(90) }),
      cardItem({}, { number: 12, body: '表なし' }),
      cardItem({ 節目: '作業中' }, { number: 13 }),
    ]
    const r = build([...broken, pr(2, 'Refs #13')])
    for (const n of [11, 12, 13]) {
      const it = r.find((i) => i.number === n)!
      expect(it.reasons[0]).toContain('案件カードが読めない')
      expect(it.category).not.toBe('終了候補')
      expect(isMain(it)).toBe(true)
    }
    expect(r.find((i) => i.number === 2)?.pairedCase).toBeUndefined()
    expect(renderReport(r, NOW, { repos: [REPO], notion: 'ok' })).toContain('カードが読めない: ')
  })
  it('本文が履歴より古ければ、履歴の内容で判定する', () => {
    const next = { 節目: '判断待ち', 判断すること: 'A か B か', 版: '2' }
    const r = one(cardItem({}, { comments: [log({}, daysAgo(3), 1), log(next, daysAgo(1), 2)] }))
    expect(r.category).toBe('要判断')
    expect(r.reasons.join()).toContain('履歴の内容を使った')
  })
  it('保留の記録のコメントは、カードの節目より優先する。期限が近ければ隠さない', () => {
    const hold = comment(`${HOLD_MARK}\n保留理由: 先方の都合\n再確認日: 2027-03-01`)
    expect(one(cardItem({ 節目: '判断待ち', 判断すること: 'x' }, { comments: [hold] })).category).toBe('保留中')
    expect(one(cardItem({ 期限: '2027-02-03（会期の前日）' }, { comments: [hold] })).category).toBe('要判断')
    const past = comment(`${HOLD_MARK}\n保留理由: 先方の都合\n再確認日: 2027-02-01`)
    expect(one(cardItem({ 節目: '保留（再確認 2027-03-01）' }, { comments: [past] })).category).toBe('要判断')
  })
  it('節目が保留なのに再確認日がなければ、判断事項に出す', () => {
    expect(one(cardItem({ 節目: '保留' })).category).toBe('要判断')
  })
})

describe('カードと PR の関係', () => {
  it('関連 PR がすべて閉じたら「PR は終了・残りの確認が必要」。完了とも判断待ちとも言わない', () => {
    const r = one(cardItem({ '関連 PR': '#2' }))
    expect(r).toMatchObject({ category: CARD_CATEGORY, prsClosed: true })
    expect(r.reasons).toContain('PR は終了・残りの確認が必要')
    expect(decide([r])).toEqual([])
  })
  it('判断待ちのカードは、PR がすべて閉じていても判断事項に残し、そのことを添える', () => {
    const r = one(cardItem({ 節目: '判断待ち', 判断すること: '次の案', '関連 PR': '#2' }))
    expect(r.category).toBe('要判断')
    expect(r.reasons).toContain('PR は終了・残りの確認が必要')
  })
  it('取得できなかったリポジトリの PR は「未取得」とし、閉じたとみなさない', () => {
    const r = build([cardItem({ '関連 PR': 'example-org/b#3' })])
    expect(r[0].links).toMatchObject([{ ref: 'example-org/b#3', state: 'unknown' }])
    expect(r[0].prsClosed).toBe(false)
    expect(renderReport(r, NOW, { repos: [REPO], notion: 'ok' })).toContain('example-org/b#3（未取得）')
  })
  it('外部の人の PR が Refs でカードを指しても、内訳にしない', () => {
    const r = build([cardItem(), pr(2, 'Refs #1', { author_association: 'NONE' })])
    expect(r.filter(isMain)).toHaveLength(2)
  })
  it('PR の台帳の 1 日の決まりは、カードがあっても効く', () => {
    const r = build([cardItem(), pr(2, `Refs #1\n${ledger('9/15 CI の確認')}`, { updated_at: daysAgo(2) })])
    expect(decide(r).map((d) => d.number)).toEqual([1])
  })
  it('進行中・AI待ちは、カードも PR も 3 日動かなければ知らせる。どちらかが動いていれば知らせない', () => {
    const quiet = cardItem({}, { updated_at: daysAgo(3) })
    expect(one(quiet)).toMatchObject({ category: '要判断' })
    expect(one(quiet).reasons.join()).toContain('3 日 記録が動いていない')
    expect(one(cardItem({}, { updated_at: daysAgo(2) })).category).toBe(CARD_CATEGORY)
    expect(build([quiet, pr(2, 'Refs #1')])[0].category).toBe(CARD_CATEGORY)
  })
  it('先方待ちは、その節目に入った日から 14 日を超えたら聞く（途中の更新では数え直さない）', () => {
    const asked = (n: number) => one(cardItem({ 節目: '先方待ち', 版: '2' }, { comments: [log({}, daysAgo(30), 1), log({ 節目: '先方待ち', 版: '2' }, daysAgo(n), 2)] })).category
    expect(asked(14)).toBe(CARD_CATEGORY)
    expect(asked(15)).toBe('要判断')
  })
  it('PR の明示の期限が早ければ、カードの期限より優先して急ぎに出す。確認待ちと、人間が決めた期限の記録があるときは使わない', () => {
    const urgent = pr(2, 'Refs #1\n期限: 2027-02-03')
    for (const 期限 of ['未定', '2027-04-01（会期の前日）', '2027-02-02（推定・会期の前日）']) {
      expect(build([cardItem({ 期限 }), urgent])[0].deadline).toMatchObject({ date: '2027-02-03', source: expect.stringContaining('PR #2') })
    }
    expect(decide(build([cardItem({ 期限: '2027-04-01（会期の前日）' }), urgent])).map((d) => d.number)).toEqual([1])
    expect(build([cardItem({ 期限: '2027-02-02（会期の前日）' }), urgent])[0].deadline?.date).toBe('2027-02-02')
    const record = comment(`${DEADLINE_MARK}\n期限: 2027-05-05\n根拠: 人間の指示`)
    expect(build([cardItem({}, { comments: [record] }), urgent])[0].deadline?.date).toBe('2027-05-05')
    expect(build([cardItem({ 節目: '確認待ち' }), urgent])[0]).toMatchObject({ deadline: null, due: { state: 'unknown' } })
  })
  it('普通の Issue がカードの内訳の PR にまとまっていて、カードより急ぐなら、隠さない', () => {
    const issue: Item = { ...pr(5, '判断待ち'), kind: 'issue', number: 5 }
    const r = build([cardItem(), pr(2, 'Refs #1、#5'), issue])
    expect(r.find((i) => i.number === 5)?.category).toBe('要判断')
    expect(isMain(r.find((i) => i.number === 5)!)).toBe(true)
  })
})

describe('カードのない PR（--case-repos）', () => {
  const items = [cardItem(), pr(2, 'Refs #1'), pr(3, '案件カード: なし（誤字）'), pr(4, '案件カード: なし'), pr(5, '参照なし'), pr(6, '参照なし', { repo: 'example-org/z' })]
  it('カードにも「なし（理由）」にも結び付かないものだけを、指定したリポジトリで数える', () => {
    const r = build(items, { fetched: [REPO, 'example-org/z'], caseRepos: [REPO] })
    expect(r.filter((i) => i.noCard).map((i) => i.number)).toEqual([4, 5])
    expect(renderReport(r, NOW, { repos: [REPO, 'example-org/z'], caseRepos: [REPO], notion: 'ok' })).toContain('案件カード 1 件・カードのない PR 2 件')
  })
  it('取得できなかったリポジトリがあれば、0 件とは書かない', () => {
    const text = renderReport([], NOW, { repos: [REPO], caseRepos: [REPO], failedRepos: [REPO], failed: [`${REPO}（HTTP 502）`], notion: 'ok' })
    expect(text).toContain('example-org/a は未取得')
    expect(text).toContain('0 件とは言えない')
  })
})

describe('確認待ち', () => {
  const at = (rows: Partial<Rows>, now: string, entered = '2027-01-10T00:00:00Z') => {
    const comments = [log({ 節目: '確認待ち', ...rows }, entered, 1)]
    const when = new Date(now)
    const r = buildInventory(applyAssessments([cardItem({ 節目: '確認待ち', ...rows }, { comments })], [], when), when, { fetched: [REPO] })
    const text = renderReport(r, when, { repos: [REPO], notion: '未照合（試験）' })
    return text.includes('回答待ち（案件カード') ? '回答待ち' : text.includes('まだ確認できない') ? 'まだ' : r[0].asked ? '?' : '聞く'
  }
  it('確認できる日を過ぎた最初の週だけ聞き、書き込みなしで聞き直さない', () => {
    const day = { 期限: '2027-01-20（催しの最終日）' }
    expect(at(day, '2027-01-20T00:00:00Z')).toBe('まだ')
    expect(at(day, '2027-01-21T00:00:00Z')).toBe('聞く')
    expect(at(day, '2027-01-27T00:00:00Z')).toBe('聞く')
    expect(at(day, '2027-01-28T00:00:00Z')).toBe('回答待ち')
  })
  it('確認待ちになったのが後なら、その日から 1 週間。日付がなければ、確認待ちになった日から', () => {
    expect(at({ 期限: '2027-01-20（催しの最終日）' }, '2027-02-03T00:00:00Z', '2027-02-01T00:00:00Z')).toBe('聞く')
    expect(at({}, '2027-01-12T00:00:00Z')).toBe('聞く')
    expect(at({}, '2027-01-20T00:00:00Z')).toBe('回答待ち')
  })
})

describe('Notion の表との照合', () => {
  const rows = parseNotionRows('| 案件A | 状態キー: a Issue #1 / - / 案件カード） |\n| 案件B | 状態キー: a PR #2 / abc / 先方待ち） |\n| 案件C | 状態キー: a PR #9 / def / 進行中） |')
  it('「案件カード」の行は、カードが開いていても閉じていても、案件にも食い違いにも数えない', () => {
    expect(reconcileNotion(rows, [cardItem()], [REPO]).stale.map((k) => k.ref)).not.toContain('a#1')
    expect(reconcileNotion(rows, [], [REPO]).stale.map((k) => k.ref)).not.toContain('a#1')
    expect(reconcileNotion(rows, [], []).unknown.map((k) => k.ref)).not.toContain('a#1')
    expect(casesFromNotion(rows, 'example-org', [], [REPO]).map((c) => c.number)).not.toContain(1)
  })
  it('カードに結ばれた PR は「行のない PR」にも案件にも出さず、食い違えばカードを正とする', () => {
    const items = [cardItem({ '関連 PR': '#2' }), pr(7, 'Refs #1')]
    const { missing, stale } = reconcileNotion(rows, items, [REPO])
    expect(missing).toEqual([])
    expect(stale.map((k) => k.ref)).toEqual(['a#9'])
    expect(casesFromNotion(rows, 'example-org', items, [REPO]).map((c) => c.number)).toEqual([])
    const old = parseNotionRows('| 案件A | 状態キー: a Issue #1 / - / 判断待ち） |')
    expect(buildInventory(applyAssessments([cardItem()], [], NOW, old), NOW, { fetched: [REPO] })[0]).toMatchObject({ category: CARD_CATEGORY, wait: 'AI' })
  })
})

describe('棚卸しのコマンド（模擬の gh）', () => {
  /** gh の代わりに、呼ばれた引数を記録して、決まった応答を返す */
  const run = (issues: object[], args: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), 'inventory-'))
    writeFileSync(join(dir, 'issues.json'), JSON.stringify(issues))
    writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs'); const a = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(join(dir, 'calls'))}, JSON.stringify(a) + '\\n')
if (a.some((x) => x.includes('example-org/down'))) { console.error('HTTP 502'); process.exit(1) }
console.log(a.at(-1).includes('/comments') ? '[]' : fs.readFileSync(${JSON.stringify(join(dir, 'issues.json'))}, 'utf8'))
`)
    chmodSync(join(dir, 'gh'), 0o755)
    const r = spawnSync(process.execPath, ['scripts/inventory.mjs', ...args, '--now', NOW.toISOString()], { encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } })
    let calls: string[][] = []
    try {
      calls = readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    } catch {
      // 通信の前に止まった
    }
    return { ...r, calls }
  }
  const raw = (n: number, body: string, extra = {}) => ({ number: n, title: `件名 ${n}`, body, labels: [], comments: 1, created_at: daysAgo(3), updated_at: daysAgo(0), html_url: `https://github.com/${REPO}/issues/${n}`, author_association: 'OWNER', milestone: null, ...extra })
  const issues = [raw(1, renderTable(table), { labels: [{ name: CASE_LABEL }] }), raw(2, 'Refs #1', { pull_request: {} }), raw(3, '参照なし', { pull_request: {} })]

  it('カードを読み、読み取りの通信だけを使う', () => {
    const r = run(issues, [REPO, '--case-repos', REPO, '--notion', '試験', '--json'])
    const out = JSON.parse(r.stdout)
    expect(out.caseRepos).toEqual([REPO])
    expect(out.inventory.find((i: Item) => i.number === 1)).toMatchObject({ kind: 'issue', category: CARD_CATEGORY, card: { ok: true, id: '2027-02-sample-pop' } })
    expect(out.inventory.filter((i: { noCard?: boolean }) => i.noCard).map((i: Item) => i.number)).toEqual([3])
    expect(r.calls.length).toBeGreaterThan(0)
    for (const call of r.calls) expect(call).toEqual(['api', expect.stringMatching(/^repos\/example-org\/a\/issues/)]) // -X も -f もない＝GET
  })
  it('--case-repos の値を対象のリポジトリに混ぜず、対象外・空なら止める', () => {
    expect(run(issues, [REPO, '--case-repos', 'example-org/other']).status).toBe(2)
    expect(run(issues, [REPO, '--case-repos']).status).toBe(2)
  })
  it('取得に失敗したリポジトリの PR は、未取得のまま', () => {
    const linked = [raw(1, renderTable({ ...table, '関連 PR': 'example-org/down#8' }), { labels: [{ name: CASE_LABEL }] })]
    const r = run(linked, [REPO, 'example-org/down', '--case-repos', `${REPO},example-org/down`, '--notion', '試験'])
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('example-org/down#8（未取得）')
    expect(r.stdout).toContain('example-org/down は未取得')
    expect(r.stdout).not.toContain('PR は終了・残りの確認が必要')
  })
  it('案件カードの判定の部品は、ほかのファイルを読み込まない（読み取り専用のアプリでもそのまま使う）', () => {
    expect(readFileSync('scripts/lib/case.mjs', 'utf8')).not.toMatch(/^import |\bimport\(/m)
    expect(execFileSync(process.execPath, ['--check', 'scripts/case.mjs'], { encoding: 'utf8' })).toBe('')
  })
})
