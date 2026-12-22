import assert from 'node:assert/strict'
import test from 'node:test'
import { importFeatureManuscript } from '@/lib/feature-manuscript'
import { projectBlocksToContent, validateArticleBlockDocument } from '@/lib/article-blocks'

test('imports a document title separately while preserving headings, quotes and source links', () => {
  const source = '\uFEFF\r\n# 2016년 전자음악 산업 ###\r\n\r\n## 71억 달러의 신기루\r\n\r\n가격은 272.50유로였다.\r\n\r\n> "직접 인용"\r\n\r\n[출처](https://example.com/source)'
  const result = importFeatureManuscript(source)
  assert.equal(result.title, '2016년 전자음악 산업')
  assert.equal(validateArticleBlockDocument(result.contentBlocks).ok, true)
  const content = projectBlocksToContent(result.contentBlocks)
  assert.equal(content, '## 71억 달러의 신기루\n\n가격은 272.50유로였다.\n\n> "직접 인용"\n\n[출처](https://example.com/source)')
})

test('keeps plain text complete and leaves the separately entered title unchanged', () => {
  const source = Array.from({ length: 1500 }, (_, i) => `${i + 1}번째 문단의 내용과 원문 “인용”.`).join('\n\n')
  const result = importFeatureManuscript(source)
  assert.equal(result.title, null)
  assert.equal(result.contentBlocks.blocks.length, 1500)
  assert.equal(projectBlocksToContent(result.contentBlocks), source)
})

test('does not consume a later heading as the document title', () => {
  const result = importFeatureManuscript('도입 문단\n\n## 소제목\n\n마지막 문단')
  assert.equal(result.title, null)
  assert.equal(projectBlocksToContent(result.contentBlocks), '도입 문단\n\n## 소제목\n\n마지막 문단')
})
