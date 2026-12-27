import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import {
  CASE_END, CASE_LABEL, CASE_START, FIELDS, PHASES, caseHistory, caseRefs, declaresNoCase, forbiddenIn, otherRepos, parseCardDeadline, parsePhase, parseTable, readCard, renderLog, renderTable, replaceTable, validateRows, type Rows,
} from '../../scripts/lib/case.mjs'
import { checkCases, closeCase, createCase, findCases, repairCase, updateCase } from '../../scripts/case.mjs'

/** 案件カード（scripts/lib/case.mjs・scripts/case.mjs）のテスト。公開リポジトリのため、名前はすべて架空。通信は模擬 */
const NOW = new Date('2027-02-01T00:00:00Z')
const REPO = 'example-org/a'
const ME = 'https://claude.ai/code/session_me'
const OTHER = 'https://claude.ai/code/session_other'
const base: Rows = {
  識別名: '2027-02-sample-pop', '事業／プロジェクト': 'サンプル事業／春の催し', 担当業務: '制作', 節目: '進行中', 判断すること: 'なし', 次の工程: '原稿を作る',
  期限: '2027-02-20（会期の前日）', 完成条件: '原稿が main に入る［記録で確認］', '関連 PR': 'なし', 成果物: 'なし', 再開先: ME, 再開メモ: '案 A で進める', 版: '1',
}
const INPUT: Rows = Object.fromEntries(Object.entries(base).filter(([k]) => !['版', '再開先'].includes(k)))

type Issue = { number: number; title: string; body: string; state: string; state_reason?: string; labels: { name: string }[]; author_association: string; pull_request?: object; html_url: string }
type Comment = { id: number; body: string; created_at: string; updated_at: string; author_association: string }
type Call = { method: string; path: string }

/** 模擬の GitHub。before に、通信の直前に割り込む処理（別のセッションの書き込み・失敗）を入れる */
class Fake {
  issues: Issue[] = []
  comments = new Map<number, Comment[]>()
  labels = [CASE_LABEL]
  private = true
  others: Record<string, { private: boolean }> = {}
  otherPrs: Record<string, string> = {}
  calls: Call[] = []
  before: (call: Call & { fields?: Record<string, unknown> }, nth: number) => 'fail' | 'lost' | 'denied' | void = () => {}
  private id = 100

  add(body: string, extra: Partial<Issue> = {}) {
    const number = this.issues.length + 1
    this.issues.push({ number, title: `件名 ${number}`, body, state: 'open', labels: [], author_association: 'OWNER', html_url: `https://github.com/${REPO}/issues/${number}`, ...extra })
    this.comments.set(number, [])
    return number
  }
  card(rows: Partial<Rows> = {}, { log = true } = {}) {
    const full = { ...base, ...rows } as Rows
    const n = this.add(renderTable(full), { labels: [{ name: CASE_LABEL }] })
    if (log) this.log(n, full)
    return n
  }
  log(n: number, rows: Rows, session = OTHER, extra: Partial<Comment> = {}) {
    return this.comment(n, renderLog({ rows, session, at: NOW.toISOString(), op: `x${this.id}` }), extra)
  }
  comment(n: number, body: string, extra: Partial<Comment> = {}) {
    const at = NOW.toISOString()
    const c = { id: this.id++, body, created_at: at, updated_at: at, author_association: 'OWNER', ...extra }
    this.comments.get(n)!.push(c)
    return c
  }
  rows = (n: number) => parseTable(this.issues[n - 1].body).rows!
  count = (method: string) => this.calls.filter((c) => c.method === method).length

  api = (method: 'GET' | 'POST' | 'PATCH', path: string, fields?: unknown): unknown => {
    const call = { method, path }
    const nth = this.calls.filter((c) => c.method === method).length + 1
    this.calls.push(call)
    const outcome = this.before({ ...call, fields: fields as Record<string, unknown> }, nth)
    if (outcome === 'fail') throw new Error('通信に失敗')
    if (outcome === 'denied') throw Object.assign(new Error('HTTP 403'), { denied: true })
    const result = this.handle(method, path, (fields ?? {}) as Record<string, unknown>)
    if (outcome === 'lost') throw new Error('書き込みは届いたが、応答が失われた')
    return structuredClone(result)
  }
  private handle(method: string, path: string, f: Record<string, unknown>): unknown {
    const [p, query = ''] = path.split('?')
    const q = new URLSearchParams(query)
    const page = <T,>(list: T[]) => list.slice((Number(q.get('page') ?? 1) - 1) * 100, Number(q.get('page') ?? 1) * 100)
    const [, owner, name, kind, n, sub] = p.split('/')
    const repo = `${owner}/${name}`
    const missing = () => Object.assign(new Error('HTTP 404'), { denied: true })
    if (!kind) {
      if (repo === REPO) return { private: this.private }
      if (this.others[repo]) return this.others[repo]
      throw missing()
    }
    if (kind === 'pulls' && this.otherPrs[`${repo}#${n}`]) return { state: this.otherPrs[`${repo}#${n}`] }
    if (repo !== REPO) throw missing()
    if (kind === 'labels') {
      if (this.labels.includes(n)) return { name: n }
      throw missing()
    }
    if (kind === 'pulls') return { state: this.issues[Number(n) - 1].state }
    if (!n && method === 'POST') {
      const number = this.add(String(f.body), { title: String(f.title), labels: (f.labels as string[]).map((l) => ({ name: l })) })
      return this.issues[number - 1]
    }
    const withCount = (i: Issue) => ({ ...i, comments: this.comments.get(i.number)!.length })
    if (!n) return page(this.issues.filter((i) => q.get('state') === 'all' || i.state === q.get('state')).map(withCount))
    const issue = this.issues[Number(n) - 1]
    if (sub === 'comments') return method === 'POST' ? this.comment(issue.number, String(f.body)) : page(this.comments.get(issue.number)!)
    if (sub === 'labels') return issue.labels.push(...(f.labels as string[]).map((l) => ({ name: l })))
    if (method === 'PATCH') Object.assign(issue, f)
    return withCount(issue)
  }
}
const update = (gh: Fake, n: number, set: Rows, extra = {}) => updateCase(gh.api, { repo: REPO, number: n, expectRev: 1, set, session: ME, now: NOW, write: true, op: 'me', ...extra })
const close = (gh: Fake, n: number, extra = {}) =>
  closeCase(gh.api, { repo: REPO, number: n, as: '完了', expectRev: 1, session: ME, evidence: '公開ページで確認', now: NOW, write: true, op: 'me', ...extra })
const read = (gh: Fake, n: number) => readCard({ ...gh.issues[n - 1], labels: gh.issues[n - 1].labels.map((l) => l.name) }, gh.comments.get(n), REPO)

describe('カードの読み取り', () => {
  const issue = (rows: Partial<Rows> = {}, extra = {}) => ({ body: `前の文章\n\n${renderTable({ ...base, ...rows } as Rows)}\n後ろの文章`, labels: ['case'], author_association: 'OWNER', ...extra })
  it('表を読み、目印の外側を変えずに書き換える', () => {
    const { body } = issue()
    expect(parseTable(body).rows).toEqual(base)
    const next = replaceTable(body, { ...base, 次の工程: '縦棒 | と\n改行', 版: '2' })
    expect(next.startsWith('前の文章\n\n')).toBe(true)
    expect(next.endsWith('\n後ろの文章')).toBe(true)
    expect(parseTable(next).rows).toMatchObject({ 次の工程: '縦棒 ／ と<br>改行', 版: '2' })
  })
  it('カードでない Issue は null。ラベルと目印の片方だけ・壊れた表・外部の人が作ったものは「読めない」', () => {
    expect(readCard({ body: 'ふつうの Issue', labels: [], author_association: 'NONE' })).toBeNull()
    expect(readCard(issue())).toMatchObject({ ok: true, id: '2027-02-sample-pop', phase: '進行中', rev: 1, needsHuman: false })
    expect(readCard(issue({}, { labels: [] }))).toMatchObject({ ok: false, error: expect.stringContaining('ラベル') })
    expect(readCard({ body: '表なし', labels: ['case'], author_association: 'OWNER' })).toMatchObject({ ok: false })
    expect(readCard(issue({ 節目: '作業中' }))).toMatchObject({ ok: false, error: expect.stringContaining('節目') })
    expect(readCard(issue({ 版: 'x' }))).toMatchObject({ ok: false })
    expect(readCard({ ...issue(), body: `${issue().body}\n${CASE_START}` })).toMatchObject({ ok: false })
    expect(readCard(issue({}, { author_association: 'NONE' }))).toMatchObject({ ok: false })
  })
  it('節目は決めた 9 つだけ。保留の再確認日を読む', () => {
    for (const p of PHASES) expect(parsePhase(p)?.phase).toBe(p)
    expect(parsePhase('保留（再確認 2027-03-12）')).toEqual({ phase: '保留', recheck: '2027-03-12' })
    expect(parsePhase('保留（再確認 2027-02-30）')?.recheck).toBeNull()
    expect(parsePhase('判断待ちではない')).toBeNull()
  })
  it('期限は、明示・推定・未定・読めないを分ける', () => {
    expect(parseCardDeadline('2027-02-20（会期の前日）')).toEqual({ date: '2027-02-20', source: '案件カード・会期の前日' })
    expect(parseCardDeadline('2027-02-20（推定・会期の前日）')).toMatchObject({ estimated: true, source: '案件カード・会期の前日' })
    expect(parseCardDeadline('未定')).toBeNull()
    expect(parseCardDeadline('2月中')).toMatchObject({ invalid: true })
    expect(parseCardDeadline('2027-02-20')).toMatchObject({ invalid: true })
  })
  it('PR からの参照は、決まった書き方だけを拾う', () => {
    const keys = (body: string) => caseRefs(body, REPO).map((r) => `${r.repo}#${r.number}${r.closing ? '!' : ''}`)
    expect(keys('Refs #1')).toEqual(['example-org/a#1'])
    expect(keys('Refs example-org/b#2、#3')).toEqual(['example-org/b#2', 'example-org/a#3'])
    expect(keys('refs: https://github.com/example-org/a/issues/4')).toEqual(['example-org/a#4'])
    expect(keys('案件カード: #5')).toEqual(['example-org/a#5'])
    expect(keys('Closes #6 fixed: example-org/a#7')).toEqual(['example-org/a#6!', 'example-org/a#7!'])
    expect(keys('Issue #8 とは別の話。disclose #9')).toEqual([])
    expect(declaresNoCase('案件カード: なし（誤字の修正）')).toBe(true)
    expect(declaresNoCase('案件カード: なし')).toBe(false)
    expect(declaresNoCase('案件カード: なし（ ）')).toBe(false)
  })
  it('履歴は、書き込める人の、版の一致するものだけ。同じ版は id が小さいほうが有効', () => {
    const gh = new Fake()
    const n = gh.card()
    gh.log(n, { ...base, 版: '2', 次の工程: '先' })
    gh.log(n, { ...base, 版: '2', 次の工程: '後' })
    gh.log(n, { ...base, 版: '9', 次の工程: '外部の人' }, OTHER, { author_association: 'NONE' })
    gh.comment(n, `<!-- kkl-case-log rev=8 -->\n${renderTable({ ...base, 版: '3' })}`)
    expect(caseHistory([...gh.comments.get(n)!].reverse()).map((h) => [h.rev, h.rows['次の工程']])).toEqual([[1, '原稿を作る'], [2, '先']])
    expect(read(gh, n)).toMatchObject({ ok: true, behind: true, rev: 2, next: '先' })
  })
})

describe('書く前の検査', () => {
  it('正しい行は通り、決まりに合わない行は止める', () => {
    expect(validateRows(base, { today: '2027-02-01' })).toEqual([])
    const bad = (set: Rows) => validateRows({ ...base, ...set }, { today: '2027-02-01' })
    expect(bad({ 節目: '判断待ち' })).toHaveLength(1)
    expect(bad({ 節目: '判断待ち', 判断すること: 'A と B のどちらか（推奨 A）' })).toEqual([])
    expect(bad({ 節目: '保留' })).toHaveLength(1)
    expect(bad({ 節目: '保留（再確認 2027-02-01）' })).toHaveLength(1)
    expect(bad({ 完成条件: '原稿ができる' })).toHaveLength(1)
    expect(bad({ '関連 PR': '#3 と先日の PR' })).toHaveLength(1)
    expect(bad({ '関連 PR': '#3、example-org/b#4' })).toEqual([])
    expect(bad({ 再開メモ: 'a\nb\nc\nd' })).toHaveLength(1)
    expect(bad({ メモ: 'x' })).toHaveLength(1)
    expect(bad({ 次の工程: '' })).toHaveLength(1)
  })
  it('宛先・メール・Notion・金額・認証情報・目印を見つける。中身は返さない', () => {
    expect(forbiddenIn('@codex に頼む')).toHaveLength(1)
    expect(forbiddenIn('someone@example.com')).toEqual(['メールアドレス'])
    expect(forbiddenIn('https://www.notion.so/abc')).toHaveLength(1)
    expect(forbiddenIn('id 0123456789abcdef0123456789abcdef')).toHaveLength(1)
    for (const t of ['¥1,200', '12万円', '３０００円', '100 USD']) expect(forbiddenIn(t)).toEqual(['金額らしい表記'])
    expect(forbiddenIn(`ghp_${'x'.repeat(20)}`)).toHaveLength(1)
    expect(forbiddenIn(CASE_END)).toHaveLength(1)
    expect(forbiddenIn(Object.values(base).join('\n'))).toEqual([])
  })
  it('公開リポジトリでは、非公開・確かめられないリポジトリへの参照を止める。公開のものは通す', () => {
    expect(otherRepos('#1 example-org/b#2 https://github.com/example-org/c/pull/3 example-org/a#4', REPO)).toEqual(['example-org/b', 'example-org/c'])
    const gh = new Fake()
    const n = gh.card()
    gh.private = false
    gh.others = { 'example-org/open': { private: false }, 'example-org/secret': { private: true } }
    expect(update(gh, n, { '関連 PR': 'example-org/secret#2' }).status).toBe('invalid')
    expect(update(gh, n, { '関連 PR': 'example-org/unknown#2' }).status).toBe('invalid')
    expect(gh.count('POST') + gh.count('PATCH')).toBe(0)
    expect(update(gh, n, { '関連 PR': 'example-org/open#2' }).status).toBe('written')
  })
})

describe('更新（同時の書き込み・失敗・古い内容での上書き）', () => {
  it('--write がなければ書かない。書けば、本文と履歴の両方が次の版になる', () => {
    const gh = new Fake()
    const n = gh.card()
    expect(update(gh, n, { 次の工程: '印刷の確認' }, { write: false })).toMatchObject({ status: 'plan', rev: 2 })
    expect(gh.count('POST') + gh.count('PATCH')).toBe(0)
    expect(update(gh, n, { 次の工程: '印刷の確認' })).toMatchObject({ status: 'written', rev: 2 })
    expect(gh.rows(n)).toMatchObject({ 次の工程: '印刷の確認', 版: '2', 再開先: ME })
    expect(read(gh, n)).toMatchObject({ behind: false, rev: 2 })
    expect(update(gh, n, { 次の工程: '印刷の確認' }, { expectRev: 2 }).status).toBe('skip')
  })
  it('読んだあとに版が進んでいれば、書かずに止める', () => {
    const gh = new Fake()
    const n = gh.card({ 版: '3' })
    expect(update(gh, n, { 次の工程: 'x' })).toMatchObject({ status: 'conflict', rev: 3 })
    expect(gh.count('POST') + gh.count('PATCH')).toBe(0)
  })
  it('2 つが同じ版から更新しても、有効なのは先に履歴を書いたほうだけ。負けたほうは本文を書かず、やり直せば両方の内容が残る', () => {
    const gh = new Fake()
    const n = gh.card()
    gh.before = ({ method }, nth) => {
      if (method !== 'POST' || nth !== 1) return
      gh.before = () => {}
      expect(updateCase(gh.api, { repo: REPO, number: n, expectRev: 1, set: { 成果物: '下書き 1' }, session: OTHER, now: NOW, write: true, op: 'other' }).status).toBe('written')
    }
    expect(update(gh, n, { 次の工程: '印刷の確認' }).status).toBe('conflict')
    expect(gh.rows(n)).toMatchObject({ 成果物: '下書き 1', 次の工程: '原稿を作る', 版: '2' })
    expect(update(gh, n, { 次の工程: '印刷の確認' }, { expectRev: 2, op: 'again' }).status).toBe('written')
    expect(gh.rows(n)).toMatchObject({ 成果物: '下書き 1', 次の工程: '印刷の確認', 版: '3' })
  })
  it('履歴のあと、本文の書き込みが 2 回とも失敗しても、内容は履歴に残り、repair で戻る', () => {
    const gh = new Fake()
    const n = gh.card()
    gh.before = ({ method }) => (method === 'PATCH' ? 'fail' : undefined)
    expect(() => update(gh, n, { 次の工程: '印刷の確認' })).toThrow()
    expect(gh.count('PATCH')).toBe(2)
    gh.before = () => {}
    expect(gh.rows(n)['版']).toBe('1')
    expect(read(gh, n)).toMatchObject({ next: '印刷の確認', rev: 2, behind: true })
    expect(checkCases(gh.api, { repo: REPO }).findings.map((f) => f.kind)).toEqual(['本文が古い'])
    expect(repairCase(gh.api, { repo: REPO, number: n })).toMatchObject({ status: 'plan' })
    expect(repairCase(gh.api, { repo: REPO, number: n, write: true }).status).toBe('written')
    expect(gh.rows(n)).toMatchObject({ 次の工程: '印刷の確認', 版: '2' })
    expect(repairCase(gh.api, { repo: REPO, number: n, write: true }).status).toBe('skip')
  })
  it('止まっていた古いセッションが古い本文で上書きしても、最後の内容に戻せる。次の更新も最後の内容から続く', () => {
    const gh = new Fake()
    const n = gh.card()
    const old = gh.issues[n - 1].body
    update(gh, n, { 次の工程: '印刷の確認' })
    gh.issues[n - 1].body = old
    expect(update(gh, n, { 成果物: '下書き 2' }, { expectRev: 2, op: 'next' }).status).toBe('written')
    expect(gh.rows(n)).toMatchObject({ 次の工程: '印刷の確認', 成果物: '下書き 2', 版: '3' })
  })
  it('本文を書く直前に新しい版が入っていれば、古い内容で上書きしない', () => {
    const gh = new Fake()
    const n = gh.card()
    gh.before = ({ method, path }) => {
      // 自分の履歴（版 2）が有効になったあと、別のセッションが版 3 まで進めた
      if (method !== 'GET' || path !== `repos/${REPO}/issues/${n}` || gh.count('POST') !== 1) return
      gh.before = () => {}
      expect(updateCase(gh.api, { repo: REPO, number: n, expectRev: 2, set: { 成果物: '下書き 3' }, session: OTHER, now: NOW, write: true, op: 'other' }).status).toBe('written')
    }
    expect(update(gh, n, { 次の工程: '印刷の確認' }).status).toBe('written')
    expect(gh.rows(n)).toMatchObject({ 次の工程: '印刷の確認', 成果物: '下書き 3', 版: '3' })
  })
  it('応答だけが失われたときは、届いていたことを確かめて、二重に書かない。拒否は繰り返さない', () => {
    const gh = new Fake()
    const n = gh.card()
    gh.before = ({ method }, nth) => (method === 'POST' && nth === 1 ? 'lost' : undefined)
    expect(update(gh, n, { 次の工程: '印刷の確認' }).status).toBe('written')
    expect(gh.comments.get(n)).toHaveLength(2)
    gh.calls = []
    gh.before = ({ method }) => (method === 'POST' ? 'denied' : undefined)
    expect(() => update(gh, n, { 次の工程: 'x' }, { expectRev: 2 })).toThrow('403')
    expect(gh.count('POST')).toBe(1)
  })
  it('人が画面で直した内容は、戻さずに報告し、次の更新で引き継ぐ', () => {
    const gh = new Fake()
    const n = gh.card()
    gh.issues[n - 1].body = gh.issues[n - 1].body.replace('案 A で進める', '案 B で進める')
    expect(repairCase(gh.api, { repo: REPO, number: n, write: true }).status).toBe('conflict')
    expect(checkCases(gh.api, { repo: REPO }).findings.map((f) => f.kind)).toEqual(['本文が履歴と違う'])
    expect(update(gh, n, { 次の工程: '印刷の確認' }).reasons.join()).toContain('引き継いだ')
    expect(gh.rows(n)).toMatchObject({ 再開メモ: '案 B で進める', 次の工程: '印刷の確認' })
  })
  it('履歴がなければ更新の前の内容から記録し、履歴が消えていれば書かずに止める', () => {
    const gh = new Fake()
    const n = gh.card({}, { log: false })
    expect(update(gh, n, { 次の工程: '印刷の確認' }).status).toBe('written')
    expect(caseHistory(gh.comments.get(n)).map((h) => h.rev)).toEqual([1, 2])
    gh.comments.get(n)!.pop()
    expect(update(gh, n, { 次の工程: 'x' }, { expectRev: 2 }).status).toBe('conflict')
  })
  it('完了・終了は update では書けない。保留の記録が残っていれば知らせる', () => {
    const gh = new Fake()
    const n = gh.card()
    expect(update(gh, n, { 節目: '完了' })).toMatchObject({ status: 'invalid' })
    gh.comment(n, '<!-- ai-hold -->\n保留理由: 先方の都合\n再確認日: 2027-03-01')
    expect(update(gh, n, { 次の工程: '印刷の確認' }).reasons.join()).toContain('保留の記録')
  })
})

describe('作成', () => {
  const create = (gh: Fake, extra = {}) => createCase(gh.api, { repo: REPO, title: '春の催しの POP', set: INPUT, session: ME, now: NOW, write: true, op: 'me', ...extra })
  it('作って読み直し、版 1 の履歴を残す。計画だけなら書かない', () => {
    const gh = new Fake()
    expect(create(gh, { write: false }).status).toBe('plan')
    expect(gh.issues).toHaveLength(0)
    expect(create(gh)).toMatchObject({ status: 'written', number: 1, rev: 1 })
    expect(read(gh, 1)).toMatchObject({ ok: true, rev: 1, behind: false, resume: ME })
    expect(caseHistory(gh.comments.get(1))).toHaveLength(1)
    expect(checkCases(gh.api, { repo: REPO }).findings).toEqual([])
    expect(findCases(gh.api, { repo: REPO, id: '2027-02-SAMPLE-pop' })).toMatchObject([{ number: 1, card: true }])
  })
  it('閉じたカードも含めて、同じ識別名・同じ題名があれば作らない', () => {
    const gh = new Fake()
    gh.issues[gh.card() - 1].state = 'closed'
    expect(create(gh)).toMatchObject({ status: 'duplicate' })
    expect(create(gh, { title: '件名 1', set: { ...INPUT, 識別名: 'another' } })).toMatchObject({ status: 'duplicate' })
    expect(gh.issues).toHaveLength(1)
  })
  it('同時に作られて 2 つになったら、閉じずに「重複の疑い」で知らせる', () => {
    const gh = new Fake()
    gh.before = ({ method }, nth) => {
      if (method === 'POST' && nth === 1) gh.card()
    }
    expect(create(gh)).toMatchObject({ status: 'duplicate', reasons: [expect.stringContaining('重複の疑い')] })
    expect(gh.issues.map((i) => i.state)).toEqual(['open', 'open'])
  })
  it('作成の応答だけが失われても、2 つ作らない', () => {
    const gh = new Fake()
    gh.before = ({ method }, nth) => (method === 'POST' && nth === 1 ? 'lost' : undefined)
    expect(create(gh)).toMatchObject({ status: 'written', number: 1 })
    expect(gh.issues).toHaveLength(1)
  })
  it('作成に失敗した間に、別のセッションが同じ識別名で作っても、相手のカードを自分のものとして扱わない', () => {
    const gh = new Fake()
    gh.before = ({ method }, nth) => {
      if (method !== 'POST' || nth !== 1) return
      gh.card({ 再開先: OTHER })
      return 'fail'
    }
    expect(create(gh)).toMatchObject({ status: 'duplicate', number: 2 })
    expect(caseHistory(gh.comments.get(1))).toHaveLength(1)
  })
  it('ラベルがなければ、作らずに止まる（ラベルを作らない）', () => {
    const gh = new Fake()
    gh.labels = []
    expect(create(gh)).toMatchObject({ status: 'invalid' })
    expect(gh.count('POST')).toBe(0)
  })
  it('既存の Issue をカードにするとき、元の本文・履歴を残す。すでにカード・閉じたものは断る', () => {
    const gh = new Fake()
    const n = gh.add('元の説明\n- 大事な記録')
    gh.comment(n, '以前のやりとり')
    expect(create(gh, { issue: n, title: undefined })).toMatchObject({ status: 'written', number: n })
    expect(gh.issues[n - 1].body.startsWith('元の説明\n- 大事な記録\n\n')).toBe(true)
    expect(gh.comments.get(n)![0].body).toBe('以前のやりとり')
    expect(read(gh, n)).toMatchObject({ ok: true, rev: 1 })
    expect(create(gh, { issue: n, set: { ...INPUT, 識別名: 'another' } })).toMatchObject({ status: 'duplicate' })
    const closed = gh.add('済み', { state: 'closed' })
    expect(create(gh, { issue: closed, set: { ...INPUT, 識別名: 'another' } })).toMatchObject({ status: 'invalid' })
  })
})

describe('既存の Issue の転用が途中で止まったとき', () => {
  it('ラベルを付ける前に止まっても、同じ操作をもう一度行えば続きから終わる（表を二重に書かない）', () => {
    const gh = new Fake()
    const n = gh.add('元の説明')
    const adopt = (id = INPUT['識別名']) => createCase(gh.api, { repo: REPO, issue: n, set: { ...INPUT, 識別名: id }, session: ME, now: NOW, write: true, op: 'me' })
    gh.before = ({ path, method }) => (method === 'POST' && path.endsWith('/labels') ? 'fail' : undefined)
    expect(() => adopt()).toThrow()
    gh.before = () => {}
    expect(adopt('another').status).toBe('duplicate')
    expect(adopt()).toMatchObject({ status: 'written', number: n })
    expect(gh.issues[n - 1].body.split(CASE_START)).toHaveLength(2)
    expect(read(gh, n)).toMatchObject({ ok: true, rev: 1, behind: false })
  })
})

describe('閉じる', () => {
  it('根拠があれば、節目を「完了」にして閉じ、根拠を履歴に残す', () => {
    const gh = new Fake()
    const n = gh.card()
    expect(close(gh, n, { evidence: '' }).status).toBe('invalid')
    expect(close(gh, n, { write: false })).toMatchObject({ status: 'plan' })
    expect(gh.issues[n - 1].state).toBe('open')
    expect(close(gh, n)).toMatchObject({ status: 'written', rev: 2 })
    expect(gh.issues[n - 1]).toMatchObject({ state: 'closed', state_reason: 'completed' })
    expect(gh.rows(n)['節目']).toBe('完了')
    expect(gh.comments.get(n)!.at(-1)!.body).toContain('- 根拠: 公開ページで確認')
  })
  it('人間の確認が必要な案件と、途中でやめる案件は、人間が述べた日付と内容がなければ閉じない', () => {
    const gh = new Fake()
    const n = gh.card({ 完成条件: '会場で使う［人間の確認が必要］' })
    for (const humanConfirmed of [undefined, '使った', '2027-02-30 使った', '2027-02-02 使った', '2027-02-01']) expect(close(gh, n, { humanConfirmed }).status).toBe('invalid')
    expect(close(gh, n, { as: '終了' }).status).toBe('invalid')
    expect(gh.issues[n - 1].state).toBe('open')
    expect(close(gh, n, { humanConfirmed: '2027-01-31 会場で使ったと述べた' }).status).toBe('written')
    const m = gh.card({ 識別名: 'stop-it' })
    expect(close(gh, m, { as: '終了', humanConfirmed: '2027-02-01 やめると述べた' }).status).toBe('written')
    expect(gh.issues[m - 1].state_reason).toBe('not_planned')
  })
  it('完成条件にどちらの確認とも書かれていなければ、人間の確認が要るものとして扱う', () => {
    const gh = new Fake()
    expect(close(gh, gh.card({ 完成条件: '原稿ができる' })).status).toBe('invalid')
  })
  it('関連 PR が開いていれば、完了にしない', () => {
    const gh = new Fake()
    const n = gh.card()
    gh.add(`Refs #${n}`, { pull_request: {} })
    expect(close(gh, n)).toMatchObject({ status: 'invalid', reasons: [expect.stringContaining('#2')] })
  })
  it('節目を書いたあと、閉じるところだけが失敗しても、もう一度実行すれば閉じる（履歴は増やさない）', () => {
    const gh = new Fake()
    const n = gh.card()
    gh.before = ({ method, path, fields }) => (method === 'PATCH' && path && fields?.state ? 'fail' : undefined)
    expect(() => close(gh, n)).toThrow()
    gh.before = () => {}
    expect(checkCases(gh.api, { repo: REPO }).findings.map((f) => f.kind)).toEqual(['閉じ忘れ'])
    const before = gh.comments.get(n)!.length
    expect(close(gh, n, { expectRev: 2 }).status).toBe('written')
    expect(gh.issues[n - 1].state).toBe('closed')
    expect(gh.comments.get(n)).toHaveLength(before)
  })
  it('ほかのリポジトリの関連 PR も確かめ、開いている・読めないときは完了にしない（Codex の指摘の再現）', () => {
    const gh = new Fake()
    const n = gh.card({ '関連 PR': 'example-org/b#2' })
    expect(close(gh, n)).toMatchObject({ status: 'invalid', reasons: [expect.stringContaining('確かめられない: example-org/b#2')] })
    gh.otherPrs = { 'example-org/b#2': 'open' }
    expect(close(gh, n)).toMatchObject({ status: 'invalid', reasons: [expect.stringContaining('開いている: example-org/b#2')] })
    expect(gh.count('POST') + gh.count('PATCH')).toBe(0)
    gh.otherPrs = { 'example-org/b#2': 'closed' }
    expect(close(gh, n).status).toBe('written')
  })
  it('完了の履歴だけが残って本文に失敗したあとの再実行は、本文を直してから閉じる。直せなければ閉じない（Codex の指摘の再現）', () => {
    const gh = new Fake()
    const n = gh.card()
    gh.before = ({ method }) => (method === 'PATCH' ? 'fail' : undefined)
    expect(() => close(gh, n)).toThrow()
    expect(gh.rows(n)).toMatchObject({ 節目: '進行中', 版: '1' })
    expect(() => close(gh, n, { expectRev: 2 })).toThrow()
    expect(gh.issues[n - 1].state).toBe('open')
    gh.before = () => {}
    expect(close(gh, n, { expectRev: 2 }).status).toBe('written')
    expect(gh.rows(n)).toMatchObject({ 節目: '完了', 版: '2' })
    expect(gh.issues[n - 1].state).toBe('closed')
    expect(gh.comments.get(n)).toHaveLength(2)
  })
  it('閉じる直前に別のセッションが更新していれば、閉じない', () => {
    const gh = new Fake()
    const n = gh.card()
    let patched = false
    gh.before = ({ method, path }) => {
      if (method === 'PATCH') patched = true
      else if (patched && gh.rows(n)['版'] === '2' && path === `repos/${REPO}/issues/${n}/comments?per_page=100&page=1`) gh.log(n, { ...gh.rows(n), 節目: '進行中', 版: '3' })
    }
    expect(close(gh, n).status).toBe('conflict')
    expect(gh.issues[n - 1].state).toBe('open')
  })
})

describe('点検', () => {
  it('直すべき点を一覧にし、何も書かない', () => {
    const gh = new Fake()
    const a = gh.card({ '関連 PR': '#3', 節目: 'AI待ち' })
    const b = gh.card({ 識別名: '2027-02-Sample-pop' })
    gh.add('', { pull_request: {}, state: 'closed' }) // #3
    gh.add('何かの修正', { pull_request: {}, title: '参照のない PR' }) // #4
    gh.add('案件カード: なし（誤字）', { pull_request: {} }) // #5
    gh.add(`Closes #${b}`, { pull_request: {} }) // #6
    gh.add('ラベルだけ', { labels: [{ name: 'case' }] }) // #7
    gh.add(`Refs #${a}`, { pull_request: {}, author_association: 'NONE' }) // #8 外部の人の PR は、結び付けない
    const { findings, unread } = checkCases(gh.api, { repo: REPO })
    expect(findings.map((f) => `${f.kind} ${f.ref}`)).toEqual([
      '関連 PR がすべて閉じている #1', 'カードが読めない #7', '識別名の重複 #1', 'カードのない PR #4', 'マージでカードが閉じる PR #6', 'カードのない PR #8',
    ])
    expect(unread).toEqual([])
    expect(gh.calls.every((c) => c.method === 'GET')).toBe(true)
  })
  it('取得できなかった PR は、閉じたとみなさずに知らせる', () => {
    const gh = new Fake()
    gh.card({ '関連 PR': 'example-org/z#3' })
    expect(checkCases(gh.api, { repo: REPO })).toEqual({ findings: [], unread: ['example-org/z#3'] })
  })
})

describe('決まりの文章とコードの一致', () => {
  const profile = readFileSync('harness/profiles/case.md', 'utf8')
  it('case.md のひな形の項目と、節目・担当業務の選択肢が、コードと同じ', () => {
    const rows = parseTable(profile).rows!
    expect(Object.keys(rows)).toEqual(FIELDS)
    expect(rows['節目'].replace(/（[^）]*）/g, '').split('／')).toEqual(PHASES)
  })
})
