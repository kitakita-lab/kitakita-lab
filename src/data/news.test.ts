import { describe, it, expect } from 'vitest'
import { newsItems, sortedNews } from './news'

/**
 * データ整合性テスト。
 * CMS 移行前のデータ層に対する「壊れたデータを本番に出さない」ためのガード。
 */
describe('news データ', () => {
  it('slug が一意である（詳細ページの URL 衝突防止）', () => {
    const slugs = newsItems.map((n) => n.slug)
    expect(new Set(slugs).size).toBe(slugs.length)
  })

  it('date が有効な ISO 形式（YYYY-MM-DD）である', () => {
    for (const item of newsItems) {
      expect(item.date, `${item.slug} の date`).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(Number.isNaN(new Date(item.date).getTime())).toBe(false)
    }
  })

  it('本文（body）が 1 段落以上ある', () => {
    for (const item of newsItems) {
      expect(item.body.length, `${item.slug} の body`).toBeGreaterThan(0)
    }
  })

  it('正式な公開日が確定した 3 件は、その日付で表示し「公開準備中」を出さない', () => {
    const expected: Record<string, string> = {
      'kitakita-lab-launch': '2026-06-01',
      'creators-recruitment-open': '2026-08-31',
      'research-coming-soon': '2026-07-27',
    }
    for (const [slug, date] of Object.entries(expected)) {
      const item = newsItems.find((n) => n.slug === slug)
      expect(item, slug).toBeDefined()
      expect(item?.date, slug).toBe(date)
      expect(item?.dateLabel, slug).toBeUndefined()
    }
    expect(newsItems.some((n) => n.dateLabel === '公開準備中')).toBe(false)
  })

  it('sortedNews は日付の新しい順に並んでいる', () => {
    for (let i = 1; i < sortedNews.length; i++) {
      const prev = new Date(sortedNews[i - 1].date).getTime()
      const curr = new Date(sortedNews[i].date).getTime()
      expect(prev).toBeGreaterThanOrEqual(curr)
    }
  })

  it('関連リンクは、サイト内の経路（/）か https:// の URL である', () => {
    for (const item of newsItems) {
      for (const link of item.links ?? []) {
        expect(link.href, `${item.slug} の ${link.label}`).toMatch(/^(\/|https:\/\/)/)
      }
    }
  })
})

describe('パートナー募集の開始のお知らせ（2026-12-22）', () => {
  const item = newsItems.find((n) => n.slug === 'creator-partner-recruitment-2026')

  it('募集ページ（/creators）と開催実績（/events）へ、サイト内のリンクで案内する', () => {
    expect(item?.links?.map((l) => l.href)).toEqual(['/creators', '/events'])
  })

  it('応募の方法は募集ページに任せ、お知らせ側にメールアドレスや外部のリンクを書かない', () => {
    const text = [item?.title, item?.excerpt, ...(item?.body ?? [])].join('')
    expect(text).not.toMatch(/@|https?:\/\//)
  })

  it('応募しても依頼・採用・報酬・出店の機会を約束するような表現をしない', () => {
    const text = [item?.title, item?.excerpt, ...(item?.body ?? [])].join('')
    for (const word of ['必ず', '保証', '確約', 'お約束します', '所属']) {
      expect(text, word).not.toContain(word)
    }
  })
})
