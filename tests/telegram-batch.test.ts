import assert from "node:assert/strict";
import test from "node:test";
import { projectBlocksToContent, type ArticleBlockDocument } from "../lib/article-blocks";
import { pressAttribution } from "../lib/press-release";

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
import { plan } from "../bot/batch-edit";
import { requestFrom } from "../bot/article-edit";
const title = "케이스핏, 태국 언컨셔스 페스티벌 2027 공식 애프터파티 출연";
const lead = "트랜스 프로듀서 겸 DJ 케이스핏(Casepeat)이 2027년 1월 29일 태국 파타야에서 열리는 언컨셔스 페스티벌 2027(UnKonscious Festival 2027)의 공식 애프터파티에 출연한다. 케이스핏은 UNK Recordings Stage Takeover 무대에 오른다.";
const {instruction} = requestFrom(`https://feel-the-drop.com/articles/casepeat-2027-unconscious-festival-thailand-new-re/
다음 세 부분을 수정해줘.
제목: ${title}
첫 문단: ${lead}
크레딧: 자료 제공 · Casepeat
나머지 내용은 그대로 유지해줘.`);
test("Casepeat request", async () => {
  const a = fixture();
  const p = await plan(a,instruction);
  assert.ok("changes" in p);
  assert.deepEqual(p.changes.map(x=>x.after),[title,lead,"Casepeat"]);
  assert.equal(p.patch.title,title);
  assert.deepEqual(p.patch.review,{provider:"Casepeat"});
  assert.match(p.patch.content,/자료 제공 · Casepeat/);
  assert.deepEqual(a,fixture());
});
test("reject entire batch",async()=>{
  for(const bad of ["크레딧: A","제목: 기타 공연 제목","본문 3번째 이미지 크레딧: A","1문단: 또 수정",""]) {
    await assert.rejects(plan(fixture(),instruction.replace("크레딧: 자료 제공 · Casepeat",bad)));
  }
});
test("image credits and single edit",async()=>{
  const p=await plan(fixture(),"대표 이미지 크레딧: B\n본문 두 번째 이미지 크레딧: C");
  assert.ok("changes" in p);
  assert.deepEqual(p.patch.review,{coverCredit:"B"});
  assert.match(JSON.stringify(p.patch.content_blocks),/"credit":"C"/);
  assert.deepEqual((await plan(fixture(),"제목: "+title)).patch,{title});
});

test("later sentence numbers are resolved before rewriting the lead", async () => {
  const blocks = structuredClone(doc);
  blocks.blocks.splice(2, 0, { type: "paragraph", content: [{ type: "text", text: "세 번째 원문이다." }] });
  const a = fixture(blocks);
  const p = await plan(a, "첫 문단: 한 문장이다.\n세 번째 문장: 원래 세 번째를 바꿨다.");
  assert.ok("changes" in p);
  assert.equal(p.changes[1].before, "세 번째 원문이다.");
  assert.match(p.patch.content, /원래 세 번째를 바꿨다/);
  await assert.rejects(plan(a, "첫 문단: 세 개. 로. 늘었다.\n세 번째 문단: 불가\n첫 문장: 중복"));
  await assert.rejects(plan(a, "첫 문단: 한 문장이다.\n두 번째 문장: 겹친다."));
  await assert.rejects(plan(a, "제목: 새 제목입니다.\n자료 제공처: A 첫 문단 수정: B"));
  assert.deepEqual((await plan(a, "제목:\n새로운 공연 소식")).patch, { title: "새로운 공연 소식" });
});

test("ordinary batch preserves raw markdown; two targets on one line never become one title", async () => {
  const a = { ...fixture(), generation_key: null, content_blocks: null,
    content: "첫 문단이다.\n\n![사진](https://example.org/a.jpg)\n\n" + "원문. ".repeat(25) };
  const p = await plan(a, "제목: 새로운 제목입니다.\n첫 문단: 새 문단입니다.");
  assert.ok("changes" in p);
  assert.equal(p.patch.content, a.content.replace("첫 문단이다.", "새 문단입니다."));
  assert.equal(p.patch.content_blocks, null);
  assert.deepEqual(p.patch.review, {});
  await assert.rejects(plan(a, "제목: 새 제목입니다. 첫 문단: 새 내용"));
  await assert.rejects(plan(a, "제목: 새 제목입니다.\n자료 제공처: casepeat"));
});
