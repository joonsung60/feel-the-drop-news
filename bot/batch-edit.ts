import { propose, type Article } from "./article-edit";

const invalid = "묶음 수정 전체 보류. 각 줄에 ‘대상: 수정문’을 하나씩 적어주세요. 크레딧은 제공처 또는 이미지 위치를 지정해주세요.";
const field = /^(제목|(?:첫(?:\s*번째)?|두\s*번째|세\s*번째|\d+(?:\s*번째)?)\s*(?:문단|문장)|자료\s*제공처|대표\s*이미지\s*크레딧|본문\s*(?:첫(?:\s*번째)?|두\s*번째|세\s*번째|네\s*번째|다섯\s*번째|\d+\s*(?:번(?:째)?)?)\s*이미지\s*크레딧)(?:\s*수정)?\s*[:：]\s*(.+)$/;

const marker = /(?:제목|문단|문장|제공처|크레딧)(?:\s*수정)?\s*[:：]/g;

export async function plan(article: Article, instruction: string) {
  const lines = instruction.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (lines.some(line => (line.match(marker)?.length ?? 0) > 1)) throw Error(invalid);
  const intro = lines[0]?.match(/^다음\s*(두|세|네|다섯|\d+)\s*(?:개\s*)?(?:부분|항목)을\s*수정해\s*(?:줘|주세요)[.!]?$/);
  if (!intro && lines.length === 2 && /[:：]$/.test(lines[0]) && !lines[1].match(marker)) {
    return propose(article, instruction);
  }
  if (!intro && (lines.length < 2 || !lines.some(s => s.match(marker)))) {
    return propose(article, instruction);
  }
  if (intro) {
    lines.shift();
    const count = ({ 두: 2, 세: 3, 네: 4, 다섯: 5 }[intro[1]] ?? Number(intro[1]));
    if (count !== lines.filter(s => !/^나머지 내용은 그대로 유지해줘[.!]?$/.test(s)).length) throw Error(invalid);
  }
  if (/^나머지 내용은 그대로 유지해줘[.!]?$/.test(lines.at(-1) ?? "")) lines.pop();
  if (lines.length < 2) throw Error(invalid);
  const noModel = async (): Promise<never> => { throw Error(invalid); };
  const changes: { label: string; before: string; after: string }[] = [];
  const targets: { cmd: string; paragraph: number; index: number }[] = [];
  for (const line of lines) {
    const match = line.replace(/^크레딧\s*[:：]\s*자료\s*제공\s*·\s*/, "자료 제공처: ").match(field);
    if (!match || !match[2].trim() || match[2].includes("→")) throw Error(invalid);
    const cmd = match[1] + ": " + match[2].trim();
    // Resolve every ordinal on the original before composing any patches.
    const { label, before, after } = await propose(article, cmd, noModel);
    if (changes.some(c => c.label === label)) throw Error("수정 대상이 겹칩니다. 한 문단은 한 번만 지정해주세요.");
    const paragraph = Number(label.match(/^(\d+)문단$/)?.[1] ?? 0);
    targets.push({ cmd, paragraph, index: changes.length });
    changes.push({ label, before, after });
  }

  // Earlier changes can alter sentence counts. Apply later paragraphs first.
  const draft = structuredClone(article);
  const review: Record<string, string> = {};
  for (const { cmd, index } of targets.sort((a, b) => b.paragraph - a.paragraph)) {
    const { label, before, after, patch } = await propose(draft, cmd, noModel);
    const expected = changes[index];
    if (label !== expected.label || before !== expected.before || after !== expected.after) throw Error(invalid);
    if ("title" in patch && typeof patch.title === "string") draft.title = patch.title;
    else if ("content" in patch && typeof patch.content === "string") {
      draft.content = patch.content;
      draft.content_blocks = patch.content_blocks;
      if ("field" in patch && typeof patch.field === "string") {
        if (!draft.press_review) throw Error(invalid);
        review[patch.field] = patch.value;
        draft.press_review = { ...draft.press_review, [patch.field]: patch.value };
      }
    } else throw Error(invalid);
  }
  return { changes, patch: { batch: true, title: draft.title, content: draft.content, content_blocks: draft.content_blocks, review } };
}
