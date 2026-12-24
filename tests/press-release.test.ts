import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { collectThreadMaterials, extractDocument, type GmailThread } from '../worker/press-materials'
import { createGmailClient, PRESS_MAILBOX } from '../worker/gmail-press'
import { layoutPressImages, pressAttribution, privateImageUrl, selectedPressAssets, sha256, type PressAsset } from '../lib/press-release'
import { importMarkdownDocument } from '../lib/article-blocks'

function makePdf(): Buffer {
  const stream = 'BT /F1 14 Tf 72 720 Td (Press kit fixture) Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf))
    pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n'
  })
  const xref = Buffer.byteLength(pdf)
  pdf += 'xref\n0 6\n0000000000 65535 f \n' + offsets.slice(1).map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')
  pdf += 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n'
  return Buffer.from(pdf)
}

function makeDocx(): Buffer {
  const result = spawnSync('python3', ['-c', "import io,sys,zipfile; f=io.BytesIO(); z=zipfile.ZipFile(f,'w'); z.writestr('word/document.xml', '<w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body><w:p><w:r><w:t>DOCX press kit</w:t></w:r></w:p></w:body></w:document>'); z.close(); sys.stdout.buffer.write(f.getvalue())"])
  assert.equal(result.status, 0)
  return result.stdout
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jVioAAAAASUVORK5CYII=', 'base64')

test('Gmail mock selects only labelled threads and validates the configured mailbox', async () => {
  const requests: string[] = []
  const fetcher: typeof fetch = async input => {
    const url = String(input)
    requests.push(url)
    if (url.endsWith('/profile')) return Response.json({ emailAddress: PRESS_MAILBOX })
    if (url.endsWith('/labels')) return Response.json({ labels: [{ id: 'ready', name: 'PR/READY' }] })
    if (url.includes('/messages?')) {
      assert.equal(new URL(url).searchParams.get('labelIds'), 'ready')
      const page = new URL(url).searchParams.get('pageToken')
      return Response.json(page ? { messages: [{ id: 'm3', threadId: 'no-longer-labelled' }] } : { messages: [{ id: 'm1', threadId: 'labelled' }, { id: 'm2', threadId: 'labelled' }], nextPageToken: 'next' })
    }
    if (url.includes('/threads/labelled')) return Response.json({ id: 'labelled', messages: [{ id: 'm1', labelIds: ['ready'] }, { id: 'm2' }] })
    if (url.includes('/threads/no-longer-labelled')) return Response.json({ id: 'no-longer-labelled', messages: [{ id: 'm3', labelIds: [] }] })
    throw new Error('unexpected request')
  }
  const result = await createGmailClient('fixture-token', fetcher).readyThreads()
  assert.deepEqual(result.map(thread => thread.id), ['labelled'])
  assert.equal(result[0].messages.length, 2)
  assert.equal(requests.filter(url => url.includes('/threads/labelled')).length, 1)
  requests.length = 0
  const single = await createGmailClient('fixture-token', fetcher).readyThreads(undefined, 'm1')
  assert.deepEqual(single.map(thread => thread.id), ['labelled'])
  assert.equal(requests.some(url => url.includes('/threads/no-longer-labelled')), false)
  await assert.rejects(createGmailClient('fixture-token', fetcher).readyThreads(undefined, 'not-ready'), /PR\/READY/)
})

test('actual PDF and DOCX fixture text extraction', async () => {
  assert.match(await extractDocument(makePdf(), 'application/pdf'), /Press kit fixture/)
  assert.match(await extractDocument(makeDocx(), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'), /DOCX press kit/)
  await assert.rejects(extractDocument(Buffer.from('bad'), 'application/pdf'), /형식/)
})

test('materials preserve original bytes, deduplicate attachments, distinguish provider and extract explicit embargo', async () => {
  const text = '아티스트 김은비\n자료 제공: Agency Name\n사진 제공: Photographer\n엠바고: 2027-01-01T09:00:00+09:00\nhttps://artist.example/music'
  const thread: GmailThread = { id: 't1', messages: [{
    id: 'm1', payload: { mimeType: 'multipart/mixed', headers: [{ name: 'From', value: 'Agency <press@example.com>' }],
      parts: [
        { mimeType: 'text/plain', body: { data: Buffer.from(text).toString('base64url') } },
        { filename: 'kit.pdf', mimeType: 'application/pdf', body: { data: makePdf().toString('base64url') } },
        { filename: 'album-cover.png', mimeType: 'image/png', body: { attachmentId: 'i1' } },
        { filename: 'duplicate.png', mimeType: 'image/png', body: { attachmentId: 'i2' } },
      ] },
  }] }
  const stored: PressAsset[] = []
  const result = await collectThreadMaterials(thread, {
    attachment: async () => png, store: async (asset, bytes) => {
      assert.equal(asset.id, sha256(bytes))
      stored.push(asset)
    },
  }, PRESS_MAILBOX)
  assert.deepEqual(result.errors, [])
  assert.equal(stored.length, 2)
  assert.equal(result.metadata.provider, 'Agency Name')
  assert.equal(result.metadata.assets.find(asset => asset.image)?.credit, 'Photographer')
  assert.equal(result.metadata.embargoUntil, '2027-01-01T00:00:00.000Z')
  assert.match(result.rawText, /Press kit fixture/)
})

test('failed attachment is recorded, and external presskit URLs are not fetched', async () => {
  const thread: GmailThread = { id: 't2', messages: [{ id: 'm', payload: { parts: [
    { mimeType: 'text/plain', body: { data: Buffer.from('https://drive.google.com/file/d/foo').toString('base64url') } },
    { mimeType: 'application/pdf', filename: 'broken.pdf', body: { data: Buffer.from('bad').toString('base64url') } },
  ] } }] }
  const result = await collectThreadMaterials(thread, { attachment: async () => { throw new Error('unexpected') }, store: async () => {} }, PRESS_MAILBOX)
  assert.ok(result.errors.length > 0)
  assert.equal(result.metadata.embargoKnown, false)
  const linkOnly: GmailThread = { id: 't3', messages: [{ id: 'm', payload: {
    mimeType: 'text/plain', body: { data: Buffer.from('보도자료 https://artist.example/press-kit.pdf').toString('base64url') },
  } }] }
  const missing = await collectThreadMaterials(linkOnly, { attachment: async () => { throw new Error('unexpected') }, store: async () => {} }, PRESS_MAILBOX)
  assert.match(missing.errors.join(' '), /외부 프레스킷/)
})

test('private automatic image layout for zero through four images and deterministic cover priority', () => {
  const doc = importMarkdownDocument('한국어 기사 본문')
  const assets = ['artist.jpg', 'album-cover.png', 'event.jpg', 'stage.jpg'].map(name => ({
    id: sha256(name), name, path: name, mime: 'image/png', size: 10, credit: 'Photographer', image: true,
  }))
  for (let count = 0; count <= 4; count++) {
    const selected = assets.slice(0, count)
    const result = layoutPressImages(doc, selected)
    assert.equal(Boolean(result.cover), count > 0)
    assert.equal(result.document.blocks.filter(block => block.type === 'image').length, Math.max(count - 1, 0))
    if (count > 1) assert.equal(result.cover?.name, 'album-cover.png')
    const actual = selectedPressAssets(result.document, result.cover ? privateImageUrl(result.cover) : null, { assets: selected } as never)
    assert.equal(actual.length, count)
  }
})

test('source attribution is deterministic and omits information that was not provided', () => {
  const review = { provider: 'Agency', coverCredit: 'Photographer', embargoKnown: true, rightsConfirmed: true }
  const document = pressAttribution(importMarkdownDocument('본문'), review)
  assert.equal(document.blocks.length, 3)
  assert.deepEqual(pressAttribution(document, review), document)
  assert.deepEqual(pressAttribution(document, { provider: '', coverCredit: '', embargoKnown: false, rightsConfirmed: false }), importMarkdownDocument('본문'))
})
