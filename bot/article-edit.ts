import { importMarkdownDocument, projectBlocksToContent, validateArticleBlockDocument } from "../lib/article-blocks";
import { validateMinimumPublishContent } from "../lib/article-publish-validation";
import { isPressKey, type PressReview } from "../lib/press-release";
import { proposeCredit } from "./press-edit";

export type Article = {
  id: string; slug: string | null; published: boolean; title: string;
  generation_key: string | null; content: string; content_blocks: unknown;
  press_review?: PressReview; image_url?: string | null; cover_image_mode?: string | null;
  press_publish_claim?: string | null; press_deploy_claimed_at?: string | null;
};
const clarify = "대상을 하나로 확인할 수 없습니다. URL과 함께 ‘첫 문단 수정: 새 내용’ 또는 ‘원문 → 수정문’ 형식으로 다시 보내주세요.";

export function requestFrom(text: string) {
  const urls = text.match(/https?:\/\/[^\s]+/gi) ?? [];
  const match = urls[0]?.match(/^https?:\/\/(?:www\.)?feel-the-drop\.com\/articles\/([^/?#]+)\/?(?:[?#].*)?$/i);
  if (!match || urls.length !== 1) throw Error("발행 기사 URL 한 개와 수정 요청을 함께 보내주세요.");
  const key = decodeURIComponent(match[1]);
  const instruction = text.replace(urls[0], "").trim();
  if (!/^[\p{L}\p{N}_-]+$/u.test(key) || !instruction) throw Error(clarify);
  return { key, instruction };
}

async function rewrite(before: string, instruction: string): Promise<string> {
  const model = process.env.OLLAMA_MODEL;
  if (!model) throw Error("OLLAMA_MODEL 설정이 필요합니다.");
  const response = await fetch((process.env.OLLAMA_BASE_URL || "http://localhost:11434") + "/api/generate", {
    method: "POST", headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(180_000),
    body: JSON.stringify({
      model, stream: false, think: false, format: "json", options: { temperature: 0 },
      prompt: '한국어 기사 편집자. 다음 JSON의 before 한 부분만 instruction대로 수정해 {"after":"수정문"}만 출력. 사실 추가 금지. 지시가 불명확하거나 직접 지정한 교체문, 삭제 요청이면 {"after":null} 출력.\n' +
        JSON.stringify({ before, instruction }),
    }),
  }).catch(() => { throw Error("Ollama 연결 실패 또는 시간 초과"); });
  if (!response.ok) throw Error("Ollama 오류 HTTP " + response.status);
  try {
    return JSON.parse((await response.json()).response).after;
  } catch { throw Error("Ollama 응답 해석 실패. 수정문을 직접 지정해주세요."); }
}

export async function propose(article: Article, instruction: string, generate = rewrite) {
  if (!article.published) throw Error("발행된 기사만 수정할 수 있습니다.");
  const press = isPressKey(article.generation_key);
  if (!press && /^press:/i.test(article.generation_key ?? "")) throw Error("보도자료 식별자가 올바르지 않습니다.");
  const parsed = validateArticleBlockDocument(article.content_blocks);
  const doc = parsed.ok ? structuredClone(parsed.document) : importMarkdownDocument(article.content);
  if (press) {
    if (article.press_publish_claim || article.press_deploy_claimed_at) throw Error("보도자료 처리 중입니다. 완료 후 다시 요청해주세요.");
    if (!parsed.ok || projectBlocksToContent(doc) !== article.content) throw Error("보도자료 본문과 블록이 일치하지 않습니다.");
    if (/^(자료\s*제공처|대표\s*이미지|본문.*이미지|이미지\s*크레딧)/.test(instruction)) {
      return proposeCredit(article, doc, instruction);
    }
  }
  const paragraphs = doc.blocks.flatMap((block, index) => block.type === "paragraph"
    ? [{ index, text: projectBlocksToContent({ version: 1, blocks: [block] }) }] : []);

  const quoted = instruction.match(/^[“"‘'](.+?)[”"’'](?:을|를)?\s*[“"‘'](.+?)[”"’'](?:으)?로\s*(?:바꿔|수정|교체|정정|고쳐).*$/);
  const arrow = instruction.match(/^(.+?)\s*→\s*(.+)$/);
  const deletion = instruction.match(/^[“"‘'](.+?)[”"’'](?:을|를)?\s*삭제(?:해줘)?[.!]?$/);
  const pair = quoted || arrow || deletion;
  const named = instruction.match(/^(제목|(?:첫(?:\s*번째)?|두\s*번째|세\s*번째|\d+(?:\s*번째)?)\s*(?:문단|문장))(?:을|를)?\s*[“"‘'](.+)[”"’'](?:으)?로\s*(?:바꿔|수정|교체|변경|고쳐)(?:해)?\s*(?:줘|주세요)?[.!]?$/);
  const explicit = instruction.match(/(?:^|\n)\s*(제목|(?:첫(?:\s*번째)?|두\s*번째|세\s*번째|\d+(?:\s*번째)?)\s*(?:문단|문장))(?:을|를)?\s*(?:다음(?:과 같이|\s*내용으로)\s*)?(?:수정|교체|변경|바꿔|고쳐)?(?:해\s*줘|해\s*주세요|줘)?[.!]?\s*(?:[:：]|\n)\s*([\s\S]+)$/);
  let before: string;
  let after: string;
  let paragraph = -1;
  let start = 0;
  let label = "제목";
  if (pair) {
    before = pair[1].trim();
    after = deletion ? "" : pair[2].trim();
    const texts = [article.title, ...paragraphs.map(p => p.text)];
    const hits = texts.flatMap((text, i) => {
      const pos = text.indexOf(before);
      if (pos !== text.lastIndexOf(before)) throw Error(clarify);
      return pos < 0 ? [] : [{ paragraph: i - 1, pos }];
    });
    if (!before || hits.length !== 1 || after.includes("→")) throw Error(clarify);
    paragraph = hits[0].paragraph;
    start = hits[0].pos;
  } else {
    const targets = (named?.[1] ?? explicit?.[1] ?? instruction).match(/제목|(?:첫(?:\s*번째)?|두\s*번째|세\s*번째|\d+(?:\s*번째)?)\s*(?:문단|문장)/g);
    if (targets?.length !== 1) throw Error(clarify);
    const target = targets[0];
    before = article.title;
    if (target !== "제목") {
      let n = ({ 첫: 1, 두: 2, 세: 3 }[target[0]] ?? parseInt(target)) - 1;
      if (target.endsWith("문장")) {
        for (const [i, p] of paragraphs.entries()) {
          const segments = Array.from(new Intl.Segmenter("ko", { granularity: "sentence" }).segment(p.text));
          if (segments[n]) {
            paragraph = i;
            before = segments[n].segment.trim();
            start = p.text.indexOf(before, segments[n].index);
            break;
          }
          n -= segments.length;
        }
      } else if (paragraphs[n]) {
        paragraph = n;
        before = paragraphs[n].text;
      }
      if (paragraph < 0) throw Error(clarify);
    }
    const action = instruction.replace(target, "").trim();
    if (named) after = named[2];
    else if (explicit) after = explicit[2].trim();
    else if (/^(?:을|를)?\s*삭제(?:해\s*줘|해\s*주세요)?[.!]?$/.test(action)) after = "";
    else {
      if (/["“”‘’'：:\n]|문단|문장|삭제|교체|다음과|아래|으?로\s*(바꿔|변경|수정)/.test(action) ||
          !/간결|짧게|줄여|다듬|자연스럽|오탈자|맞춤법|오타|부드럽|반영해|명확하게/.test(action)) throw Error(clarify);
      after = await generate(before, instruction);
      if (typeof after !== "string" || !after.trim()) throw Error(clarify);
    }
  }
  if (!before || before === after || /[\r\n<>]|\]\(|!\[/.test(after)) throw Error(clarify);
  const replace = (text: string) => text.slice(0, start) + after + text.slice(start + before.length);
  if (paragraph < 0) {
    const title = replace(article.title);
    if (title.trim().length < 4) throw Error("제목은 4자 이상이어야 합니다.");
    return { label, before: article.title, after: title, patch: { title } };
  }
  const p = paragraphs[paragraph];
  label = (paragraph + 1) + "문단";
  const block = doc.blocks[p.index];
  if (block.type !== "paragraph") throw Error(clarify);
  const plain = block.content.length === 1 && block.content[0].type === "text" && !/https?:\/\/|!\[|\]\(/.test(p.text);
  if (!plain) {
    if (press && pair && after) {
      const part = block.content.find(c => c.type === "text" && c.text.includes(before));
      if (part?.type === "text" && !/https?:\/\/|!\[|\]\(/.test(part.text)) {
        part.text = part.text.replace(before, () => after);
        const content = projectBlocksToContent(doc);
        const invalid = validateMinimumPublishContent(content);
        if (invalid) throw Error(invalid.body.error);
        return { label, before: p.text, after: replace(p.text), patch: { content, content_blocks: doc } };
      }
    }
    throw Error("서식이나 링크가 있는 문단은 편집기에서 수정해주세요.");
  }
  if (block.content[0].type !== "text") throw Error(clarify);
  const next = after ? replace(p.text) : replace(p.text).trim();
  let content: string;
  if (article.content_blocks !== null) {
    if (!parsed.ok || projectBlocksToContent(doc) !== article.content) throw Error("본문과 블록이 일치하지 않습니다.");
    if (next.trim()) block.content[0].text = next;
    else doc.blocks.splice(p.index, 1);
    content = projectBlocksToContent(doc);
  } else {
    const source = article.content;
    const raw = source.includes("\r\n") ? p.text.replaceAll("\n", "\r\n") : p.text;
    const offset = source.indexOf(raw);
    if (offset < 0 || offset !== source.lastIndexOf(raw)) throw Error(clarify);
    const prefix = source.slice(0, offset);
    const suffix = source.slice(offset + raw.length);
    if (!/(?:^|\n)[ \t]*$/.test(prefix) || !/^[ \t]*(?:\r?\n|$)/.test(suffix)) throw Error(clarify);
    content = prefix + next.replaceAll("\n", raw.includes("\r\n") ? "\r\n" : "\n") + suffix;
    if (next.trim()) block.content[0].text = next.trim();
    else doc.blocks.splice(p.index, 1);
    if (JSON.stringify(importMarkdownDocument(content)) !== JSON.stringify(doc)) throw Error("본문 서식이 변경되어 중단했습니다.");
  }
  if (press && !doc.blocks.some(b => b.type === "paragraph")) throw Error("마지막 본문 문단은 삭제할 수 없습니다.");
  const invalid = validateMinimumPublishContent(content);
  if (invalid) throw Error(invalid.body.error);
  return { label, before: p.text, after: next, patch: { content, content_blocks: parsed.ok ? doc : null } };
}
