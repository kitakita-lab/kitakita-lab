/**
 * 案件カード（GitHub Issue）の検索・作成・更新・点検（harness/profiles/case.md）。
 *
 *   node scripts/case.mjs find   <owner/repo> [--id <識別名>] [--title <題名の一部>]        読むだけ（閉じたカードも探す）
 *   node scripts/case.mjs check  <owner/repo>                                              読むだけ（直すべき点の一覧）
 *   node scripts/case.mjs create <owner/repo> --title <題名> --session <URL|未取得> 識別名=… 項目=値 … [--issue <既存の番号>] [--write]
 *   node scripts/case.mjs update <owner/repo> <番号> --expect-rev <版> --session <URL|未取得> 項目=値 … [--write]
 *   node scripts/case.mjs repair <owner/repo> <番号> [--write]
 *   node scripts/case.mjs close  <owner/repo> <番号> --as 完了|終了 --expect-rev <版> --session <URL|未取得> --evidence <根拠> [--human-confirmed <YYYY-MM-DD 内容>] [--write]
 *
 * - --write がなければ計画を出すだけで、何も書かない。成功・計画・問題なし=0 / 競合・重複・失敗・点検で見つかった=1 / 使い方の誤り=2
 * - 通信は `gh api` だけ。ほかのリポジトリのセッションからも、このリポジトリを clone すればそのまま動く（npm の依存はない）。
 * - 更新は「履歴のコメントを追記 → 自分の履歴が有効か確かめる → 本文を書き換える → 確かめる」の順。同時に 2 つが書いても、
 *   途中で止まっても、履歴に残った内容は失われない。表示（本文）が一時的に古くなることはあり、repair で戻す。
 * - 通信に失敗したら、届いていたかを読み直してから、合計 2 回まで試す。拒否（権限がないなど）は繰り返さない。
 * - ラベルの作成・カードの削除・重複したカードの始末・担当者の割り当てはしない。
 */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import {
  CASE_LABEL, CASE_START, caseHistory, caseRefs, declaresNoCase, forbiddenIn, isTrusted, isValidDate, otherRepos, parseTable, readCard, refKey, renderLog, renderTable, replaceTable, sameRows, validateRows,
} from './lib/case.mjs'
import { parseHold } from './lib/inventory.mjs'

const MAX_PAGES = 20
const DEFAULTS = {
  '事業／プロジェクト': '未定', 担当業務: '未定', 節目: '進行中', 判断すること: 'なし', 次の工程: '未定', 期限: '未定',
  完成条件: '未定［人間の確認が必要］', '関連 PR': 'なし', 成果物: 'なし', 再開メモ: '未定',
}
const jstDate = (d) => new Date(d.getTime() + 9 * 3_600_000).toISOString().slice(0, 10)
const labelsOf = (issue) => (issue.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name))
const stop = (status, ...reasons) => ({ status, reasons })

const all = (api, path) => {
  const out = []
  for (let page = 1; page <= MAX_PAGES; page++) {
    const items = api('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`)
    out.push(...items)
    if (items.length < 100) return out
  }
  throw new Error(`${path}: ${MAX_PAGES} ページを超えたため、取りこぼしの可能性がある`)
}
const issuePath = (repo, number) => `repos/${repo}/issues/${number}`
const load = (api, repo, number) => {
  const issue = api('GET', issuePath(repo, number))
  const comments = all(api, `${issuePath(repo, number)}/comments`)
  return { issue, comments, card: readCard({ ...issue, labels: labelsOf(issue) }, comments, repo) }
}

/** 書き込む。失敗したら、届いていたか（done が読み直して返す）を確かめ、届いていなければ 1 回だけやり直す */
const send = (request, done) => {
  for (let i = 0; ; i++) {
    try {
      return request()
    } catch (e) {
      if (e.denied) throw e
      const landed = done()
      if (landed) return landed
      if (i === 1) throw e
    }
  }
}
const postLog = (api, repo, number, log) =>
  send(
    () => api('POST', `${issuePath(repo, number)}/comments`, { body: renderLog(log) }),
    () => all(api, `${issuePath(repo, number)}/comments`).find((c) => String(c.body).includes(`<!-- kkl-case-op ${log.op} -->`)),
  )

/** 本文の表を rows にする。すでに同じか新しい版が入っていれば書かない（古い内容で上書きしない）。書いたあと、残っているかを確かめる */
const writeBody = (api, repo, number, rows) => {
  const rev = Number(rows['版'])
  const current = () => {
    const { body } = api('GET', issuePath(repo, number))
    const t = parseTable(body)
    return { body, rows: t.rows, ok: Boolean(t.rows) && (Number(t.rows['版']) > rev || sameRows(t.rows, rows)) }
  }
  const before = current()
  if (before.ok) return true
  if (!before.rows) return false
  send(() => api('PATCH', issuePath(repo, number), { body: replaceTable(before.body, rows) }), () => current().ok)
  return current().ok
}

/** 公開リポジトリに、非公開（または確かめられない）リポジトリの名前を書かない */
const privateRefs = (api, repo, text) => {
  if (api('GET', `repos/${repo}`).private) return []
  return otherRepos(text, repo).filter((r) => {
    try {
      return api('GET', `repos/${r}`).private !== false
    } catch {
      return true
    }
  })
}
const contentErrors = (api, repo, rows, notes, today) => {
  const errors = validateRows(rows, { today })
  for (const n of notes) for (const f of forbiddenIn(n)) errors.push(`題名か根拠に${f}がある`)
  if (errors.length === 0 && privateRefs(api, repo, [...Object.values(rows), ...notes].join('\n')).length) {
    errors.push('公開リポジトリに、非公開（または確かめられない）リポジトリへの参照がある')
  }
  return errors
}

const idOf = (issue) => parseTable(issue.body).rows?.['識別名']?.toLowerCase() ?? null
const plain = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase()
const issuesOf = (api, repo, state) => all(api, `repos/${repo}/issues?state=${state}`)
const looksCase = (issue) => !issue.pull_request && (labelsOf(issue).includes(CASE_LABEL) || String(issue.body ?? '').includes(CASE_START))

export function findCases(api, { repo, id, title }) {
  return issuesOf(api, repo, 'all')
    .filter((i) => !i.pull_request && ((id && idOf(i) === id.toLowerCase()) || (title && plain(i.title).includes(plain(title))) || (!id && !title && looksCase(i))))
    .map((i) => ({ number: i.number, state: i.state, card: looksCase(i), id: idOf(i), title: i.title, url: i.html_url }))
}

export function createCase(api, { repo, title, set, session, issue: adopt = null, now, write = false, op = randomUUID() }) {
  let rows = { ...DEFAULTS, 再開先: session, ...set, 版: '1' }
  if (!adopt && !title) return stop('invalid', '題名（--title）がない')
  const errors = contentErrors(api, repo, rows, [title ?? ''], jstDate(now))
  if (/^(?:完了|終了)/.test(rows['節目'])) errors.push('終わった案件のカードは作らない')
  if (errors.length) return stop('invalid', ...errors)
  const known = issuesOf(api, repo, 'all').filter((i) => !i.pull_request && i.number !== adopt)
  const same = known.filter((i) => idOf(i) === rows['識別名'].toLowerCase() || (!adopt && plain(i.title) === plain(title)))
  if (same.length) return stop('duplicate', ...same.map((i) => `同じ識別名か題名の Issue がある: #${i.number}（${i.state}）`))
  let target = null
  let half = false // 前回の転用が、表を書いたあと・ラベルを付ける前に止まっている
  if (adopt) {
    target = api('GET', issuePath(repo, adopt))
    if (target.pull_request || target.state !== 'open') return stop('invalid', `#${adopt} は開いている Issue ではない`)
    if (!isTrusted(target.author_association)) return stop('invalid', `#${adopt} は、リポジトリに書き込める人が作った Issue ではない`)
    const written = parseTable(target.body).rows
    half = !labelsOf(target).includes(CASE_LABEL) && written?.['識別名'] === rows['識別名']
    if (half) rows = written
    if (looksCase(target) && !half) return stop('duplicate', `#${adopt} はすでに案件カード`)
  }
  try {
    api('GET', `repos/${repo}/labels/${CASE_LABEL}`)
  } catch (e) {
    return stop('invalid', `ラベル ${CASE_LABEL} を確かめられない（${e.message}）。このコマンドはラベルを作らない`)
  }
  const table = renderTable(rows)
  if (!write) return { status: 'plan', reasons: [], title: target?.title ?? title, body: table }

  let number = adopt
  if (adopt) {
    const marked = () => String(api('GET', issuePath(repo, adopt)).body ?? '').includes(CASE_START)
    if (!half) send(() => api('PATCH', issuePath(repo, adopt), { body: `${target.body ? `${target.body}\n\n` : ''}${table}` }), marked)
    send(() => api('POST', `${issuePath(repo, adopt)}/labels`, { labels: [CASE_LABEL] }), () => labelsOf(api('GET', issuePath(repo, adopt))).includes(CASE_LABEL))
  } else {
    const landed = () => issuesOf(api, repo, 'all').find((i) => !i.pull_request && sameRows(parseTable(i.body).rows ?? {}, rows)) // 同時に作られた別のカードを、自分のものと取り違えない
    number = send(() => api('POST', `repos/${repo}/issues`, { title, body: table, labels: [CASE_LABEL] }), landed).number
  }
  postLog(api, repo, number, { rows, session, at: now.toISOString(), op })
  const { card, issue } = load(api, repo, number)
  const twins = issuesOf(api, repo, 'all').filter((i) => i.number !== number && !i.pull_request && idOf(i) === rows['識別名'].toLowerCase())
  if (twins.length) return { ...stop('duplicate', `重複の疑い: 同じ識別名のカードがほかにもある（${twins.map((i) => `#${i.number}`).join('、')}）。どちらも閉じずに報告する`), number }
  if (!card?.ok) return { ...stop('failed', `作ったカードを読めない（${card?.error ?? '目印もラベルもない'}）`), number }
  return { status: 'written', reasons: [], number, url: issue.html_url, rev: 1 }
}

/** 更新。final は close からだけ渡す（完了・終了は、根拠なしに書かせない） */
export function updateCase(api, { repo, number, expectRev, set, session, now, notes = [], final = false, write = false, op = randomUUID() }) {
  const { issue, comments, card } = load(api, repo, number)
  if (issue.pull_request || !card) return stop('invalid', `#${number} は案件カードではない`)
  if (!card.ok) return stop('invalid', `カードが読めない（${card.error}）`)
  if (issue.state !== 'open') return stop('conflict', 'カードはすでに閉じている')
  if (String(card.rev) !== String(expectRev)) return { ...stop('conflict', `いまの版は ${card.rev}（指定は ${expectRev ?? 'なし'}）。読み直してからやり直す`), rev: card.rev, rows: card.rows }
  const history = caseHistory(comments)
  const newest = history.at(-1)
  if (newest && newest.rev < card.rev) return stop('conflict', `本文の版 ${card.rev} が、履歴の最新 ${newest.rev} より新しい。履歴が消えた可能性があるため、書かずに報告する`)

  const kept = { ...card.rows, ...set }
  if (Object.keys(set).every((k) => card.rows[k] === set[k]) && notes.length === 0) return { ...stop('skip', '変わる項目がない'), rev: card.rev }
  const rows = { ...kept, 再開先: set['再開先'] ?? session, 版: String(card.rev + 1) }
  const errors = contentErrors(api, repo, rows, notes, jstDate(now))
  if (!final && /^(?:完了|終了)/.test(rows['節目'])) errors.push('完了・終了は、根拠と一緒に close で書く')
  if (errors.length) return stop('invalid', ...errors)
  const byHand = newest && newest.rev === card.rev && !sameRows(newest.rows, card.rows)
  const reasons = byHand ? ['本文が画面で直接直されていたため、その内容を引き継いだ'] : []
  const hold = parseHold(comments)
  if (hold?.valid && !rows['節目'].startsWith('保留')) reasons.push(`保留の記録（再確認日 ${hold.recheck}）が残っている。棚卸しでは、この記録が節目より優先される`)
  if (!write) return { status: 'plan', reasons, rev: Number(rows['版']), body: renderTable(rows) }

  if (card.behind && !writeBody(api, repo, number, card.rows)) return stop('failed', '本文を、履歴の最新の内容に戻せなかった')
  if (!newest) postLog(api, repo, number, { rows: card.rows, session, at: now.toISOString(), op: `${op}-base`, notes: ['履歴がなかったため、更新の前の内容を記録'] })
  const mine = postLog(api, repo, number, { rows, session, at: now.toISOString(), op, notes })
  const winner = caseHistory(all(api, `${issuePath(repo, number)}/comments`)).find((h) => h.rev === Number(rows['版']))
  if (String(winner?.id) !== String(mine.id)) return stop('conflict', `版 ${rows['版']} は、別のセッションが先に書いた。読み直して、次の版でやり直す`)
  if (!writeBody(api, repo, number, rows)) return stop('failed', '履歴には残ったが、本文に反映できていない。repair で戻せる')
  return { status: 'written', reasons, rev: Number(rows['版']) }
}

export function repairCase(api, { repo, number, write = false }) {
  const { issue, comments, card } = load(api, repo, number)
  if (!card?.ok) return stop('invalid', `カードが読めない（${card?.error ?? '案件カードではない'}）`)
  const newest = caseHistory(comments).at(-1)
  if (!card.behind) {
    const differs = newest && newest.rev === card.rev && !sameRows(newest.rows, parseTable(issue.body).rows)
    return differs ? stop('conflict', '版は同じだが、内容が履歴と違う。人が画面で直接直した可能性があるため、戻さない') : stop('skip', '本文は、履歴の最新と同じ')
  }
  if (!write) return { status: 'plan', reasons: [], rev: card.rev, body: renderTable(card.rows) }
  return writeBody(api, repo, number, card.rows) ? { status: 'written', reasons: [], rev: card.rev } : stop('failed', '本文を戻せなかった')
}

export function closeCase(api, { repo, number, as, expectRev, session, evidence, humanConfirmed, now, write = false, op }) {
  if (!['完了', '終了'].includes(as)) return stop('invalid', '--as は 完了 か 終了')
  if (!String(evidence ?? '').trim()) return stop('invalid', '根拠（--evidence）がない')
  const { issue, comments, card } = load(api, repo, number)
  if (issue.pull_request || !card?.ok) return stop('invalid', `カードが読めない（${card?.error ?? '案件カードではない'}）`)
  if (issue.state !== 'open') return stop('skip', 'すでに閉じている')
  const said = String(humanConfirmed ?? '').trim()
  if ((as === '終了' || card.needsHuman) && !said) {
    return stop('invalid', as === '終了' ? '途中でやめるのは、人間が決めたときだけ（--human-confirmed に、述べた日付と内容）' : '完成条件に人間の確認が必要（--human-confirmed に、述べた日付と内容）')
  }
  if (said) {
    const [date, ...what] = said.split(/\s+/)
    if (!isValidDate(date) || date > jstDate(now) || what.length === 0) return stop('invalid', '--human-confirmed は「YYYY-MM-DD 述べた内容」（今日までの日付）')
  }
  if (as === '完了') {
    const { open, unread } = linkedPrs(api, repo, number, card)
    if (open.length) return stop('invalid', `関連 PR がまだ開いている: ${open.join('、')}`)
    if (unread.length) return stop('invalid', `関連 PR の状態を確かめられない: ${unread.join('、')}。読めるセッションで確かめてから閉じる`)
  }
  let rev = card.rev
  // 前回、節目と根拠を書いたあとに止まっていれば、残りの「閉じる」だけを行う
  const recorded = card.phase === as && String(comments.find((c) => c.id === caseHistory(comments).at(-1)?.id)?.body ?? '').includes('\n- 根拠: ')
  if (!recorded) {
    const notes = [`根拠: ${evidence}`, ...(said ? [`人間の確認: ${said}`] : [])]
    const r = updateCase(api, { repo, number, expectRev, session, now, notes, final: true, write, op, set: { 節目: as, 判断すること: 'なし', 次の工程: 'なし' } })
    if (r.status !== 'written') return r
    rev = r.rev
  } else if (String(expectRev) !== String(rev)) return stop('conflict', `いまの版は ${rev}（指定は ${expectRev ?? 'なし'}）`)
  if (!write) return { status: 'plan', reasons: ['節目と根拠はすでに書かれている。Issue を閉じるだけ'], rev }
  const last = load(api, repo, number)
  if (!last.card?.ok || last.card.rev !== rev || last.card.phase !== as) return stop('conflict', '閉じる直前に、カードが別の内容に変わった。閉じずに止める')
  // 前回、履歴のあとで本文の書き込みに失敗していれば、ここで戻す（閉じたカードは点検に出ないため、古い本文のまま閉じない）
  if (last.card.behind && !writeBody(api, repo, number, last.card.rows)) return stop('failed', '本文を、履歴の最新の内容に戻せなかった。閉じずに止める')
  const closed = () => api('GET', issuePath(repo, number)).state === 'closed'
  send(() => api('PATCH', issuePath(repo, number), { state: 'closed', state_reason: as === '完了' ? 'completed' : 'not_planned' }), closed)
  return closed() ? { status: 'written', reasons: [], rev } : stop('failed', '節目は書いたが、Issue を閉じられていない')
}

/** 閉じる前に、関連 PR の状態を確かめる。ほかのリポジトリの PR は、カードの「関連 PR」にだけ書かれているので 1 件ずつ読む */
function linkedPrs(api, repo, number, card) {
  const own = refKey({ repo, number })
  const listed = new Set(card.prs.map(refKey))
  const open = issuesOf(api, repo, 'open')
    .filter((i) => i.pull_request && (listed.has(refKey({ repo, number: i.number })) || (isTrusted(i.author_association) && caseRefs(i.body, repo).some((r) => refKey(r) === own))))
    .map((i) => `#${i.number}`)
  const unread = []
  for (const r of card.prs.filter((p) => p.repo.toLowerCase() !== repo.toLowerCase())) {
    try {
      if (api('GET', `repos/${r.repo}/pulls/${r.number}`).state !== 'closed') open.push(`${r.repo}#${r.number}`)
    } catch {
      unread.push(`${r.repo}#${r.number}`)
    }
  }
  return { open, unread }
}

/** 点検。読むだけ（GET のほかは使わない）。返り値: { findings: [{ kind, ref, detail }], unread: 取得できなかった PR } */
export function checkCases(api, { repo }) {
  const findings = []
  const unread = []
  const add = (kind, number, detail) => findings.push({ kind, ref: `#${number}`, detail })
  const every = issuesOf(api, repo, 'all')
  const prs = every.filter((i) => i.pull_request && i.state === 'open')
  const cards = every.filter(looksCase)
  const numbers = new Set(cards.map((i) => i.number))
  const listed = new Set()

  for (const issue of cards.filter((i) => i.state === 'open')) {
    const comments = issue.comments > 0 ? all(api, `${issuePath(repo, issue.number)}/comments`) : []
    const card = readCard({ ...issue, labels: labelsOf(issue) }, comments, repo)
    if (!card.ok) {
      add('カードが読めない', issue.number, card.error)
      continue
    }
    const newest = caseHistory(comments).at(-1)
    const bodyRows = parseTable(issue.body).rows
    if (card.behind) add('本文が古い', issue.number, `本文は版 ${bodyRows['版']}、履歴の最新は版 ${newest.rev}（repair で戻す）`)
    else if (!newest) add('履歴がない', issue.number, '次の更新のときに、いまの内容から記録される')
    else if (newest.rev < card.rev) add('履歴が足りない', issue.number, `本文は版 ${card.rev}、履歴の最新は版 ${newest.rev}`)
    else if (!sameRows(newest.rows, bodyRows)) add('本文が履歴と違う', issue.number, '人が画面で直接直した可能性（戻さずに、次の更新で引き継ぐ）')
    if (caseHistory(comments).some((h) => h.edited)) add('履歴が書き換えられている', issue.number, '追記のあとに編集された履歴がある')
    for (const e of validateRows(card.rows)) add('書き方の誤り', issue.number, e)
    const hold = parseHold(comments)
    if (hold?.valid && card.phase !== '保留') add('保留の記録が残っている', issue.number, `再確認日 ${hold.recheck}。節目は「${card.phase}」`)
    if (['完了', '終了'].includes(card.phase)) add('閉じ忘れ', issue.number, `節目は「${card.phase}」`)
    for (const r of card.prs) listed.add(refKey(r))
    if (card.prs.length && ['進行中', 'AI待ち', '判断待ち'].includes(card.phase)) {
      const states = card.prs.map((r) => {
        try {
          return api('GET', `repos/${r.repo}/pulls/${r.number}`).state
        } catch {
          unread.push(`${r.repo}#${r.number}`)
          return null
        }
      })
      const refs = prs.some((p) => isTrusted(p.author_association) && caseRefs(p.body, repo).some((r) => refKey(r) === refKey({ repo, number: issue.number })))
      if (!refs && states.every((s) => s === 'closed')) add('関連 PR がすべて閉じている', issue.number, `節目は「${card.phase}」のまま。残りを確かめて更新する`)
    }
  }

  const byId = new Map()
  for (const i of cards) if (idOf(i)) byId.set(idOf(i), [...(byId.get(idOf(i)) ?? []), i.number])
  for (const [id, list] of byId) if (list.length > 1) add('識別名の重複', Math.min(...list), `${id}: ${list.map((n) => `#${n}`).join('、')}`)

  for (const pr of prs) {
    const refs = isTrusted(pr.author_association) ? caseRefs(pr.body, repo) : []
    const own = refs.filter((r) => r.repo.toLowerCase() === repo.toLowerCase() && numbers.has(r.number))
    if (own.some((r) => r.closing)) add('マージでカードが閉じる PR', pr.number, 'Closes などをやめて Refs にする')
    const linked = own.length > 0 || refs.some((r) => r.repo.toLowerCase() !== repo.toLowerCase()) || listed.has(refKey({ repo, number: pr.number }))
    if (!linked && !(isTrusted(pr.author_association) && declaresNoCase(pr.body))) add('カードのない PR', pr.number, pr.title)
  }
  return { findings, unread: [...new Set(unread)] }
}

/* ---------- コマンド ---------- */

const ghApi = (method, path, fields) => {
  try {
    const out = execFileSync('gh', ['api', '-X', method, path, ...(fields ? ['--input', '-'] : [])], {
      encoding: 'utf8', input: fields ? JSON.stringify(fields) : undefined, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
    })
    return out.trim() ? JSON.parse(out) : null
  } catch (e) {
    const text = String(e.stderr ?? e.message)
    const code = text.match(/HTTP (\d{3})/)?.[1]
    throw Object.assign(new Error(`${method} ${path}: ${code ? `HTTP ${code}` : '通信に失敗'}`), { denied: /^4(?!08|29)/.test(code ?? '') })
  }
}

function main(argv) {
  const [command, repo, ...rest] = argv
  const flags = {}
  const set = {}
  const words = []
  const bad = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--write') flags.write = true
    else if (/^--(?:id|title|session|issue|expect-rev|as|evidence|human-confirmed)$/.test(a)) flags[a.slice(2)] = rest[++i]
    else if (a.startsWith('--')) bad.push(a)
    else if (/^\d+$/.test(a)) words.push(Number(a))
    else if (a.includes('=')) set[a.slice(0, a.indexOf('=')).trim()] = a.slice(a.indexOf('=') + 1).trim()
    else bad.push(a)
  }
  const usage = (why) => {
    console.error(`${why}\n使い方は scripts/case.mjs の先頭にある（find・check・create・update・repair・close）`)
    return 2
  }
  const number = words[0]
  if (bad.length) return usage(`読めない引数: ${bad.join(' ')}`)
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) return usage('リポジトリ（owner/repo）の指定がない')
  if (['update', 'repair', 'close'].includes(command) && !number) return usage('カードの番号がない')
  if (['create', 'update', 'close'].includes(command) && flags.session !== '未取得' && !/^https:\/\/\S+$/.test(flags.session ?? '')) return usage('--session に、このセッションの URL か「未取得」が必要')
  if (flags.issue !== undefined && !/^\d+$/.test(flags.issue)) return usage('--issue は番号')
  if (set['版'] !== undefined) return usage('版は自動で増える')
  const input = { repo, number, set, session: flags.session, expectRev: flags['expect-rev'], now: new Date(), write: Boolean(flags.write) }
  const run = {
    find: () => ({ status: 'read', cases: findCases(ghApi, { repo, id: flags.id, title: flags.title }) }),
    check: () => ({ status: 'read', ...checkCases(ghApi, { repo }) }),
    create: () => createCase(ghApi, { ...input, title: flags.title, issue: flags.issue ? Number(flags.issue) : null }),
    update: () => updateCase(ghApi, input),
    repair: () => repairCase(ghApi, input),
    close: () => closeCase(ghApi, { ...input, as: flags.as, evidence: flags.evidence, humanConfirmed: flags['human-confirmed'] }),
  }[command]
  if (!run) return usage(`読めないコマンド: ${command}`)
  try {
    const result = run()
    console.log(JSON.stringify(result, null, 2))
    if (result.status === 'invalid') return 2
    return ['read', 'plan', 'written', 'skip'].includes(result.status) && !result.findings?.length && !result.unread?.length ? 0 : 1
  } catch (e) {
    const writing = !['find', 'check'].includes(command)
    console.log(JSON.stringify({ status: 'failed', reasons: [e.message, ...(writing ? ['書けたかどうかを確かめられない。作業は止めず、最後の報告に「案件カード未反映」と内容を書く'] : ['0 件とは扱わない'])] }, null, 2))
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exit(main(process.argv.slice(2)))
