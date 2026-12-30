import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ArticleRenderer } from "../components/ArticleRenderer";
import { projectBlocksToContent, type ArticleBlockDocument } from "../lib/article-blocks";
import { pressAttribution } from "../lib/press-release";
import { propose } from "../bot/article-edit";

const review = { provider: "제공자", coverCredit: "", rightsConfirmed: true, embargoKnown: false };
const doc = pressAttribution({ version: 1, blocks: [
  { type: "paragraph", content: [{ type: "text", text: "첫 문장이다. 두 번째 문장이다." }] },
  { type: "image", src: "https://example.org/1", alt: "첫 이미지", caption: "사진", credit: "A" },
  { type: "paragraph", content: [
    { type: "text", text: "오타를 고치자. " + "다른 내용은 그대로 유지한다. ".repeat(6) },
    { type: "strong", content: [{ type: "text", text: "강조" }] },
    { type: "link", href: "https://example.org", text: "참고 링크" },
  ] },
  { type: "image", src: "https://example.org/2", alt: "보도자료 제공 이미지", displaySize: "small", storagePath: "original/path" },
  { type: "attribution", content: [{ type: "text", text: "기타 출처" }] },
]}, review);
function fixture(blocks: ArticleBlockDocument = doc) {
  return {
    id: "test", slug: "news", title: "공연 안내 기사", published: true,
    generation_key: "press:12345678-1234-1234-1234-123456789abc",
    image_url: "https://example.org/cover", cover_image_mode: "custom",
    press_review: review, content: projectBlocksToContent(blocks), content_blocks: blocks,
  };
}
const noModel = async () => assert.fail("explicit edit called Ollama");

test("press text edits preserve mixed inline markup, attachments and credits", async () => {
  const a = fixture();
  const snapshot = structuredClone(a);
  assert.deepEqual((await propose(a, "제목 수정: 새로운 공연 소식", noModel)).patch, { title: "새로운 공연 소식" });
  for (const [request, expected] of [
    ["첫 문단을 다음 내용으로 교체해줘.\n\n그대로  교체.", "그대로  교체."],
    ["첫 문장 수정: 정정했다.", "정정했다. 두 번째 문장이다."],
    ["두 번째 문장 삭제", "첫 문장이다."],
    ["첫 문단 삭제", ""],
    ["오타 → 정정", "정정"],
  ]) {
    const { patch } = await propose(a, request, noModel);
    assert.ok("content_blocks" in patch);
    const next = structuredClone(doc);
    const p = next.blocks[request.includes("오타") ? 2 : 0];
    assert.ok(p.type === "paragraph" && p.content[0].type === "text");
    if (!expected) next.blocks.shift();
    else if (request.includes("오타")) p.content[0].text = p.content[0].text.replace("오타", expected);
    else p.content[0].text = expected;
    assert.deepEqual(patch, { content_blocks: next, content: projectBlocksToContent(next) });
    assert.deepEqual(a, snapshot);
  }
});

test("review attribution and individual credits render with separate cover and intact assets", async () => {
  for (const [request, field, value] of [
    ["자료 제공처를 커머스프렌즈로 변경해줘.", "provider", "커머스프렌즈"],
    ["대표 이미지 크레딧을 Sony Music Korea로 수정해줘.", "coverCredit", "Sony Music Korea"],
    ["본문 두 번째 이미지 크레딧을 Ultra Korea로 변경해줘.", "", "Ultra Korea"],
  ]) {
    const a = fixture();
    const { patch, after } = await propose(a, request, noModel);
    assert.equal(after, value);
    assert.ok("content_blocks" in patch);
    const next = structuredClone(doc);
    if (field) {
      assert.ok("field" in patch && patch.field === field && patch.value === value);
      assert.deepEqual(patch.content_blocks, pressAttribution(next, { ...review, [field]: value }));
    } else {
      assert.ok(!("field" in patch));
      const image = next.blocks[3];
      assert.ok(image.type === "image");
      image.credit = value;
      assert.deepEqual(patch.content_blocks, next);
      assert.equal(patch.content, a.content);
    }
    for (const enableHeadingAnchors of [true, false]) {
      const html = renderToStaticMarkup(ArticleRenderer({ content: patch.content, contentBlocks: patch.content_blocks,
        leadingImageUrl: a.image_url, enableHeadingAnchors }));
      assert.equal(html.split(value).length, 2);
      assert.ok(html.includes("사진 · A") && html.includes("기타 출처"));
      if (!field) assert.match(html, /<figcaption[^>]*>Ultra Korea<\/figcaption>/);
    }
  }
});

test("ambiguous, stale, private and destructive edits are rejected", async () => {
  const a = fixture();
  for (const request of ["이미지 크레딧: B", "본문 세 번째 이미지 크레딧: B", "자료 제공처를 A 또는 B로 수정해줘.",
    "본문 첫 이미지 크레딧과 대표 이미지 크레딧: B", "두 번째 문단 삭제", "강조 → 수정"]) {
    await assert.rejects(propose(a, request, noModel));
  }
  for (const input of [{ published: false }, { content: "불일치" }, { press_publish_claim: "busy" },
    { press_review: { ...review, provider: "다른 이름" } }, { content_blocks: null }]) {
    await assert.rejects(propose({ ...a, ...input }, "자료 제공처: B"));
  }
  await assert.rejects(propose({ ...a, image_url: null }, "대표 이미지 크레딧: B"));
  await assert.rejects(propose({ ...a, image_url: "https://example.org/1" }, "본문 첫 이미지 크레딧: B"));
  const duplicate = structuredClone(doc);
  duplicate.blocks.push(duplicate.blocks.at(-1)!);
  await assert.rejects(propose(fixture(duplicate), "자료 제공처: B"));
});
