import { blocksToPlainText, projectBlocksToContent, type ArticleBlockDocument } from "../lib/article-blocks";
import { pressAttribution, type PressReview } from "../lib/press-release";
import type { Article } from "./article-edit";

const hint = "대상을 하나만 지정해주세요. 예) 자료 제공처를 A로 변경해줘 / 대표 이미지 크레딧: B / 본문 두 번째 이미지 크레딧: C (대표 이미지 제외)";
const target = /^(자료\s*제공처|대표\s*이미지\s*크레딧|본문\s*(첫(?:\s*번째)?|두\s*번째|세\s*번째|네\s*번째|다섯\s*번째|\d+\s*(?:번(?:째)?)?)\s*이미지\s*크레딧)(?:을|를)?\s*(.*)$/;

export function proposeCredit(article: Article, doc: ArticleBlockDocument, instruction: string) {
  const match = instruction.match(target);
  if (!match) throw Error(hint);
  const [, name, ordinal, action] = match;
  const value = action.match(/^[:：]\s*(.+)$/)?.[1] ??
    action.match(/^(.+?)(?:으)?로\s*(?:수정|변경|교체|정정|바꿔)(?:해)?\s*(?:줘|주세요)?[.!]?$/)?.[1];
  const after = value?.trim();
  if (!after || /[<>\r\n]|크레딧|자료\s*제공처|→|(?:변경|수정|교체)(?:해|하고)|\s(?:또는|혹은)\s/.test(after)) throw Error(hint);

  if (ordinal) {
    const n = ({ 첫: 1, 두: 2, 세: 3, 네: 4, 다섯: 5 }[ordinal.trim().split(/\s*번째/)[0]] ?? parseInt(ordinal));
    const images = doc.blocks.filter(b => b.type === "image");
    const image = images[n - 1];
    if (!image) throw Error("본문 이미지가 " + images.length + "개입니다. " + hint);
    if (images.some(b => b.src === article.image_url)) throw Error("대표 이미지가 본문에도 있어 순서를 확정할 수 없습니다.");
    if (image.credit === after) throw Error("기존 크레딧과 같습니다.");
    const before = image.credit || "(없음)";
    image.credit = after;
    return {
      label: "본문 " + n + "번째 이미지 크레딧 (대표 제외, 총 " + images.length + "개)",
      before, after, patch: { content: projectBlocksToContent(doc), content_blocks: doc },
    };
  }

  const field = name.startsWith("대표") ? "coverCredit" : "provider";
  if (field === "coverCredit" && (!article.image_url || article.cover_image_mode !== "custom")) {
    throw Error("대표 이미지를 확정할 수 없습니다.");
  }
  const review = article.press_review;
  if (!review || typeof review.provider !== "string" || typeof review.coverCredit !== "string") {
    throw Error("보도자료 제공 정보가 올바르지 않습니다.");
  }
  if (review[field] === after) throw Error("기존 제공 정보와 같습니다.");

  // Only touch the selected attribution. Never reorder unrelated blocks or flatten links.
  const prefix = field === "provider" ? "자료 제공 · " : "대표 이미지 제공 · ";
  const matches = doc.blocks.filter(b => b.type === "attribution" &&
    blocksToPlainText({ version: 1, blocks: [b] }).trimStart().startsWith(prefix.split(" ·")[0]));
  const previous = matches[0];
  if (matches.length !== Number(Boolean(review[field])) ||
      (previous && (previous.type !== "attribution" || previous.content.length !== 1 ||
        previous.content[0].type !== "text" || previous.content[0].text !== prefix + review[field]))) {
    throw Error("제공 정보와 본문 표기가 일치하지 않습니다. 편집기에서 확인해주세요.");
  }
  const updated: PressReview = { ...review, [field]: after };
  const replacement = pressAttribution({ version: 1, blocks: [] }, updated).blocks.find(b =>
    b.type === "attribution" && b.content[0].type === "text" && b.content[0].text.startsWith(prefix));
  if (!replacement) throw Error(hint);
  if (previous) doc.blocks[doc.blocks.indexOf(previous)] = replacement;
  else {
    const coverIndex = doc.blocks.findIndex(b => b.type === "attribution" &&
      b.content.some(c => "text" in c && c.text.startsWith("대표 이미지 제공 ·")));
    doc.blocks.splice(field === "provider" && coverIndex >= 0 ? coverIndex : doc.blocks.length, 0, replacement);
  }
  return {
    label: field === "provider" ? "자료 제공처" : "대표 이미지 크레딧",
    before: review[field] || "(없음)", after,
    patch: { content: projectBlocksToContent(doc), content_blocks: doc, field, value: after },
  };
}
