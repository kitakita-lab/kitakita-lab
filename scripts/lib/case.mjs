/**
 * 案件カード（GitHub Issue）の読み取りと検査（harness/profiles/case.md）。
 * GitHub も git も呼ばない純粋な関数だけを置く。書き込みの手順は scripts/case.mjs、棚卸しの判定は inventory.mjs。
 *
 * カードは、Issue 本文の目印（CASE_START〜CASE_END）の内側にある「| 項目 | 値 |」の表。
 * GitHub の Issue 本文の更新は「読んだときから変わっていなければ書く」にできないため、更新のたびに、先に表の全体を
 * 履歴のコメントとして追記する。同じ版の履歴が 2 つあれば、id が一番小さい（先に書かれた）ものだけを有効とする。
 */

export const CASE_LABEL = 'case'
export const CASE_START = '<!-- kkl-case:start -->'
export const CASE_END = '<!-- kkl-case:end -->'
export const PHASES = ['進行中', '判断待ち', '実行待ち', '先方待ち', '確認待ち', 'AI待ち', '保留', '完了', '終了']
export const ROLES = ['経営・企画', '秘書', '開発', '制作', '経理', '未定']
export const FIELDS = ['識別名', '事業／プロジェクト', '担当業務', '節目', '判断すること', '次の工程', '期限', '完成条件', '関連 PR', '成果物', '再開先', '再開メモ', '版']
const LOG_RE = /^\s*<!-- kkl-case-log rev=(\d+) -->/
const TRUSTED = ['OWNER', 'MEMBER', 'COLLABORATOR']

/** 公開リポジトリでは誰でもコメントや Issue を書けるため、リポジトリに書き込める人のものだけをカード・履歴として扱う */
export const isTrusted = (association) => TRUSTED.includes(association)

/** YYYY-MM-DD の形で、暦の上で実在する日付か（2026-13-01・2026-02-30 は不可） */
export const isValidDate = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s ?? '')) return false
  const t = Date.parse(`${s}T00:00:00Z`)
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s
}

/** 目印の内側の表を読む。目印が 1 組でない・表がない・同じ項目が 2 つあるときは error（推測で読まない） */
export function parseTable(text) {
  const body = String(text ?? '')
  const starts = body.split(CASE_START).length - 1
  const ends = body.split(CASE_END).length - 1
  if (starts === 0 && ends === 0) return { error: '目印がない' }
  const s = body.indexOf(CASE_START)
  const e = body.indexOf(CASE_END)
  if (starts !== 1 || ends !== 1 || e < s) return { error: '目印が 1 組ではない' }
  const rows = {}
  for (const line of body.slice(s + CASE_START.length, e).split('\n')) {
    const m = line.trim().match(/^\|\s*([^|]+?)\s*\|\s*(.*?)\s*\|$/)
    if (!m || /^-+$/.test(m[1]) || m[1] === '項目') continue
    if (m[1] in rows) return { error: `「${m[1]}」の行が 2 つある` }
    rows[m[1]] = m[2]
  }
  return Object.keys(rows).length ? { rows } : { error: '表がない' }
}

const cell = (v) => String(v ?? '').trim().replace(/\r?\n/g, '<br>').replace(/\|/g, '／')

/** 表を目印ごと組み立てる。決まった項目を決まった順に並べ、知らない項目は後ろに残す（消さない） */
export function renderTable(rows) {
  const keys = [...FIELDS, ...Object.keys(rows).filter((k) => !FIELDS.includes(k))].filter((k) => k in rows)
  return [CASE_START, '| 項目 | 値 |', '|---|---|', ...keys.map((k) => `| ${k} | ${cell(rows[k])} |`), CASE_END].join('\n')
}

/** 本文の目印の内側だけを置き換える（外側は 1 文字も変えない） */
export function replaceTable(body, rows) {
  if (parseTable(body).error) throw new Error('案件カードの表が読めないため、書き換えない')
  return body.slice(0, body.indexOf(CASE_START)) + renderTable(rows) + body.slice(body.indexOf(CASE_END) + CASE_END.length)
}

export const sameRows = (a, b) => renderTable(a) === renderTable(b)

const REF = '(?:https://github\\.com/([\\w.-]+/[\\w.-]+)/(?:issues|pull)/|([\\w.-]+/[\\w.-]+)#|#)(\\d+)'
/** 「#12、owner/repo#34」や URL から番号を拾う。リポジトリの書かれていない番号は repo のものとする */
const refsIn = (text, repo) =>
  [...String(text ?? '').matchAll(new RegExp(REF, 'g'))].map((m) => ({ repo: m[1] ?? m[2] ?? repo, number: Number(m[3]) }))
export const refKey = (ref) => `${ref.repo}#${ref.number}`.toLowerCase()

/**
 * PR 本文から、案件カードへの参照を拾う（Refs #12・Refs owner/repo#12・「案件カード: #12」）。番号だけの言及は拾わない。
 * closing: マージと同時に Issue を閉じる書き方（Closes など）。カードには使わない決まりなので、点検で知らせる
 */
export function caseRefs(body, repo) {
  const list = `${REF}(?:\\s*[,、]\\s*${REF})*`
  const found = new Map()
  for (const m of String(body ?? '').matchAll(new RegExp(`(?:\\b(refs?|close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\b:?\\s+|案件カード\\s*[:：]\\s*)(?:${list})`, 'gi'))) {
    const closing = Boolean(m[1]) && !/^refs?$/i.test(m[1])
    for (const r of refsIn(m[0], repo)) found.set(refKey(r), { ...r, closing: closing || Boolean(found.get(refKey(r))?.closing) })
  }
  return [...found.values()]
}

/** 「案件カード: なし（理由）」と書かれた PR か。理由がなければ、書かれていないものとして扱う */
export const declaresNoCase = (body) => /^[ \t>*-]*案件カード[ \t]*[:：][ \t]*なし[ \t]*[（(][^）)\n]*[^）)\s][^）)\n]*[）)]/m.test(String(body ?? ''))

/** 「2027-01-03（会期の前日）」「2027-01-03（推定・会期の前日）」「未定」 */
export function parseCardDeadline(value) {
  const v = String(value ?? '').trim()
  if (v === '' || v === '未定') return null
  const m = v.match(/^(\d{4}-\d{2}-\d{2})\s*[（(]\s*(推定\s*[・、:：]?\s*)?(.+?)\s*[）)]$/)
  if (!m || !isValidDate(m[1])) return { invalid: true, source: '案件カード' }
  return { date: m[1], source: `案件カード・${m[3]}`, ...(m[2] ? { estimated: true } : {}) }
}

/** 節目の行を読む。決まった 9 つのどれでもなければ null */
export function parsePhase(value) {
  const m = String(value ?? '').trim().match(/^([^（(\s]+)\s*(?:[（(](.*)[）)])?$/)
  if (!m || !PHASES.includes(m[1])) return null
  const date = m[1] === '保留' ? m[2]?.match(/\d{4}-\d{2}-\d{2}/)?.[0] : null
  return { phase: m[1], recheck: isValidDate(date) ? date : null }
}

/**
 * 有効な履歴を、版の小さい順に返す。同じ版が複数あれば id が一番小さいものだけ。
 * 書き込める人のコメントで、表の「版」と目印の版が一致するものだけを数える。
 */
export function caseHistory(comments) {
  const byRev = new Map()
  for (const c of comments ?? []) {
    const rev = Number(String(c?.body ?? '').match(LOG_RE)?.[1])
    if (!rev || !isTrusted(c.author_association)) continue
    const { rows } = parseTable(c.body)
    if (!rows || rows['版'] !== String(rev)) continue
    const prev = byRev.get(rev)
    if (!prev || Number(c.id) < Number(prev.id)) {
      byRev.set(rev, { rev, id: c.id, rows, at: c.created_at ?? null, edited: Boolean(c.updated_at && c.created_at && c.updated_at !== c.created_at) })
    }
  }
  return [...byRev.values()].sort((a, b) => a.rev - b.rev)
}

/** 履歴のコメント。op は、通信に失敗したとき「自分の書き込みが届いていたか」を確かめるための印 */
export function renderLog({ rows, session, at, op, notes = [] }) {
  return [
    `<!-- kkl-case-log rev=${rows['版']} -->`,
    `<!-- kkl-case-op ${op} -->`,
    `案件カードの履歴（版 ${rows['版']}）。書き換えない・消さない。`,
    '',
    `- 更新したセッション: ${session}`,
    `- 時刻: ${at}`,
    ...notes.map((n) => `- ${cell(n)}`),
    '',
    renderTable(rows),
  ].join('\n')
}

/**
 * Issue を案件カードとして読む。返り値: null（カードではない） / { ok: false, error }（カードのはずだが読めない） / { ok: true, … }
 * 本文より新しい有効な履歴があれば、履歴の内容を使う（書き込みの途中で止まった・上書きされた更新を失わないため）。
 * issue: { body, labels（名前の配列）, author_association }。本文の作成者が書き込める人でなければ読まない
 */
export function readCard({ body, labels = [], author_association } = {}, comments = [], repo = '') {
  const text = String(body ?? '')
  const labelled = labels.includes(CASE_LABEL)
  const marked = text.includes(CASE_START) || text.includes(CASE_END)
  if (!labelled && !marked) return null
  const fail = (error) => ({ ok: false, error })
  if (!isTrusted(author_association)) return fail('リポジトリに書き込める人が作った Issue ではない')
  if (!marked) return fail('ラベルはあるが、本文に表がない')
  if (!labelled) return fail(`表はあるが、ラベル ${CASE_LABEL} がない`)
  const table = parseTable(text)
  if (table.error) return fail(table.error)
  if (!/^[1-9]\d*$/.test(table.rows['版'] ?? '')) return fail('版が読めない')
  const history = caseHistory(comments)
  const bodyRev = Number(table.rows['版'])
  const newest = history.at(-1)
  const behind = Boolean(newest) && newest.rev > bodyRev
  const rows = behind ? newest.rows : table.rows
  const phase = parsePhase(rows['節目'])
  if (!phase) return fail('節目が、決められた 9 つのどれでもない')
  if (!/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(rows['識別名'] ?? '')) return fail('識別名が、半角の英数字とハイフンではない')
  let since = null
  for (const h of [...history].reverse()) {
    if (parsePhase(h.rows['節目'])?.phase !== phase.phase) break
    since = h.at
  }
  return {
    ok: true,
    id: rows['識別名'],
    project: rows['事業／プロジェクト'] ?? '未定',
    role: rows['担当業務'] ?? '未定',
    ...phase,
    question: rows['判断すること'] ?? 'なし',
    next: rows['次の工程'] ?? '未定',
    deadline: parseCardDeadline(rows['期限']),
    goal: rows['完成条件'] ?? '未定',
    needsHuman: !/［記録で確認］$/.test(rows['完成条件'] ?? ''), // どちらとも書かれていなければ、人間の確認が要るものとして扱う
    prs: refsIn(rows['関連 PR'], repo),
    output: rows['成果物'] ?? 'なし',
    resume: /^https:\/\/\S+$/.test(rows['再開先'] ?? '') ? rows['再開先'] : null,
    memo: rows['再開メモ'] ?? '',
    rev: Number(rows['版']),
    since, // いまの節目になった時刻。履歴がなければ null
    behind,
    rows,
  }
}

const FORBIDDEN = [
  [/(^|[^\w.])@[A-Za-z0-9]/, '@ で始まる宛先（通知や AI の起動になりうる）'],
  [/[\w.+-]+@[\w-]+\.[A-Za-z]{2,}/, 'メールアドレス'],
  [/notion\.(?:so|site|com)/i, 'Notion の URL'],
  [/\b[0-9a-f]{32}\b|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/i, 'Notion のページ ID の形'],
  [/[¥￥$]\s*[0-9０-９]|[0-9０-９][0-9０-９,，.]*\s*[百千万億]*円|[0-9]\s*(?:JPY|USD)\b/i, '金額らしい表記'],
  [/\b(?:gh[opsur]_|github_pat_|sk-|xox[abp]-|AKIA)[A-Za-z0-9_-]{8,}/, '認証情報らしい文字列'],
  [/<!--|-->/, 'HTML のコメント（目印が壊れる）'],
]
/** 書いてはいけない内容。見つかった種類だけを返す（中身は返さない。記録に残さないため） */
export const forbiddenIn = (text) => FORBIDDEN.filter(([re]) => re.test(String(text ?? ''))).map(([, name]) => name)

/** 文章に出てくる、自分以外のリポジトリ（公開リポジトリに非公開の名前を書かないための確認に使う） */
export function otherRepos(text, repo) {
  const out = new Map()
  for (const m of String(text ?? '').matchAll(/github\.com\/([\w.-]+\/[\w.-]+)|(?<![\w./-])([\w.-]+\/[\w.-]+)#\d+/gi)) {
    const name = (m[1] ?? m[2]).replace(/\.git$/, '')
    if (name.toLowerCase() !== repo.toLowerCase()) out.set(name.toLowerCase(), name)
  }
  return [...out.values()]
}

/** 書き込む前に、表の全部の行を確かめる。返り値は直すべき点（なければ空） */
export function validateRows(rows, { today } = {}) {
  const errors = []
  const need = (ok, message) => ok || errors.push(message)
  for (const k of FIELDS) need(String(rows[k] ?? '').trim() !== '', `「${k}」が空（決まっていなければ「未定」「なし」「未取得」）`)
  for (const k of Object.keys(rows)) need(FIELDS.includes(k), `「${k}」という項目はない`)
  for (const [k, v] of Object.entries(rows)) for (const f of forbiddenIn(v)) errors.push(`「${k}」に${f}がある`)
  if (errors.length) return errors
  const phase = parsePhase(rows['節目'])
  const lines = String(rows['再開メモ']).split(/\r?\n|<br>/)
  const prs = rows['関連 PR']
  need(/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(rows['識別名']), '識別名は、半角の英数字とハイフン')
  need(ROLES.includes(rows['担当業務']), `担当業務は ${ROLES.join('／')}`)
  need(phase, `節目は ${PHASES.join('／')}`)
  if (phase?.phase === '保留') need(phase.recheck && (!today || phase.recheck > today), '保留は「保留（再確認 YYYY-MM-DD）」で、明日以降の日付')
  need((phase?.phase === '判断待ち') === (rows['判断すること'] !== 'なし'), '「判断すること」は、判断待ちのときだけ書く（ほかは「なし」）')
  need(!parseCardDeadline(rows['期限'])?.invalid, '期限は「YYYY-MM-DD（根拠）」「YYYY-MM-DD（推定・根拠）」「未定」')
  need(/［(?:記録で確認|人間の確認が必要)］$/.test(rows['完成条件']), '完成条件の終わりは［記録で確認］か［人間の確認が必要］')
  need(prs === 'なし' || (refsIn(prs, 'o/r').length > 0 && prs.replace(new RegExp(REF, 'g'), '').replace(/[\s、,]/g, '') === ''), '関連 PR は「#12、所有者/リポジトリ#34」か「なし」')
  need(rows['再開先'] === '未取得' || /^https:\/\/\S+$/.test(rows['再開先']), '再開先は URL か「未取得」')
  need(lines.length <= 3 && lines.join('').length <= 400, '再開メモは 3 行・400 字まで')
  return errors
}
