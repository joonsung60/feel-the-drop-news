import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import FeatureSidebar from '@/components/FeatureSidebar'

const empty = { series: [], seriesName: null, currentEpisode: null, related: [] }
const headings = [{ id: 'intro', title: '도입' }, { id: 'history', title: '배경' }]

test('zero or one heading leaves no empty sidebar or archive-only link', () => {
  for (const count of [0, 1]) {
    assert.equal(renderToStaticMarkup(<FeatureSidebar {...empty} headings={headings.slice(0, count)} />), '')
  }
})

test('two headings render both anchors in a desktop-only contents sidebar', () => {
  const html = renderToStaticMarkup(<FeatureSidebar {...empty} headings={headings} />)
  assert.match(html, /<aside[^>]*hidden lg:block/)
  for (const heading of headings) assert.ok(html.includes(`href="#${heading.id}"`))
})

test('a related feature still renders when a single heading is omitted', () => {
  const related = [{ href: '/articles/related/', title: '다른 특집 기사' }]
  const html = renderToStaticMarkup(<FeatureSidebar {...empty} headings={headings.slice(0, 1)} related={related} />)
  assert.match(html, /href="\/articles\/related\/?"/)
  assert.ok(!html.includes('href="#intro"'))
  assert.doesNotMatch(html, /<aside[^>]*hidden lg:block/)
})

test('the current episode is identified without linking to itself, followed by homepage picks', () => {
  const html = renderToStaticMarkup(<FeatureSidebar headings={[]} seriesName="연재" currentEpisode={2}
    series={[
      { title: '첫 편', href: '/articles/first/', episode: 1, isCurrent: false },
      { title: '둘째 편', href: '/articles/second/', episode: 2, isCurrent: true },
    ]}
    related={[]} highlights={[{ title: '일반 기사', href: '/articles/news/' }]} />)
  assert.match(html, /aria-current="page"/)
  assert.ok(html.includes('둘째 편'))
  assert.ok(!html.includes('href="/articles/second'))
  assert.ok(html.indexOf('주요 기사') > html.indexOf('특집 전체 보기'))
  assert.match(html, /href="\/articles\/news\/?"/)
})
