import test from "node:test";
import assert from "node:assert/strict";
import { Bot } from "grammy";
import { propose, requestFrom } from "./article-edit";
import { lookup, registerEdits } from "./edit-handler";
import { importMarkdownDocument } from "../lib/article-blocks";

const url = "https://feel-the-drop.com/articles/skrillex-new-live-show-australia-2027/";
const tail = "\n\n![사진](https://example.org/a.jpg)\n\n" + "원문은 그대로 유지한다. ".repeat(8).trim();
const article = {
  id: "abc", slug: "skrillex-new-live-show-australia-2027", published: true,
  title: "호주 공연 안내", content: "팬 설문이다. 일정은 미정이다." + tail,
  content_blocks: null, generation_key: null, tags: ["edm"], image_url: "cover",
};

test("canonical URL and published-only lookup", async () => {
  const { key } = requestFrom(url + "?utm_source=x\n첫 문단 삭제");
  assert.equal(key, article.slug);
  assert.throws(() => requestFrom(url + " " + url));
  assert.throws(() => requestFrom(url.replace(".com", ".com.fake") + " 수정"));
  const filters: unknown[] = [];
  const db = {
    from() { return this; }, select() { return this; },
    eq(k: string, v: unknown) { filters.push([k, v]); return this; },
    maybeSingle() { return { data: article }; },
  };
  assert.equal(await lookup(key, db as never), article);
  assert.deepEqual(filters, [["published", true], ["slug", article.slug]]);
});

test("verbatim replacement, identical images and untouched source in both representations", async () => {
  const replacement = "스크릴렉스는 2027년 3~4월 호주에서 새 라이브 쇼를 선보일 계획으로, 공연 수요를 파악하기 위해 팬들의 거주 도시와 선호 공연장을 조사하고 있다. 구체적인 일정과 장소는 미정이다.";
  for (const content_blocks of [null, importMarkdownDocument(article.content)]) {
    const source = { ...article, content_blocks };
    const original = structuredClone(source);
    const result = await propose(source, "첫 문단에서 팬 설문에 관한 설명이 부정확해.\n\n첫 문단을 다음과 같이 수정해줘.\n\n" + replacement, async () => assert.fail());
    assert.deepEqual(result.patch, { content: replacement + tail, content_blocks: content_blocks && importMarkdownDocument(replacement + tail) });
    assert.deepEqual(source, original);
  }
});

test("title, typo, deletion, scoped model and ambiguity", async () => {
  assert.deepEqual((await propose(article, "제목을 “호주 투어 소식”으로 바꿔줘")).patch, { title: "호주 투어 소식" });
  assert.deepEqual((await propose(article, "제목 수정: 새로운 공연 소식")).patch, { title: "새로운 공연 소식" });
  assert.equal((await propose(article, "설문 → 조사")).after, "팬 조사이다. 일정은 미정이다.");
  assert.equal((await propose(article, "첫 문단 삭제")).after, "");
  assert.equal((await propose(article, "두 번째 문장 삭제")).after.trim(), "팬 설문이다.");
  assert.equal((await propose(article, "첫 문장을 다듬어줘", async text => {
    assert.equal(text, "팬 설문이다.");
    return "팬 조사다.";
  })).after, "팬 조사다. 일정은 미정이다.");
  for (const input of ["원문 → 기사", "문단 삭제", "첫 문단과 두 번째 문단 삭제", "없는말 → 수정"]) {
    await assert.rejects(propose(article, input));
  }
  await assert.rejects(propose({ ...article, published: false }, "첫 문단 삭제"));
  await assert.rejects(propose({ ...article, content: "**강조** 문장" + tail }, "첫 문단 삭제"));
  await assert.rejects(propose({ ...article, content: "짧은 글" }, "첫 문단 삭제"));
});

for (const mode of ["ordinary", "press", "batch"]) {
const press = mode !== "ordinary";
test("grammY preview, ownership, cancellation, stale rejection, replay and command routing, mode=" + mode, async t => {
  const source = press ? {
    ...article, generation_key: "press:12345678-1234-1234-1234-123456789abc",
    content_blocks: importMarkdownDocument(article.content),
    press_review: { provider: "", coverCredit: "", rightsConfirmed: true, embargoKnown: true },
  } : article;
  const bot = new Bot("mock", { botInfo: {
    id: 99, is_bot: true, first_name: "mock", username: "test_bot",
    can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false,
  } as never });
  let callback = "", saved = 0, deployed = 0, stale = false, passed = 0;
  const messages: string[] = [];
  t.mock.method(globalThis, "fetch", async () => { deployed++; return Response.json({ success: true }); });
  bot.api.config.use(async (_, method, payload) => {
    if (method === "sendMessage" && "text" in payload) {
      messages.push(payload.text);
      if ("reply_markup" in payload && payload.reply_markup && "inline_keyboard" in payload.reply_markup) {
        const button = payload.reply_markup.inline_keyboard[0][0];
        if ("callback_data" in button) callback = button.callback_data;
      }
    }
    return { ok: true, result: true } as never;
  });
  registerEdits(bot, "http://mock", {
    lookup: async () => source,
    save: async (original, patch) => {
      assert.equal(original, source);
      if (mode === "batch") {
        assert.ok("batch" in patch);
        assert.equal(patch.title, "새로운 공연 소식");
        assert.equal(patch.content.split("\n")[0], "새로운 첫 문단");
        assert.deepEqual(patch.review, { provider: "Casepeat" });
      } else if (press) {
        assert.ok("field" in patch);
        assert.equal(patch.field, "provider");
        assert.equal(patch.value, "커머스프렌즈");
      } else assert.deepEqual(patch, { title: "새로운 공연 소식" });
      if (stale) throw Error("원본 변경");
      saved++;
    },
  });
  bot.use(() => { passed++; });
  const send = (data = "", user = 1, text = url + (mode === "batch" ? "\n제목: 새로운 공연 소식\n첫 문단: 새로운 첫 문단\n크레딧: 자료 제공 · Casepeat" : press ? "\n자료 제공처를 커머스프렌즈로 변경해줘." : "\n제목 수정: 새로운 공연 소식")) => {
    const from = { id: user, is_bot: false, first_name: "A" };
    const message = { message_id: 7, date: 1, chat: { id: 3, type: "private" }, from, text };
    return bot.handleUpdate({ update_id: 1, ...(data ? { callback_query: { id: "x", from, message, data } } : { message }) } as never);
  };
  await send("", 1, "/daily");
  await send("publish:abc");
  assert.equal(passed, 2);
  await send();
  assert.match(messages[0], /수정 전[\s\S]+수정 후/);
  if (mode === "batch") {
    assert.equal(messages.length, 1);
    assert.equal(messages[0].match(/수정 후/g)?.length, 3);
    assert.match(messages[0], /3건 수정안.*일괄 승인/);
  }
  await send(callback, 2);
  await send(callback.replace("yes", "no"));
  await send(callback);
  assert.equal(saved, 0);
  await send();
  stale = true;
  await send(callback);
  assert.equal(messages.at(-1), "원본 변경");
  assert.equal(deployed, 0);
  stale = false;
  await send();
  await send(callback);
  await send(callback);
  assert.equal(saved, 1);
  assert.equal(deployed, 1);
  await send();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 901_000);
  await send(callback);
  assert.equal(saved, 1);
  assert.equal(deployed, 1);
});
}
