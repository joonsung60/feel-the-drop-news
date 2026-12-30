import { plan } from "./batch-edit";
import { randomUUID } from "node:crypto";
import { Bot, InlineKeyboard } from "grammy";
import { type Article, requestFrom } from "./article-edit";

type Proposal = Awaited<ReturnType<typeof plan>>;
type Pending = { owner: string; original: Article; proposal: Proposal; expires: number };

async function database() {
  for (const key of ["NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY"]) {
    if (!process.env[key]) throw Error(key + " 설정이 필요합니다.");
  }
  return (await import("../lib/supabase-admin")).supabaseAdmin;
}

export async function lookup(key: string, db?: Awaited<ReturnType<typeof database>>) {
  const client = db ?? await database();
  const read = (column: string) => client.from("articles").select("*")
    .eq("published", true).eq(column, key).maybeSingle();
  let result = await read("slug");
  if (!result.error && !result.data && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(key)) {
    result = await read("id");
  }
  if (result.error) throw Error("기사 조회 실패 " + result.error.code);
  if (!result.data) throw Error("발행 기사를 찾지 못했습니다. URL을 확인해주세요.");
  return result.data as Article;
}

async function save(original: Article, patch: Proposal["patch"]) {
  const rpc = "batch" in patch ? "apply_telegram_batch" : "field" in patch ? "apply_telegram_press_credit" : "apply_telegram_edit";
  const { data, error } = await (await database()).rpc(rpc, { original, patch });
  if (error) throw Error("저장 실패 " + (error.code || "DB 연결을 확인해주세요."));
  if (data !== true) throw Error("원본이 변경되었거나 비공개 처리되었습니다. 다시 요청해주세요.");
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "처리 중 오류가 발생했습니다.";
}

async function requestDeploy(api: string) {
  try {
    const res = await fetch(api + "/api/deploy", { method: "POST", signal: AbortSignal.timeout(20_000) });
    const result = await res.json();
    if (res.ok && result.success) return "배포 요청 완료. 빌드 후 반영됩니다.";
    if (res.ok && result.cooldown) return null;
    const reason = res.ok ? "Cloudflare 훅 오류" : "HTTP " + res.status;
    return "배포 요청 실패 (" + reason + "). /deploy 로 재시도해주세요.";
  } catch { return "배포 API 응답 확인 실패. /deploy 로 재시도해주세요."; }
}

export function registerEdits(bot: Bot, api: string, deps = { lookup, save }) {
  const pending = new Map<string, Pending>();
  let retry: Promise<string> | undefined;
  bot.hears(/^(?!\/)[\s\S]*https?:\/\/(?:www\.)?feel-the-drop\.com\/articles\//i, async ctx => {
    try {
      const { key, instruction } = requestFrom(ctx.message.text);
      const original = await deps.lookup(key);
      const proposal = await plan(original, instruction);
      const changes = "changes" in proposal ? proposal.changes : [proposal];
      const preview = [original.title, "https://feel-the-drop.com/articles/" + key + "/",
        changes.length > 1 ? changes.length + "건 수정안 · 15분 이내 일괄 승인" : "수정안 · 15분 이내 승인", ...changes.map(({label,before,after}) =>
          label + "\n수정 전\n" + before + "\n수정 후\n" + (after || "(삭제)"))].join("\n\n");
      if (preview.length > 4000) throw Error("미리보기가 너무 깁니다. 편집기를 이용해주세요.");
      const id = randomUUID();
      const owner = ctx.from.id + "/" + ctx.chat.id;
      pending.set(id, { owner, original, proposal, expires: Date.now() + 900_000 });
      setTimeout(() => pending.delete(id), 900_000).unref();
      await ctx.reply(preview, {
        link_preview_options: { is_disabled: true },
        reply_markup: new InlineKeyboard().text(changes.length > 1 ? "일괄 승인" : "수정 승인", "edit:yes:" + id).text("취소", "edit:no:" + id),
      });
    } catch (error) { await ctx.reply(message(error)); }
  });

  bot.callbackQuery(/^edit:(yes|no):([a-f0-9-]{36})$/, async ctx => {
    const [, action, id] = ctx.match;
    const item = pending.get(id);
    if (!item || item.expires <= Date.now() || item.owner !== ctx.from.id + "/" + ctx.chat?.id) {
      await ctx.answerCallbackQuery({ text: "본인의 유효한 수정안이 아닙니다. 다시 요청해주세요.", show_alert: true });
      return;
    }
    pending.delete(id);
    await ctx.answerCallbackQuery().catch(() => {});
    await ctx.editMessageReplyMarkup().catch(() => {});
    if (action === "no") {
      await ctx.reply("수정을 취소했습니다.");
      return;
    }
    try {
      await deps.save(item.original, item.proposal.patch);
    } catch (error) { await ctx.reply(message(error)); return; }

    const status = await requestDeploy(api);
    if (status === null) {
      // Share one delayed attempt across edits without blocking Telegram polling.
      retry ??= new Promise<void>(resolve => setTimeout(resolve, 181_000).unref())
        .then(() => requestDeploy(api))
        .then(result => result ?? "배포 제한이 계속됩니다. 3분 뒤 /deploy 를 실행해주세요.")
        .finally(() => { retry = undefined; });
      void retry.then(result => ctx.reply(item.original.title + "\n" + result))
        .catch(() => console.error("배포 재시도 결과 전송 실패"));
    }
    await ctx.reply(item.original.title + "\n수정 저장 완료. " +
      (status ?? "배포 제한으로 3분 뒤 한 번 재시도합니다."));
  });
}
