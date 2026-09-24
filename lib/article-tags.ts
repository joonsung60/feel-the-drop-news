export const KPOP_TAG = 'kpop'
export const KPOP_MENU_LABEL = 'KPOP x EDM'
export const KPOP_PATH = '/kpop-edm'

export function hasArticleTag(tags: readonly string[] | null | undefined, tag: string): boolean {
  return tags?.includes(tag) ?? false
}

export function validateArticleTags(value: unknown):
  | { ok: true; tags: string[] }
  | { ok: false; error: string } {
  if (!Array.isArray(value) || value.length > 20 ||
      value.some(tag => typeof tag !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(tag) || tag.length > 40)) {
    return { ok: false, error: '태그는 영문 소문자·숫자·하이픈으로 된 40자 이하 문자열 배열이어야 합니다 (최대 20개).' }
  }
  return { ok: true, tags: [...new Set(value)] }
}
