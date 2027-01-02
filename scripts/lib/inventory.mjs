/**
 * 週次タスク棚卸しの判定（.claude/skills/inventory/SKILL.md）。GitHub も git も呼ばない純粋な関数だけを置く。
 *
 * 開いている PR・Issue を「要判断」「保留中」「終了候補」「不明」に分け、期限・長期停止・今週の変化を付ける。
 * 判定は提案であり、クローズ・マージは行わない（人間が決める）。
 * 優先順位は「期限」→「影響」の順。経過日数は同順位を並べるときだけに使う（古いだけの案件を上に出さない）。
 * 期限は「明示」（人間が決めた・書かれたもの）と「推定」（会期などから AI が根拠付きで出したもの）を分け、明示を優先する。
 */
import { parseLedger, LEDGER_START, LEDGER_END } from './ledger.mjs'
import { caseRefs, declaresNoCase, isTrusted, isValidDate, refKey } from './case.mjs'

export { isValidDate }
export { readCard } from './case.mjs'

export const HOLD_MARK = '<!-- ai-hold -->'
export const DEADLINE_MARK = '<!-- ai-deadline -->'
export const CATEGORIES = ['要判断', '保留中', '終了候補', '不明']
export const CARD_CATEGORY = '進行・待ち' // 案件カードだけの区分。節目が分かっていて、いま本人の判断を待っていないもの
export const STALE_DAYS = 14 // これ以上更新がなければ「長期停止」
export const ABANDON_DAYS = 30 // 理由不明のまま、これ以上更新がなければ「終了候補」
export const NO_MERGE_GRACE_DAYS = 7 // 「マージしない」と書かれた PR を終了候補にするまでの日数
export const WEEK_DAYS = 7
export const CARD_QUIET_DAYS = 3 // 進行中・AI待ちのカードと関連 PR が、これ以上動かなければ知らせる
export const NUDGE_DAYS = 14 // 先方待ちがこれを超えたら、催促するかを聞く
export const LEDGER_QUIET_DAYS = 1 // 台帳が作業中でも、これ以上更新がなければ AI が止まったとみなす（1 回の作業の上限は 3 時間。docs/AUTOPILOT.md §9）
export const DUE_SOON_DAYS = 7 // 期限まで、この日数以内なら「期限間近」（緊急）
export const ESTIMATED_SOON_DAYS = 14 // 推定の期限は準備にかかる日数を含まない「遅くとも」の日なので、早めに出す
export const IMPACTS = ['高', '不明', '中', '低'] // 並べる順。未評価（不明）は中より上に置き、情報不足を隠さない
export const MAX_DECISIONS = 5 // 判断事項の通常の上限。緊急の案件は上限を超えても省略しない

const DAY = 86_400_000
const toDate = (s) => (s ? new Date(s) : null)
const days = (from, to) => Math.floor((to.getTime() - from.getTime()) / DAY)
const dateOnly = (d) => d.toISOString().slice(0, 10)
/** 日本時間の日付（YYYY-MM-DD）。期限・再確認日は日本時間の日付で比べる */
export const jstDate = (d) => dateOnly(new Date(d.getTime() + 9 * 3_600_000))
const dateDiff = (a, b) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY) // a - b（日）

/** 行の中だけで「名前: 値」を読む（空欄のとき次の行を値として取り込まない）。空欄は null */
const field = (body, name) =>
  String(body ?? '').match(new RegExp(`^[ \\t>*-]*${name}[ \\t]*[:：][ \\t]*(.*?)[ \\t]*$`, 'm'))?.[1] || null

/**
 * 印（mark）のあるコメントのうち、最新（作成日時）を返す。記録は追記だけで残す決まりなので、
 * 作成後に編集されたもの（updated_at が created_at と違う）は edited として知らせる。
 * comments: [{ id, body, created_at, updated_at }]（GitHub の issue comments の形）
 */
export function latestRecord(comments, mark) {
  const marked = (comments ?? []).filter((c) => typeof c?.body === 'string' && c.body.includes(mark))
  if (marked.length === 0) return null
  const sorted = [...marked].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
  const latest = sorted.at(-1)
  return {
    id: latest.id ?? null,
    body: latest.body,
    recordedAt: latest.created_at,
    edited: Boolean(latest.updated_at && latest.created_at && latest.updated_at !== latest.created_at),
    count: marked.length,
  }
}

/**
 * 保留の記録（人間の指示で AI が PR・Issue に追記するコメント）を読む。形式:
 *
 *   <!-- ai-hold -->
 *   保留理由: 印刷担当の回答待ち
 *   再確認日: 2026-11-20
 *
 * 保留理由・再確認日（YYYY-MM-DD）のどちらかが読めないものは保留として扱わない。「再確認日: 解除」で解除。
 */
export function parseHold(comments) {
  const rec = latestRecord(comments, HOLD_MARK)
  if (!rec) return null
  const reason = field(rec.body, '保留理由')
  const recheck = field(rec.body, '再確認日')
  const base = { id: rec.id, recordedAt: rec.recordedAt, edited: rec.edited, count: rec.count }
  if (recheck === '解除') return { ...base, released: true }
  return { ...base, reason, recheck, valid: Boolean(reason) && isValidDate(recheck) }
}

/**
 * 期限を読む。書かれたものだけを使う（推測しない）。優先順:
 *   1. 期限の記録のコメント（<!-- ai-deadline --> と「期限: YYYY-MM-DD」。人間の指示で追記。「期限: 解除」で取り消し）
 *   2. 案件カードの「期限」の行（カードのある Issue だけ。「推定」と書かれたものは推定として扱う）
 *   3. 本文の「期限: YYYY-MM-DD」の行
 *   4. マイルストーンの期日（due_on）
 * 返り値: { date, source } / { invalid: true, source } / null（期限不明）
 */
export function parseDeadline({ body, comments, milestone, card } = {}) {
  const rec = latestRecord(comments, DEADLINE_MARK)
  if (rec) {
    const v = field(rec.body, '期限')
    if (v === '解除') return null
    return isValidDate(v) ? { date: v, source: '期限の記録', edited: rec.edited } : { invalid: true, source: '期限の記録' }
  }
  if (card?.ok && card.deadline) return card.deadline
  const fromBody = field(body, '期限')
  if (fromBody) return isValidDate(fromBody) ? { date: fromBody, source: '本文' } : { invalid: true, source: '本文' }
  if (milestone?.due_on) return { date: jstDate(new Date(milestone.due_on)), source: `マイルストーン「${milestone.title ?? ''}」` }
  return null
}

/**
 * 「2027/1/4〜6」「2027-01-04〜06」のような年つきの会期を読む。年がなければ読まない（年を補わない）。
 * 終わりにも年があれば使う（「2026-12-30〜2027-01-02」）。書かれていない年は補わず、読めない形は null
 * 返り値: { start, end } / null
 */
export function parsePeriod(text) {
  const m = String(text ?? '').match(/(\d{4})[/\-年](\d{1,2})[/\-月](\d{1,2})日?\s*[〜～~]\s*(?:(?:(\d{4})[/\-年])?(\d{1,2})[/\-月])?(\d{1,2})(?!\d)/)
  if (!m) return null
  const iso = (mo, d, y = m[1]) => `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`
  const start = iso(m[2], m[3])
  const end = iso(m[5] ?? m[2], m[6], m[4])
  return isValidDate(start) && isValidDate(end) && start <= end ? { start, end } : null
}

/** 会期から推定の期限（初日の前日＝遅くともこの日まで）を出す。会期が終わっていれば出さない */
export function estimateDeadline(period, now) {
  if (!period || period.end < jstDate(now)) return null
  const eve = dateOnly(new Date(Date.parse(`${period.start}T00:00:00Z`) - DAY))
  return { date: eve, source: `会期初日 ${period.start} の前日`, estimated: true }
}

/** 期限の状態。overdue（超過）・soon（明示は DUE_SOON_DAYS、推定は ESTIMATED_SOON_DAYS 日以内）・later・unknown（期限不明） */
export function deadlineStatus(deadline, now) {
  if (!isValidDate(deadline?.date)) return { state: 'unknown', daysLeft: null, urgent: false }
  const daysLeft = dateDiff(deadline.date, jstDate(now))
  const state = daysLeft < 0 ? 'overdue' : daysLeft <= (deadline.estimated ? ESTIMATED_SOON_DAYS : DUE_SOON_DAYS) ? 'soon' : 'later'
  return { state, daysLeft, urgent: state !== 'later' }
}

/**
 * PR 本文から、同じリポジトリの Issue 番号への参照（Refs #12・Issue #12・github.com/<repo>/issues/12）を拾う。
 * URL は owner/repo が repo と一致するものだけ（別のリポジトリの Issue をまとめない）。repo がなければ URL は拾わない。
 */
export function linkedIssues(body, repo) {
  const out = new Set()
  const text = String(body ?? '')
  for (const m of text.matchAll(/(?:\b(?:Refs|Closes|Fixes|Resolves)\s+|Issue\s*)#(\d+)/gi)) out.add(Number(m[1]))
  for (const m of text.matchAll(/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)/gi)) {
    if (repo && m[1].toLowerCase() === repo.toLowerCase()) out.add(Number(m[2]))
  }
  return [...out]
}

// タイトルに書かれていれば強い印。本文は「AI はマージしない」のような一般的な記述と区別するため、強い言い方だけを見る
const NO_MERGE_TITLE = /マージしない|マージ禁止|レビュー用|実習用/
const NO_MERGE_BODY = /実習用\s*PR|この\s*PR\s*は(?:レビュー用|マージしない)/
const ASKS_HUMAN = /マージ前に(?:人間が)?判断|人間の判断待ち|承認待ち|判断待ち|最終承認/

// 台帳の工程が、人間の番（停止・人の判断や操作を待つ）を示す書き方。「Codex 待ち」「CI 待ち」「プレビュー確認待ち」は AI の番なので含めない
const LEDGER_ASKS = /停止|中断|承認待ち|判断待ち|(?:人間|代表|本人)[^、。（）]*待ち/

/**
 * 進捗台帳から、いまが人間の番か AI の番かを読む。台帳がある PR は、本文の言葉より台帳を優先する（本文には「この後、最終承認を受ける」のような予定も書かれるため）。
 * 工程数は決め打ちしない（15/15・10/10 など）。工程と停止理由が食い違うときは、見落とさないように人間の番とみなす。
 * 返り値: { turn: 'human', reason } / { turn: 'ai', reason } / { turn: null, reason }（台帳はあるが読めない。本文の言葉で判定する） / null（台帳がない）
 */
export function readLedgerTurn(body) {
  const text = String(body ?? '')
  const ledger = parseLedger(text)
  if (!ledger) return text.includes(LEDGER_START) || text.includes(LEDGER_END) ? { turn: null, reason: '進捗台帳が壊れていて読めない（本文の記載で判定）' } : null
  const step = ledger.rows['工程'] ?? ''
  const stop = ledger.rows['停止理由'] ?? ''
  const m = step.match(/(\d+)\s*\/\s*(\d+)/)
  // 「なし」と、引き継ぎの記録（§4）は停止ではない。ただし「なし（最終承認待ち）」のように待ちが書かれていれば停止とみなす
  const stopped = (stop !== '' && !/^(?:なし|引き継|[-—])/.test(stop)) || /承認待ち|判断待ち/.test(stop)
  const why = stopped ? `（停止理由: ${stop}）` : ''
  if (LEDGER_ASKS.test(step) || (m && Number(m[1]) >= Number(m[2]))) return { turn: 'human', reason: `台帳: ${step}${why}` }
  if (stopped) return { turn: 'human', reason: `台帳: ${step || '工程の記載なし'}${why}` }
  if (/^CAPPED/.test(ledger.rows['Codex'] ?? '')) return { turn: 'human', reason: `台帳: ${step}（Codex: ${ledger.rows['Codex']}）` }
  if (!m) return { turn: null, reason: '進捗台帳の工程が読めない（本文の記載で判定）' }
  return { turn: 'ai', reason: `台帳: ${step}` }
}

/** AI が作業中でも判断事項に出すとき（期限が迫った・表が判断待ち）の推奨 */
const WORKING_BUT_DECIDE = 'AI が作業中。急がせる・範囲を減らす・期限を見直すなど、進め方を決める'

/** 一致した箇所を含む行を、記号を除いて 60 字までにして返す（報告で理由を示すため） */
export function snippet(text, re) {
  const hit = String(text ?? '').split('\n').find((l) => re.test(l))
  if (!hit) return null
  const clean = hit.replace(/[#>*`|_]+/g, ' ').replace(/\s+/g, ' ').trim()
  return clean.length > 60 ? `${clean.slice(0, 60)}…` : clean
}

const deadlineText = (deadline, st) => {
  if (deadline?.invalid) return `期限不明（${deadline.source}の期限が YYYY-MM-DD で読めない）`
  if (st.state === 'unknown') return '期限不明'
  if (deadline.estimated) return `推定期限 ${deadline.date}（${st.daysLeft < 0 ? `${-st.daysLeft} 日超過` : `あと ${st.daysLeft} 日`}・根拠: ${deadline.source}）`
  if (st.state === 'overdue') return `期限超過 ${-st.daysLeft} 日（${deadline.date}・${deadline.source}）`
  return `期限 ${deadline.date}（あと ${st.daysLeft} 日・${deadline.source}）`
}

/**
 * 1 件を判定する。
 * item: { kind: 'pr'|'issue'|'case'（PR・Issue のない案件。Notion の表から）, title, body, draft?, created_at, updated_at, hold?, deadline? }
 * now: Date
 */
export function classifyItem(item, now) {
  if (item.kind === 'issue' && item.card?.ok) return classifyCard(item, now)
  const created = toDate(item.created_at)
  const updated = toDate(item.updated_at) ?? created
  const idleDays = updated ? days(updated, now) : null
  const ageDays = created ? days(created, now) : null
  const isNew = ageDays !== null && ageDays < WEEK_DAYS
  const changed = !isNew && idleDays !== null && idleDays < WEEK_DAYS
  const title = String(item.title ?? '')
  const body = String(item.body ?? '')
  const ledger = item.kind === 'pr' ? readLedgerTurn(body) : null
  const asks = ASKS_HUMAN.test(body) || ASKS_HUMAN.test(title)
  const asksText = asks ? snippet(title, ASKS_HUMAN) ?? snippet(body, ASKS_HUMAN) : null
  const hold = item.hold && !item.hold.released ? item.hold : null
  const deadline = item.deadline ?? null
  const due = deadlineStatus(deadline, now)
  const reasons = []
  let category
  let working = false // AI が作業中（台帳で確かめられたときだけ）

  if (hold?.valid && hold.recheck > jstDate(now) && (!due.urgent || deadline.estimated)) {
    category = '保留中'
    reasons.push(`保留理由: ${hold.reason}（再確認日 ${hold.recheck}${hold.recordedAt ? `・記録から ${days(new Date(hold.recordedAt), now)} 日` : ''}）`)
  } else if (hold?.valid) {
    category = '要判断'
    reasons.push(
      hold.recheck > jstDate(now)
        ? `保留中だが期限が近い（保留理由: ${hold.reason}・再確認日 ${hold.recheck}）`
        : `保留の再確認日 ${hold.recheck} になった（保留理由: ${hold.reason}）`,
    )
  } else if (/\[TEST\]|テスト用|検証用/.test(title) || ((NO_MERGE_TITLE.test(title) || NO_MERGE_BODY.test(body)) && ageDays >= NO_MERGE_GRACE_DAYS)) {
    category = '終了候補'
    reasons.push(/\[TEST\]|テスト用|検証用/.test(title) ? 'テスト・検証用' : `「${snippet(title, NO_MERGE_TITLE) ?? snippet(body, NO_MERGE_BODY)}」と書かれ、作成から ${ageDays} 日たった`)
  } else if (ledger?.turn === 'human') {
    category = '要判断'
    reasons.push(ledger.reason)
  } else if (ledger?.turn === 'ai' && idleDays !== null && idleDays >= LEDGER_QUIET_DAYS) {
    category = '要判断'
    reasons.push(`${ledger.reason} のまま ${idleDays} 日更新がない（AI が途中で止まった可能性）`)
  } else if (ledger?.turn === 'ai' && idleDays !== null) {
    category = '不明'
    working = true
    reasons.push(`${ledger.reason}（AI が作業中）`)
    if (asks) reasons.push(`「${asksText}」とあるが、台帳が作業中のため判断待ちとみなさない`)
  } else if (asks) {
    category = '要判断'
    reasons.push(`判断待ちの記載: 「${asksText}」`)
  } else if (idleDays !== null && idleDays >= ABANDON_DAYS && !due.urgent) {
    category = '終了候補'
    reasons.push(`停止理由の記載がないまま ${idleDays} 日更新なし`)
  } else {
    category = '不明'
    reasons.push('停止理由・判断待ちの記載が見つからない')
  }
  if (item.kind === 'issue' && item.card) {
    // 読めないカードは、終了候補にも、ほかの PR の下にも隠さない
    if (category === '終了候補') category = '不明'
    reasons.unshift(`案件カードが読めない（${item.card.error}）`)
  }
  if (ledger && ledger.turn === null) reasons.push(ledger.reason)
  if (hold && !hold.valid) reasons.push(hold.unreadable ? '閉じた案件の保留の記録を取得できなかった' : '保留の記録があるが、保留理由か再確認日（実在する YYYY-MM-DD）が読めない')
  if (!hold && item.wait === '保留') reasons.push('Notion の表は「保留」だが、再確認日の記録がない')
  if (item.hold?.edited) reasons.push('最新の保留の記録が作成後に編集されている（記録は追記で残す決まり）')
  if (deadline?.edited) reasons.push('最新の期限の記録が作成後に編集されている')

  const stale = category !== '保留中' && idleDays !== null && idleDays >= STALE_DAYS
  if (stale) reasons.push(`${idleDays} 日更新なし（長期停止）`)

  const recommend = working ? (due.urgent ? WORKING_BUT_DECIDE : 'AI の作業が終わるまで待つ（判断は不要）') : {
    要判断: '続行（マージ等の判断）・保留（理由と再確認日を記録）・クローズのどれかを選ぶ',
    保留中: '再確認日まで判断不要',
    終了候補: 'クローズを推奨（実施は人間）。続けるなら保留理由を記録する',
    不明: '続行するか、保留理由と再確認日を記録する',
  }[category]

  return {
    category,
    reasons,
    idleDays,
    ageDays,
    isNew,
    changed,
    stale,
    working,
    recommend,
    hold,
    deadline,
    due: { ...due, text: deadlineText(deadline, due) },
  }
}

const CARD_WAIT = { 進行中: 'AI', AI待ち: 'AI', 判断待ち: '判断', 実行待ち: '実行', 先方待ち: '先方', 確認待ち: '確認', 保留: '保留', 完了: 'AI', 終了: 'AI' }
const BEHIND_PHASES = ['進行中', 'AI待ち', '完了', '終了'] // PR が人の番なら、節目のほうが古いとみなすもの

/**
 * 案件カードを判定する。区分と待ち先は「節目」の行だけで決め、ほかの行や本文の言葉では決めない。
 * links: 結び付いた PR。{ ref, state: 'open'|'closed'|'unknown'（リポジトリを取得できていない）, entry?: 判定済みの PR }
 */
export function classifyCard(item, now, links = []) {
  const { card } = item
  const today = jstDate(now)
  const open = links.filter((l) => l.state === 'open')
  const created = toDate(item.created_at)
  const moved = [item.updated_at ?? item.created_at, ...open.map((l) => l.entry?.updated_at)].filter(Boolean).sort().at(-1)
  const idleDays = moved ? days(new Date(moved), now) : null
  const ageDays = created ? days(created, now) : null
  const isNew = ageDays !== null && ageDays < WEEK_DAYS
  const since = toDate(card.since ?? item.updated_at)
  const phaseDays = since ? days(since, now) : 0
  const phase = card.phase
  const waiting = phase === '確認待ち'
  const reasons = []
  const say = (text) => reasons.push(text)

  const allClosed = links.length > 0 && links.every((l) => l.state === 'closed') && !['完了', '終了'].includes(phase)
  // 人の番の PR・止まった PR・保留の再確認日が来た PR。カードの内訳に入れても隠さない
  const calling = open.filter((l) => l.entry?.category === '要判断' && (readLedgerTurn(l.entry.body)?.turn || l.entry.hold?.valid))
  const stalePhase = calling.some((l) => readLedgerTurn(l.entry.body)?.turn === 'human')

  // 保留の記録のコメントが、カードの節目より優先
  const comment = item.hold ?? null
  const hold = comment?.valid
    ? comment
    : phase === '保留' && !comment?.released
      ? { reason: card.next, recheck: card.recheck, valid: Boolean(card.recheck) }
      : null
  let deadline = item.deadline ?? null
  // PR の明示の期限のほうが早ければ、そちらを使う（急ぐ PR をカードの下に隠さない）。人間が決めた期限の記録がカードにあれば、それに従う。
  // 確認待ちの期限は「確認できる日」なので、PR の期限とは比べない
  if (!waiting && (!deadline || deadline.source?.startsWith('案件カード'))) {
    const first = open.map((l) => l.entry).filter((e) => isValidDate(e?.deadline?.date) && !e.deadline.estimated).sort((a, b) => a.deadline.date.localeCompare(b.deadline.date))[0]
    if (first && !(isValidDate(deadline?.date) && !deadline.estimated && deadline.date <= first.deadline.date)) deadline = { ...first.deadline, source: `PR #${first.number} の${first.deadline.source}` }
  }
  let due = deadlineStatus(deadline, now)
  let dueText = deadlineText(deadline, due)

  let category = CARD_CATEGORY
  let recommend = '判断は不要'
  if (hold?.valid && hold.recheck > today && (!due.urgent || deadline.estimated)) {
    category = '保留中'
    recommend = '再確認日まで判断不要'
    say(`保留理由: ${hold.reason}（再確認日 ${hold.recheck}）`)
    if (phase !== '保留') say(`カードの節目は「${phase}」だが、保留の記録が優先`)
  } else if (hold?.valid) {
    category = '要判断'
    recommend = '続ける・保留を延ばす・やめるのどれかを選ぶ'
    say(hold.recheck > today ? `保留中だが期限が近い（保留理由: ${hold.reason}・再確認日 ${hold.recheck}）` : `保留の再確認日 ${hold.recheck} になった（保留理由: ${hold.reason}）`)
  } else if (phase === '保留') {
    category = '要判断'
    recommend = '再確認日を決めるか、続ける・やめるを選ぶ'
    say(comment?.released ? '保留の記録は解除されたが、カードの節目が「保留」のまま' : 'カードは「保留」だが、再確認日がない')
  } else if (phase === '判断待ち') {
    category = '要判断'
    recommend = '「判断すること」に答える'
    say(`カードの節目: 判断待ち（${card.question}）`)
  } else if (BEHIND_PHASES.includes(phase) && calling.length) {
    category = '要判断'
    recommend = '続行（マージ等の判断）・保留・やめるのどれかを選ぶ'
    for (const l of calling) say(`${l.ref}: ${l.entry.reasons[0]}`)
    if (stalePhase) say(`カードの節目が古い（「${phase}」のまま）`)
  } else if (['進行中', 'AI待ち'].includes(phase) && idleDays !== null && idleDays >= CARD_QUIET_DAYS) {
    category = '要判断'
    recommend = '再開先のセッションで続きを頼むか、保留にする'
    say(`カードの節目: ${phase}。${idleDays} 日 記録が動いていない`)
  } else if (phase === '先方待ち' && phaseDays > NUDGE_DAYS) {
    category = '要判断'
    recommend = '催促するかを決める'
    say(`先方待ちが ${phaseDays} 日。催促するか`)
  } else if (['完了', '終了'].includes(phase)) {
    recommend = '次に作業する AI が、記録を確かめて閉じる（判断は不要）'
    say(`カードの節目は「${phase}」だが、Issue が開いている`)
  } else {
    say(allClosed && ['進行中', 'AI待ち'].includes(phase) ? '節目の更新待ち' : `カードの節目: ${phase}`)
    if (['先方待ち', 'AI待ち', '進行中'].includes(phase) && due.urgent) recommend = phase === '先方待ち' ? '期限が近い。催促するかを決める' : WORKING_BUT_DECIDE
  }
  if (allClosed) say('PR は終了・残りの確認が必要')

  // 確認待ち: 確認できる日（カードの期限。なければ会期の終わり）を過ぎた最初の週だけ聞く。質問した記録は書かず、日付だけから決める
  let asked = false
  let confirmFrom = null
  if (waiting && category === CARD_CATEGORY) {
    const day = (isValidDate(deadline?.date) && !(deadline.estimated && item.period) ? deadline.date : null) ?? item.period?.end ?? null
    const next = day ? dateOnly(new Date(Date.parse(`${day}T00:00:00Z`) + DAY)) : null
    const entered = since ? jstDate(since) : null
    confirmFrom = [next, entered].filter(Boolean).sort().at(-1) ?? today
    asked = dateDiff(today, confirmFrom) >= WEEK_DAYS
    due = { state: day ? 'later' : 'unknown', daysLeft: day ? dateDiff(day, today) : null, urgent: false }
    dueText = day ? `確認できる日 ${day}` : '確認できる日の記載なし'
    recommend = '事実だけを答える'
  }

  if (card.behind) say('本文が履歴より古いため、履歴の内容を使った（次に作業する AI が直す）')
  if (comment && !comment.released && !comment.valid) say(comment.unreadable ? '保留の記録を取得できなかった' : '保留の記録があるが、保留理由か再確認日が読めない')
  if (comment?.edited) say('最新の保留の記録が作成後に編集されている（記録は追記で残す決まり）')
  if (item.deadline?.edited) say('最新の期限の記録が作成後に編集されている')

  return {
    category,
    reasons,
    idleDays,
    ageDays,
    isNew,
    changed: !isNew && idleDays !== null && idleDays < WEEK_DAYS,
    stale: idleDays !== null && idleDays >= STALE_DAYS && category !== '保留中' && ['進行中', 'AI待ち', '判断待ち'].includes(phase),
    working: category === CARD_CATEGORY && ['進行中', 'AI待ち'].includes(phase) && !allClosed,
    recommend,
    hold,
    deadline,
    due: { ...due, text: dueText },
    wait: category === '保留中' ? '保留' : CARD_WAIT[phase],
    asked,
    confirmFrom,
    prsClosed: allClosed,
  }
}

/**
 * 案件カードと PR の結び付き。PR 本文の「Refs 所有者/リポジトリ#番号」と、カードの「関連 PR」の両方で結ぶ。
 * 公開リポジトリでは誰でも PR を作れるため、PR 本文の記載は、書き込める人の PR のものだけを使う。
 * 返り値: { cards: キー → カードの Issue, byPr: PR のキー → カードのキーの配列 }（キーは小文字の owner/repo#番号。読めないカードも含む）
 */
function cardLinks(items) {
  const cards = new Map(items.filter((it) => it.kind === 'issue' && it.card).map((it) => [refKey(it), it]))
  const byPr = new Map()
  const link = (pr, key) => byPr.set(pr, [...new Set([...(byPr.get(pr) ?? []), key])])
  for (const [key, it] of cards) for (const ref of it.card.ok ? it.card.prs : []) link(refKey(ref), key)
  for (const it of items) {
    if (it.kind !== 'pr' || !isTrusted(it.author_association)) continue
    for (const ref of caseRefs(it.body, it.repo)) if (cards.has(refKey(ref))) link(refKey(it), refKey(ref))
  }
  return { cards, byPr }
}

/** 件数に数える 1 件か（PR にまとめた Issue と、案件カードの内訳になった PR は数えない） */
export const isMain = (it) => it.pairedPr === null && !it.pairedCase

/**
 * 全件を判定し、Issue を同じリポジトリで参照している開いた PR の下にまとめる。
 * ただし次の Issue はまとめずに単独で表示する（PR の区分に隠れて判断事項から消えないようにする）:
 *   - 自分の保留・期限の記録（または本文の期限）、または PR と違う待ち先（表の節目）を持つ
 *   - 自分は「要判断」なのに、まとめ先の PR が「要判断」でない（保留中・終了候補・不明）
 * 案件カードは 1 枚を 1 件とし、結び付いた PR を内訳（links）にする。PR には pairedCase（まとめ先のカード）が付く。
 * items: [{ repo, kind, number, title, body, draft, created_at, updated_at, url, hold, deadline, author_association, card }]
 * fetched: 取得できたリポジトリ（ここにないリポジトリの PR は、開いているか分からないものとして扱う）
 * caseRepos: 案件カードを使うリポジトリ。カードに結び付かない開いた PR に noCard を付ける
 */
export function buildInventory(items, now, { fetched = [], caseRepos = [] } = {}) {
  // 同じ番号の案件が 2 回届いたら（取得中に一覧が動いた・対象の重複）、更新の新しい 1 件だけを使う
  const latest = new Map()
  const unique = []
  for (const it of items) {
    const key = it.kind === 'case' || it.number === null ? null : `${it.repo}#${it.number}`
    const at = key === null ? undefined : latest.get(key)
    if (at === undefined) latest.set(key, unique.push(it) - 1)
    else if (String(it.updated_at ?? '') > String(unique[at].updated_at ?? '')) unique[at] = it
  }
  const { cards, byPr } = cardLinks(unique)
  const got = new Set(fetched.map((r) => r.toLowerCase()))
  const usesCases = new Set(caseRepos.map((r) => r.toLowerCase()))
  const judged = unique.map((it) => {
    if (it.kind === 'issue' && it.card?.ok) return it // 結び付いた PR の判定が要るので、下で判定する
    const c = classifyItem(it, now)
    // AI が作業中の案件は、判断事項ではなく「待つだけのもの」に出す（表に待ち先があれば、そちらに従う）
    // 逆に、台帳から人の番だと分かった PR は、表が「AI待ち」のままでも判断事項に出す（GitHub の記録を正とする）
    const back = it.wait === 'AI' && it.kind === 'pr' && c.category === '要判断' && Boolean(readLedgerTurn(it.body)?.turn)
    const entry = { ...it, ...c, ...(c.working && !it.wait ? { wait: 'AI' } : back ? { wait: '判断' } : {}) }
    return entry.working && needsDecision(entry) ? { ...entry, recommend: WORKING_BUT_DECIDE } : entry // 判断事項に「判断は不要」と書かない
  })
  const openPrs = new Map(judged.filter((it) => it.kind === 'pr').map((it) => [refKey(it), it]))
  const classified = judged.map((it) => {
    if (it.kind === 'pr') {
      const keys = byPr.get(refKey(it)) ?? []
      const home = keys.map((k) => cards.get(k)).find((c) => c.card.ok)
      const noCard = usesCases.has(it.repo.toLowerCase()) && keys.length === 0 && !(isTrusted(it.author_association) && declaresNoCase(it.body))
      return { ...it, ...(home ? { pairedCase: `${home.repo}#${home.number}` } : {}), ...(noCard ? { noCard } : {}) }
    }
    if (it.kind !== 'issue' || !it.card?.ok) return it
    const key = refKey(it)
    const links = [...byPr].filter(([, to]) => to.includes(key)).map(([pr]) => {
      const entry = openPrs.get(pr)
      const [name, n] = pr.split('#')
      const ref = entry ? { repo: entry.repo, number: entry.number } : it.card.prs.find((p) => refKey(p) === pr) ?? { repo: name, number: Number(n) }
      return { ref: `${ref.repo}#${ref.number}`, state: entry ? 'open' : got.has(name) ? 'closed' : 'unknown', entry }
    })
    const c = classifyCard(it, now, links)
    return { ...it, ...c, links: links.map(({ ref, state, entry }) => ({ ref, state, ...(entry ? { category: entry.category, reason: entry.reasons[0], url: entry.url ?? null } : {}) })) }
  })
  const prLinks = new Map() // `${repo}#${issue}` -> PR 番号。複数の PR が参照するときは、保留中でない PR を優先する（動いている案件を保留に隠さない）
  for (const held of [true, false]) {
    for (const it of classified) {
      if (it.kind !== 'pr' || (it.category === '保留中') !== held) continue
      for (const n of linkedIssues(it.body, it.repo)) if (!cards.has(refKey({ repo: it.repo, number: n }))) prLinks.set(`${it.repo}#${n}`, it.number)
    }
  }
  const prs = new Map(classified.filter((it) => it.kind === 'pr').map((it) => [`${it.repo}#${it.number}`, it]))
  const entries = classified.map((it0) => {
    let it = it0
    const pr = it.kind === 'issue' ? prLinks.get(`${it.repo}#${it.number}`) ?? null : null
    const direct = prs.get(`${it.repo}#${pr}`)
    // まとめ先の PR が案件カードの内訳なら、一覧に出るのはカードなので、隠れないかをカードと比べる
    const parent = direct?.pairedCase ? classified.find((c) => c.kind === 'issue' && `${c.repo}#${c.number}` === direct.pairedCase) : direct
    // 保留中の PR に含まれる Issue は、書かれた記録（表の待ち先・明示の期限）だけを自分のものとみなす。会期から推した待ち先や期限では、保留から呼び戻さない
    const held = parent?.category === '保留中'
    const ownWait = held ? Boolean(it.tableWait) && it.tableWait !== '保留' : Boolean(it.wait) && it.wait !== parent?.wait
    const ownDeadline = Boolean(it.deadline) && !(held && it.deadline.estimated)
    const ownRecord = Boolean((it.hold && !it.hold.released) || ownDeadline || ownWait)
    // 保留中の PR に含まれる Issue は、保留の一覧に出す（隠さないが、判断事項として再通知もしない）
    if (pr !== null && !ownRecord && parent.category === '保留中') {
      it = { ...it, category: '保留中', reasons: [`PR #${pr} の保留に含む`], recommend: '再確認日まで判断不要', stale: false }
      return { ...it, pairedPr: null }
    }
    const hidden = it.category === '要判断' && parent?.category !== '要判断'
    return { ...it, pairedPr: pr !== null && !ownRecord && !hidden ? pr : null }
  })
  // まとめた Issue の影響が PR より大きい（または未評価）なら、PR に引き継ぐ（影響「低」の PR と一緒に隠さない）
  const raised = entries.map((it) => {
    if (it.kind !== 'pr') return it
    const top = entries.filter((e) => e.repo === it.repo && e.pairedPr === it.number).sort((a, b) => impactRank(a) - impactRank(b))[0]
    return top && impactRank(top) < impactRank(it) ? { ...it, impact: top.impact ?? '不明', why: `関連 Issue #${top.number}: ${top.why ?? '影響が未評価'}` } : it
  })
  // 内訳の PR に付いた影響の評価は、カードに引き継ぐ（「高」「中」だけ。評価のない PR や「低」で、カードの順位を変えない）
  return raised.map((it) => {
    if (it.kind !== 'issue' || !it.card?.ok) return it
    const top = raised.filter((e) => e.pairedCase === `${it.repo}#${it.number}` && ['高', '中'].includes(e.impact ?? '')).sort((a, b) => impactRank(a) - impactRank(b))[0]
    return top && (it.impact ?? '不明') !== '高' && (impactRank(top) < impactRank(it) || !it.why) ? { ...it, impact: top.impact, why: `関連 PR #${top.number}: ${top.why}` } : it
  })
}

const stateHead = (state) => String(state ?? '').split('（')[0]
/** 事実確認をもう聞いたか（節目の「（質問済み YYYY-MM-DD）」）・答えをもらったか（「（確認済み YYYY-MM-DD）」）。どちらかがあれば、二度と聞かない */
const askedOf = (state) => /(?:質問|確認)済み\s*\d{4}-\d{2}-\d{2}/.test(String(state ?? ''))

/**
 * 節目（状態キーの最後）から、いま誰を待っているかを読む。判断・実行＝本人、確認＝本人に事実だけ聞く、先方・AI＝本人は待つだけ。
 * 以前の書き方（承認待ち・入稿承認待ち など）は「判断」とみなす。読めなければ null
 */
export const waitOf = (state) => {
  const s = stateHead(state) // 「実行待ち（印刷は完了）」を完了と読まないよう、括弧の前だけを見る
  // 「マージ済み（承認の確認待ち）」は、PR は済んだが業務が残っている。括弧に待ちがなければ完了
  if (/マージ済み/.test(s)) return String(state).match(/(判断|実行|先方|確認|AI)待ち/)?.[1] ?? (/承認待ち/.test(state) ? '判断' : '完了')
  if (/(?<!未)(?:完了|終了)(?!待ち|前)/.test(s)) return '完了' // 「印刷完了待ち」「未完了」は終わっていない
  return s.match(/(判断|実行|先方|確認|AI)待ち/)?.[1] ?? (/保留/.test(s) ? '保留' : /待ち/.test(s) ? '判断' : null)
}

/**
 * Notion の「プロジェクトの入口」の表（Markdown）から、行ごとの案件名・会期・状態キーを読む。
 * 状態キー: 「<リポジトリ> PR #<番号> / <head> / <節目>」（PR のない Issue は「<リポジトリ> Issue #<番号> / - / <節目>」）または「<リポジトリ> PR なし（ブランチ <名前>） / <head> / <節目>」。1 行に複数あってよい
 */
export function parseNotionRows(markdown) {
  const KEY = /^([\w.-]+) (?:(?:PR|Issue) #(\d+)|PR なし（ブランチ ([^）]+)）) \/ ([\w-]+) \/ ([^|（）]+(?:（[^（）]*）)?)/
  const clean = (state) => state.replace(/[、，,・\s]+$/, '').trim()
  const parseKey = (text) => {
    const m = text.match(KEY)
    if (m) return { repo: m[1], number: m[2] ? Number(m[2]) : null, branch: m[3] ?? null, head: m[4], state: clean(m[5]) }
    // PR にひもづかない状態キー（「商品検討 / 試作 / 試用待ち」など）は、最後の区切りを節目として読む
    return { repo: null, number: null, branch: null, head: null, state: clean(text.match(/^([^|]+?)(?:）|\s*\||$)/)?.[1].split(' / ').at(-1) ?? '') }
  }
  return String(markdown ?? '')
    .split('\n')
    .filter((l) => l.startsWith('| ') && l.includes('状態キー'))
    .map((l) => {
      const name = l.split(' | ')[0].slice(2).trim()
      // 1 行に複数のキーがあるので、「状態キー:」で区切ってから 1 つずつ読む（次のキーを節目に取り込まない）
      return { name, period: parsePeriod(name), keys: l.split('状態キー: ').slice(1).map(parseKey).filter((k) => k.state) }
    })
}

/** PR・Issue のない案件はコメントを残せないので、保留の再確認日を節目の「保留（再確認 YYYY-MM-DD）」から読む */
const holdFromState = (state) => {
  const date = waitOf(state) === '保留' ? String(state).match(/再確認日?[:： ]*(\d{4}-\d{2}-\d{2})/)?.[1] : null
  return isValidDate(date) ? { reason: 'Notion の表の記載', recheck: date, valid: true } : null
}

/** PR が閉じた後も、業務（提出・印刷などの操作・先方の返事・事実の確認・保留）が残っている節目か */
const workRemains = (state) => ['実行', '先方', '確認', '保留'].includes(waitOf(state)) || /提出/.test(String(state ?? '')) || (/マージ済み/.test(stateHead(state)) && waitOf(state) !== '完了')
const refsOf = (list) => new Set(list.map((it) => `${it.repo.split('/')[1]}#${it.number}`)) // 番号は PR と Issue で共通
/** 表の行のうち、案件カードへの案内（「<リポジトリ> Issue #<番号> / - / 案件カード」） */
const isGuide = (k) => k.number !== null && /^案件カード/.test(k.state)
/** 状態の正本が案件カードにあるもの（開いているカードと、カードに結び付いた PR）。表より優先し、表からは案件にも食い違いにもしない */
const onCards = (items) => {
  const { cards, byPr } = cardLinks(items)
  const refs = new Set([...cards.keys(), ...byPr.keys()].map((k) => k.split('/')[1]))
  return (ref) => refs.has(ref.toLowerCase())
}
const namesOf = (fetched) => new Set(fetched.map((r) => r.split('/')[1]))

/**
 * 表の行のうち、開いている PR・Issue に現れない案件を棚卸しの 1 件にする（PR のないもの・PR は閉じたが業務が残るもの）。
 * owner は GitHub の所有者、items は取得した PR・Issue、fetched は取得できたリポジトリ
 * closed: 閉じた案件のコメントから読んだ保留・期限の記録（'repo#番号' → { hold, deadline }。対象は closedHoldKeys）。GitHub の記録を表より優先する
 */
export function casesFromNotion(rows, owner, items = [], fetched = [], closed = new Map()) {
  const open = refsOf(items)
  const got = namesOf(fetched)
  const carded = onCards(items)
  return rows.flatMap((row) =>
    row.keys
      .filter((k) => k.number === null || !(isGuide(k) || carded(`${k.repo}#${k.number}`)))
      .filter((k) => waitOf(k.state) !== '完了' && (k.number === null || (got.has(k.repo) && !open.has(`${k.repo}#${k.number}`) && workRemains(k.state))))
      .map((k) => ({
        repo: `${owner}/${k.repo ?? '-'}`,
        kind: 'case',
        number: k.number,
        title: row.name,
        body: k.state,
        branch: k.branch,
        period: row.period,
        hold: closed.get(`${k.repo}#${k.number}`)?.hold ?? holdFromState(k.state),
        deadline: closed.get(`${k.repo}#${k.number}`)?.deadline ?? null,
        url: k.repo ? `https://github.com/${owner}/${k.repo}/${k.number === null ? `tree/${k.branch}` : `issues/${k.number}`}` : null,
      })),
  )
}

/** 表が「保留」のまま GitHub では閉じている案件。再確認日の正本は GitHub のコメントなので、これだけは閉じていても読みに行く（通信は 1 件につき 1 回から） */
export function closedHoldKeys(rows, items, fetched) {
  const got = namesOf(fetched)
  const open = refsOf(items)
  const carded = onCards(items)
  const keys = rows.flatMap((r) => r.keys).filter((k) => k.number !== null && !carded(`${k.repo}#${k.number}`) && got.has(k.repo) && !open.has(`${k.repo}#${k.number}`) && waitOf(k.state) === '保留')
  return [...new Map(keys.map((k) => [`${k.repo}#${k.number}`, { repo: k.repo, number: k.number }])).values()]
}

/**
 * 表と GitHub の食い違い。stale: 判断待ち・停止などのまま、もう開いていない PR・Issue（業務が残る節目は casesFromNotion が案件として出す）と、完了・終了なのにまだ開いているもの／missing: 表に行のない、開いている PR／
 * unknown: 終わっていないのに、リポジトリを取得できず開いているか分からない PR（「開いていない」と決めつけない）
 * fetched: 取得できたリポジトリ（owner/repo）
 */
export function reconcileNotion(rows, items, fetched) {
  const got = namesOf(fetched)
  const open = refsOf(items)
  const keys = rows.flatMap((r) => r.keys.filter((k) => k.number !== null).map((k) => ({ ...k, name: r.name, ref: `${k.repo}#${k.number}` })))
  const known = new Set(keys.map((k) => k.ref))
  const carded = onCards(items)
  const own = keys.filter((k) => !isGuide(k) && !carded(k.ref)) // カードと表が食い違えば、カードを正とする
  return {
    stale: own.filter((k) => got.has(k.repo) && (open.has(k.ref) ? waitOf(k.state) === '完了' : waitOf(k.state) !== '完了' && !workRemains(k.state))),
    unknown: own.filter((k) => !got.has(k.repo) && waitOf(k.state) !== '完了'),
    missing: [...refsOf(items.filter((it) => it.kind === 'pr'))].filter((ref) => !known.has(ref) && !carded(ref)),
  }
}

/**
 * AI の評価を重ねる。assessments: [{ ref: 'repo#46'・'repo@ブランチ'・案件名（ブランチもないとき）, impact: 高|中|低, why, due?: { date, basis }, period?: "2027-01-04〜06（催しの名前）" }]
 * period は、使う催しの会期。期限（初日の前日）と、会期後に「まとめて確認」へ回す判定の両方に使う
 * 明示の期限があれば変えない。期限がなければ、評価の期限 → 会期の順に「推定」として付ける（どちらも根拠が必須）。
 */
export function applyAssessments(items, assessments, now, rows = []) {
  const table = new Map(
    rows.flatMap((r) => r.keys.map((k) => [k.number === null ? (k.branch ? `${k.repo}@${k.branch}` : r.name) : `${k.repo}#${k.number}`, { state: k.state, period: r.period }])),
  )
  const map = new Map((assessments ?? []).map((a) => [a.ref, a]))
  return items.map((it) => {
    const repo = it.repo.split('/')[1]
    const ref = it.number !== null ? `${repo}#${it.number}` : it.branch ? `${repo}@${it.branch}` : it.title
    const a = map.get(ref)
    const period = it.period ?? parsePeriod(a?.period) ?? parsePeriod(it.title) ?? table.get(ref)?.period ?? null
    const state = it.kind === 'case' ? it.body : it.card?.ok ? null : table.get(ref)?.state // 案件カードは、表ではなくカードの節目を使う。PR のない案件は、自分の行の節目をそのまま使う
    const wait = waitOf(state)
    const asked = askedOf(state)
    const fromAi = isValidDate(a?.due?.date) && a.due.basis ? { date: a.due.date, source: a.due.basis, estimated: true } : null
    const deadline = it.deadline ?? fromAi ?? (it.card?.ok && it.card.phase === '確認待ち' ? null : estimateDeadline(period, now))
    // 会期が終わったのに完了の記録がない案件は、個別に聞かず「まとめて確認」に回す。聞いた・答えをもらった案件は、表の節目のまま扱う。
    // 会期より後の期限がある案件（報告の提出など）は、催しが終わっても仕事が残っているので回さない
    const inferred =
      !it.card?.ok && Boolean(period) && period.end < jstDate(now) && !asked && !['完了', '先方', 'AI', '確認'].includes(wait) && !(isValidDate(deadline?.date) && deadline.date > period.end)
    return {
      ...it,
      ...(it.card?.ok ? { period } : {}), // 確認待ちのカードの「確認できる日」に使う
      wait: inferred ? '確認' : wait,
      tableWait: wait, // 表に書かれた待ち先（会期から推した「確認」と区別する）
      asked,
      impact: ['高', '中', '低'].includes(a?.impact) && a.why ? a.impact : '不明',
      why: a?.why ?? null,
      deadline,
    }
  })
}

const impactRank = (it) => Math.max(0, IMPACTS.indexOf(it.impact ?? '不明'))

/** 保留から戻った案件か（再確認日が来た、または明示の期限が近い） */
const backFromHold = (it) => Boolean(it.hold?.valid) && it.category !== '保留中' && it.wait !== '完了'

/**
 * 本人の判断を待っているか（待ち先が分からなければ、隠さずに判断に入れる）。
 * 保留かどうかは再確認日の記録（区分）だけで決め、表の節目の「保留」では外さない（再確認日が来ても・日付がなくても、永久に隠れないように）。
 * 先方待ち・AI待ちでも期限が迫れば、催促や進め方の判断として出す（緊急の案件を隠さない）。
 */
const needsDecision = (it) =>
  it.card?.ok
    ? it.category === '要判断' || (it.category === CARD_CATEGORY && ['先方', 'AI'].includes(it.wait) && it.due.urgent)
    : it.category !== '保留中' && (backFromHold(it) || (['先方', 'AI'].includes(it.wait) && it.due.urgent) || !['実行', '先方', '確認', 'AI', '完了'].includes(it.wait))

/** 並べる順: 期限超過 → 期限間近 → 期限あり → 期限不明。同じなら残り日数 → 影響 → 更新のない日数 */
export function byPriority(a, b) {
  const rank = (it) => ({ overdue: 0, soon: 1, later: 2, unknown: 3 })[it.due.state]
  if (rank(a) !== rank(b)) return rank(a) - rank(b)
  if (a.due.daysLeft !== null && b.due.daysLeft !== null && a.due.daysLeft !== b.due.daysLeft) return a.due.daysLeft - b.due.daysLeft
  if (impactRank(a) !== impactRank(b)) return impactRank(a) - impactRank(b)
  return (b.idleDays ?? 0) - (a.idleDays ?? 0)
}

/**
 * 今回人間が判断する事項を選ぶ。緊急（期限超過・期限間近）はすべて入れる（上限を超えても省略しない）。
 * 残りは MAX_DECISIONS 件まで、再確認日が来た保留 → 影響 → 要判断・不明・終了候補 → 期限・停止日数の順で補う。保留中と、影響が「低」のもの（再確認日が来た保留を除く）は入れない（一覧には残す）。
 */
export function selectDecisions(inventory) {
  const main = inventory.filter(isMain)
  const urgent = main.filter((it) => it.due.urgent && needsDecision(it)).sort(byPriority)
  const order = { 要判断: 0, 不明: 1, 終了候補: 2 }
  const rest = main
    .filter((it) => !it.due.urgent && needsDecision(it) && it.category in order && (it.impact !== '低' || backFromHold(it)))
    .sort((a, b) => Number(backFromHold(b)) - Number(backFromHold(a)) || impactRank(a) - impactRank(b) || order[a.category] - order[b.category] || byPriority(a, b))
  const filled = rest.slice(0, Math.max(0, MAX_DECISIONS - urgent.length))
  return { urgent, others: filled, omitted: rest.length - filled.length }
}

const label = (it) => it.kind === 'case' ? `${it.title}（${it.number === null ? 'PR・Issue なし' : `#${it.number} は閉じたが業務が残る`}）` : `${it.repo} ${it.kind === 'pr' ? 'PR' : 'Issue'} #${it.number}${it.draft ? '（Draft）' : ''}`
const line = (it) => `- ${it.url ? `[${label(it)}](${it.url})` : label(it)} ${it.kind === 'case' ? '' : `${it.title} `}— ${it.due.text}／影響 ${it.impact ?? '不明'}${it.why ? `（${it.why}）` : ''}／${it.reasons.join('／')}。推奨: ${it.recommend}${cardLine(it)}`
/** カードの内訳（PR）と再開先。再開先がなければ「未取得」と書く */
const LINK_STATE = { closed: '終了', unknown: '未取得' }
const cardLine = (it) =>
  it.card?.ok
    ? `／内訳: ${it.links?.length ? it.links.map((l) => `${l.ref}（${l.state === 'open' ? `${l.category}・${l.reason}` : LINK_STATE[l.state]}）`).join('、') : 'PR なし'}／再開先: ${it.card.resume ?? '未取得'}`
    : ''

/**
 * 人が読む報告の下書き（Markdown）。
 * status: { repos: 対象のリポジトリ, caseRepos: 案件カードを使うリポジトリ, failedRepos: 取得できなかったリポジトリの名前, failed: 取得できなかったもの（文字列）, unread: 保留の記録を読めなかった閉じた案件, notion: 'ok' または未照合の理由 }
 * 取得できなかったものがある・Notion を照合していないときは、冒頭で「不完全」と明示し、件数を「取得できた範囲」と書く。
 */
export function renderReport(inventory, now, status = {}) {
  const repos = status.repos ?? []
  const failed = status.failed ?? []
  const notion = status.notion ?? '未照合'
  const unread = status.unread ?? []
  const caseRepos = status.caseRepos ?? []
  const caseUnread = caseRepos.filter((r) => (status.failedRepos ?? []).includes(r))
  const cards = inventory.filter((it) => it.kind === 'issue' && it.card)
  const inside = inventory.filter((it) => it.pairedCase).length
  const paired = inventory.filter((it) => it.pairedPr !== null).length
  const complete = failed.length === 0 && unread.length === 0 && notion === 'ok'
  const main = inventory.filter(isMain)
  const by = (c) => main.filter((it) => it.category === c)
  const count = (c) => by(c).length
  const out = []
  out.push(`# 週次タスク棚卸し ${jstDate(now)}${complete ? '' : '（不完全）'}`)
  out.push('')
  if (!complete) {
    const why = [
      ...(failed.length ? [`GitHub の取得に失敗 ${failed.length} 件`] : []),
      ...(unread.length ? [`閉じた案件の保留の記録を読めない: ${unread.join('、')}`] : []),
      ...(notion !== 'ok' ? [`Notion ${notion}`] : []),
    ].join('・')
    out.push(`> ⚠ 不完全な棚卸し（${why}）。下の件数と一覧は取得できた範囲だけで、完全な一覧ではない。`)
    if (notion !== 'ok') out.push('> PR のない案件と、誰を待っているかは表からしか分からない。ここにない案件が「ない」とは言えない。')
    out.push('')
  }
  out.push(`- GitHub: ${repos.length - failed.length}/${repos.length} リポジトリを取得${failed.length ? `（失敗: ${failed.join('、')}）` : ''}`)
  out.push(`- Notion の照合: ${notion === 'ok' ? '照合済み' : notion}`)
  out.push(
    `- ${complete ? '' : '取得できた範囲で '}開いている PR・Issue ${inventory.length} 件（PR に紐づく Issue ${paired} 件${inside ? `・案件カードに紐づく PR ${inside} 件` : ''}はまとめた）: ` +
      [...CATEGORIES, ...(cards.length ? [CARD_CATEGORY] : [])].map((c) => `${c} ${count(c)}`).join('・'),
  )
  if (cards.length || caseRepos.length) {
    out.push(`- 案件カード ${cards.length} 件・カードのない PR ${caseUnread.length ? `${main.filter((it) => it.noCard).length} 件（取得できた範囲。${caseUnread.join('、')} は未取得）` : `${main.filter((it) => it.noCard).length} 件`}`)
  }

  const { urgent, others, omitted } = selectDecisions(inventory)
  const active = main.filter((it) => it.category !== '保留中')
  const noDue = active.filter((it) => it.due.state === 'unknown').length
  const noImpact = active.filter((it) => (it.impact ?? '不明') === '不明').length
  if (noDue || noImpact) out.push(`- ⚠ 期限不明 ${noDue} 件・影響が未評価 ${noImpact} 件。この中に緊急の案件がないとは言えない`)
  out.push('')
  out.push(`## 今回あなたが判断すること（緊急 ${urgent.length} 件はすべて表示・ほか ${others.length} 件${omitted ? `、残り ${omitted} 件は下の一覧` : ''}）`)
  const decisions = [...urgent, ...others]
  out.push(...(decisions.length ? decisions.map((it, i) => `${i + 1}. ${line(it).slice(2)}`) : ['- なし']))

  const waiting = (w) => main.filter((it) => it.wait === w && it.category !== '保留中' && !needsDecision(it)).sort(byPriority)
  const brief = (it) => `${it.url ? `[${label(it)}](${it.url})` : label(it)}${it.kind === 'case' ? '' : ` ${it.title}`}${it.why ? ` — ${it.why}` : ''}`
  const ops = waiting('実行').filter((it) => it.due.urgent).length
  out.push('', `## あなたの操作だけが残るもの${ops ? `（うち緊急 ${ops} 件）` : ''}`, ...(waiting('実行').length ? waiting('実行').map((it) => `- ${brief(it)}（${it.due.text}）`) : ['- なし']))
  // 聞いたかどうかは表の節目にしか残らない。表を読めなければ、同じ質問を繰り返さないように今回は聞かない
  // 案件カードは、聞く週をカードの日付から決めるので、表を読めなくても聞ける。確認できる日がまだ先なら、聞かずに待つ
  const tooEarly = waiting('確認').filter((it) => it.confirmFrom && it.confirmFrom > jstDate(now))
  const ask = waiting('確認').filter((it) => !tooEarly.includes(it) && !it.asked && (notion === 'ok' || it.card?.ok))
  const silent = waiting('確認').filter((it) => !ask.includes(it) && !tooEarly.includes(it) && !it.card?.ok)
  const past = waiting('確認').filter((it) => it.card?.ok && it.asked)
  out.push('', '## まとめて確認（番号だけの返事でよい。返事がなくても次の作業は止まらない）', ...(ask.length ? ask.map((it, i) => `${i + 1}. ${brief(it)}`) : ['- なし']))
  if (silent.length) out.push(`- ${notion === 'ok' ? '回答待ち（質問済み。聞き直さない）' : '質問済みか分からないため、今回は聞かない'} ${silent.length} 件: ${silent.map(brief).join('、')}`)
  if (past.length) out.push(`- 回答待ち（案件カード。確認する週を過ぎたため、聞き直さない）${past.length} 件: ${past.map(brief).join('、')}`)
  if (tooEarly.length) out.push(`- まだ確認できない ${tooEarly.length} 件: ${tooEarly.map((it) => `${brief(it)}（${it.confirmFrom} から）`).join('、')}`)
  out.push('', `## 待つだけのもの（先方 ${waiting('先方').length}・AI ${waiting('AI').length}）`, ...[...waiting('先方'), ...waiting('AI')].map((it) => `- ${it.card?.ok ? it.card.phase : `${it.wait}待ち`}: ${brief(it)}（${it.due.text}）`))

  if (cards.length || caseRepos.length) {
    const broken = cards.filter((it) => !it.card.ok)
    const closedPrs = cards.filter((it) => it.prsClosed)
    const orphans = main.filter((it) => it.noCard)
    out.push('', '## 案件カードの点検（直すのは AI。棚卸しでは書き換えない）')
    out.push(...orphans.map((it) => `- カードのない PR: ${brief(it)}`))
    out.push(...broken.map((it) => `- カードが読めない: ${brief(it)}（${it.card.error}）`))
    out.push(...closedPrs.map((it) => `- PR は終了・残りの確認が必要: ${brief(it)}（節目は「${it.card.phase}」）`))
    out.push(...caseUnread.map((r) => `- 未取得: ${r}（カードのない PR が 0 件とは言えない）`))
    if (!orphans.length && !broken.length && !closedPrs.length && !caseUnread.length) out.push('- なし')
    out.push('- PR もカードもない案件は、この集計では分からない（SKILL.md の手順でセッションの一覧と突き合わせる）')
  }

  const fresh = main.filter((it) => it.isNew)
  const changed = main.filter((it) => it.changed)
  const stale = main.filter((it) => it.stale)
  out.push('')
  out.push(`## 今週の変化`)
  out.push(`- 新しく発生: ${fresh.length ? fresh.map(label).join('、') : 'なし'}`)
  out.push(`- 先週から更新あり: ${changed.length ? changed.map(label).join('、') : 'なし'}`)
  out.push(`- 長期停止（${STALE_DAYS} 日以上）: ${stale.length ? stale.map(label).join('、') : 'なし'}`)
  for (const c of ['要判断', ...(cards.length ? [CARD_CATEGORY] : []), '不明', '終了候補', '保留中']) {
    out.push('')
    out.push(`## ${c}（${count(c)}）`)
    const list = by(c).sort(byPriority)
    out.push(...(list.length ? list.map(line) : ['- なし']))
  }
  if (status.reconcile) {
    const { stale: old, missing, unknown } = status.reconcile
    if (unknown.length) {
      out.push('', `## 開いているか確認できなかった PR（${unknown.length}）`, '（リポジトリを取得できていない。表の記載だけを示す。終わったとは扱わない）')
      out.push(...unknown.map((k) => `- ${k.ref}: ${k.name}（表は「${k.state}」）`))
    }
    out.push('', `## GitHub と Notion の食い違い（古い行 ${old.length}・行のない PR ${missing.length}）`)
    out.push(...old.map((k) => `- 古い: ${k.ref}（表は「${k.state}」だが、${waitOf(k.state) === '完了' ? 'まだ開いている' : '開いていない'}）`), ...missing.map((ref) => `- 行なし: ${ref}`))
    if (!old.length && !missing.length) out.push('- なし')
  }
  return out.join('\n') + '\n'
}

/**
 * 記録（保留・期限）のコメントを追記するかを決める。既存の記録は書き換えず、追記だけで残す。
 * - 同じ内容がすでに最新なら skip（重複を作らない）
 * - expectLatest（指示を受けた時点の最新の記録の id。なければ 'none'）が今の最新と違えば conflict（別の記録が先に書かれた）
 * kind: 'hold' | 'deadline'、values: hold は { reason, recheck }（recheck は YYYY-MM-DD か「解除」）、deadline は { date, basis }
 */
export function planRecord(comments, kind, values, { expectLatest, today } = {}) {
  const mark = kind === 'hold' ? HOLD_MARK : DEADLINE_MARK
  const errors = []
  if (kind === 'hold') {
    if (values.recheck !== '解除') {
      if (!values.reason) errors.push('保留理由が空')
      if (!isValidDate(values.recheck)) errors.push('再確認日が実在する YYYY-MM-DD でない')
      else if (today && values.recheck <= today) errors.push('再確認日が今日以前')
    }
  } else if (kind === 'deadline') {
    if (values.date !== '解除') {
      if (!isValidDate(values.date)) errors.push('期限が実在する YYYY-MM-DD でない')
      if (!values.basis) errors.push('期限の根拠が空（推測で期限を書かない）')
    }
  } else errors.push(`種類が不明: ${kind}`)
  if (/\r|\n/.test(Object.values(values).join(''))) errors.push('値に改行を含めない')
  if (errors.length) return { action: 'error', reasons: errors }

  const latest = latestRecord(comments, mark)
  const latestId = latest?.id ?? 'none'
  if (expectLatest === undefined) return { action: 'error', reasons: ['--expect-latest が必要（指示を受けた時点の最新の記録の id、なければ none）'], latestId }
  if (String(expectLatest) !== String(latestId)) {
    return { action: 'conflict', reasons: [`最新の記録が指示の時点（${expectLatest}）から変わっている（現在 ${latestId}）`], latestId }
  }
  const lines =
    kind === 'hold'
      ? values.recheck === '解除'
        ? ['再確認日: 解除']
        : [`保留理由: ${values.reason}`, `再確認日: ${values.recheck}`]
      : values.date === '解除'
        ? ['期限: 解除']
        : [`期限: ${values.date}`, `根拠: ${values.basis}`]
  if (latest) {
    const same = lines.every((l) => {
      const [name, ...v] = l.split(': ')
      return field(latest.body, name) === v.join(': ')
    })
    if (same) return { action: 'skip', reasons: ['同じ内容の記録が最新にある'], latestId }
  }
  const body = [mark, ...lines, '（記録: 人間の指示により AI が追記。既存の記録は書き換えない）'].join('\n')
  return { action: 'write', reasons: [], latestId, body }
}
