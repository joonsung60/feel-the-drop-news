import { articleCountries, countryName } from '@/lib/countries'
import { ArticleBadges } from '@/components/ArticleBadges'
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, permanentRedirect } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { loadArticleRecommendations, loadClusterImageUrl } from "@/lib/articles";
import { ArticleCard } from "@/components/ArticleCard";
import { JsonLd } from "@/components/JsonLd";
import { DEFAULT_OG_IMAGE_URL, EDITOR_NAME, getArticlePath, getArticleUrl, ORGANIZATION_LOGO_URL, PUBLISHER, RSS_ALTERNATE, SITE_URL } from "@/lib/site";
import { createBreadcrumbJsonLd, ORGANIZATION_ID } from "@/lib/seo";
import { ArticleRenderer, getFeatureHeadings } from "@/components/ArticleRenderer";
import FeatureSidebar from "@/components/FeatureSidebar";
import { FeatureMobileContents } from "@/components/FeatureContents";
import { articleMetadataTitle, episodeTitle } from "@/lib/feature-title";
import { loadFeatureLinks } from "@/lib/article-features";
import { categoryLabel, matchesCategory } from "@/lib/taxonomy";
import { extractFirstMarkdownImage } from "@/lib/article-body";
import { createArticleExcerpt } from "@/lib/excerpt";
import { resolveArticleCoverImage, shouldShowCoverInArticle, type ArticleCoverImageMode } from "@/lib/article-cover";

// ── 원본 유지 — 데이터/유틸 ───────────────────────────

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ARTICLE_SELECT =
  "id, title, content, content_blocks, published, published_at, created_at, updated_at, cluster_id, image_url, cover_image_mode, cover_image_path, show_cover_in_article, slug, category, genre, tags, series_id, series_episode, ...feature_series(series_name:name)";

export async function generateStaticParams() {
  const { data, error } = await supabase
    .from("articles")
    .select("id, slug")
    .eq("published", true);
  if (error) throw new Error(`Failed to generate article routes: ${error.message}`);
  return (data ?? []).map((row: { id: string; slug: string | null }) => ({
    slug: row.slug ?? row.id,
  }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const { data } = await loadArticle(slug);

  if (!data) {
    return {
      title: "기사 없음 | FEEL THE DROP",
      description: "한국어 EDM 뉴스 종합",
    };
  }

  const description = createMetaDescription(data.content, data.content_blocks);
  const imageUrl = await resolveCoverForArticle(data);
  const articlePath = getArticlePath(data);
  const title = articleMetadataTitle(data.title, data.series_name, data.series_episode);

  return {
    title: `${title} | FEEL THE DROP`,
    description,
    alternates: {
      canonical: articlePath,
      types: { "application/rss+xml": RSS_ALTERNATE },
    },
    openGraph: {
      title,
      description,
      type: "article",
      url: articlePath,
      locale: "ko_KR",
      siteName: PUBLISHER,
      publishedTime: data.published_at ?? data.created_at,
      modifiedTime: data.updated_at ?? undefined,
      images: [{ url: imageUrl ?? DEFAULT_OG_IMAGE_URL }],
    },
    authors: [{ name: EDITOR_NAME }],
  };
}

type ArticleDetail = {
  series_id: string | null;
  series_episode: number | null;
  series_name: string | null;
  id: string;
  title: string;
  content: string;
  content_blocks: unknown | null;
  published: boolean;
  published_at: string | null;
  created_at: string;
  updated_at: string | null;
  cluster_id: string | null;
  image_url: string | null;
  cover_image_mode: ArticleCoverImageMode;
  cover_image_path: string | null;
  show_cover_in_article: boolean | null;
  slug: string | null;
  category: string | null;
  genre: string | null;
  tags: string[] | null;
};

async function loadArticle(key: string): Promise<{
  data: ArticleDetail | null;
  errorMessage: string | null;
}> {
  const bySlug = await supabase
    .from("articles")
    .select(ARTICLE_SELECT)
    .eq("slug", key)
    .eq("published", true)
    .maybeSingle();
  if (bySlug.error) return handleArticleQueryError(bySlug.error.message);
  if (bySlug.data)
    return { data: bySlug.data as ArticleDetail, errorMessage: null };

  if (UUID_PATTERN.test(key)) {
    const byId = await supabase
      .from("articles")
      .select(ARTICLE_SELECT)
      .eq("id", key)
      .eq("published", true)
      .maybeSingle();
    if (byId.error) return handleArticleQueryError(byId.error.message);
    return {
      data: (byId.data as ArticleDetail | null) ?? null,
      errorMessage: null,
    };
  }

  return { data: null, errorMessage: null };
}

function handleArticleQueryError(message: string): {
  data: null;
  errorMessage: string;
} {
  if (process.env.BUILD_STATIC === "1") {
    throw new Error(`Failed to load article during static export: ${message}`);
  }
  return { data: null, errorMessage: message };
}

function createMetaDescription(content: string, contentBlocks: unknown | null): string {
  const normalized = createArticleExcerpt(content, Number.MAX_SAFE_INTEGER, contentBlocks);
  if (normalized.length <= 155) return normalized || "한국어 EDM 뉴스 종합";
  return `${normalized.slice(0, 152).replace(/\s+\S*$/, "")}...`;
}

async function resolveCoverForArticle(article: Pick<ArticleDetail, "cover_image_mode" | "image_url" | "cluster_id" | "content">) {
  const clusterImageUrl = article.cover_image_mode === "none" || article.cover_image_mode === "custom"
    ? null
    : await loadClusterImageUrl(article.cluster_id);
  return resolveArticleCoverImage({
    mode: article.cover_image_mode,
    articleImageUrl: article.image_url,
    clusterImageUrl,
    inlineImageUrl: extractFirstMarkdownImage(article.content),
  });
}

function formatDate(iso: string) {
  return new Date(iso).toLocaleDateString("ko-KR", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

// ── 페이지 ────────────────────────────────────────────

export default async function ArticlePage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const { data, errorMessage } = await loadArticle(slug);

  if (errorMessage) {
    return (
      <div className="max-w-3xl mx-auto px-4 md:px-6 py-12">
        <BackLink />
        <div className="mt-6 p-4 border border-red-200 bg-red-50 text-red-700 text-sm">
          기사를 불러오지 못했습니다: {errorMessage}
        </div>
      </div>
    );
  }

  if (!data) notFound();

  if (data.slug && slug !== data.slug) {
    permanentRedirect(getArticlePath(data));
  }

  const article = data;
  const headline = episodeTitle(article.title, article.series_name, article.series_episode);
  const articleImageUrl = await resolveCoverForArticle(article);
  const leadingImageUrl = shouldShowCoverInArticle(article.show_cover_in_article)
    ? articleImageUrl
    : null;

  const articlePath = getArticlePath(article);
  const articleUrl = getArticleUrl(article);
  const description = createMetaDescription(article.content, article.content_blocks);
  const publishedAt = toIsoDate(article.published_at ?? article.created_at);
  const modifiedAt = toIsoDate(article.updated_at ?? article.published_at ?? article.created_at);
  const structuredImageUrl = articleImageUrl ?? DEFAULT_OG_IMAGE_URL;
  const organization = {
    "@type": "Organization",
    "@id": ORGANIZATION_ID,
    name: PUBLISHER,
    url: `${SITE_URL}/`,
    logo: {
      "@type": "ImageObject",
      url: ORGANIZATION_LOGO_URL,
    },
  };
  const author = {
    "@type": "Person",
    name: EDITOR_NAME,
  };
  const newsArticleJsonLd = {
    "@context": "https://schema.org",
    "@type": "NewsArticle",
    headline,
    description,
    mainEntityOfPage: {
      "@type": "WebPage",
      "@id": articleUrl,
    },
    datePublished: publishedAt,
    dateModified: modifiedAt,
    image: [structuredImageUrl],
    articleSection: article.category ?? article.genre ?? "기사",
    inLanguage: "ko-KR",
    author,
    publisher: organization,
  };
  const breadcrumbJsonLd = createBreadcrumbJsonLd([
    { name: "홈", path: "/" },
    { name: headline, path: articlePath },
  ]);

  const showUpdated =
    article.published_at &&
    article.updated_at &&
    article.updated_at !== article.published_at;

  const isFeature = matchesCategory(article.category, 'features');
  const featureLinks = isFeature ? await loadFeatureLinks(article) : null;
  const headings = isFeature ? getFeatureHeadings(article.content_blocks) : [];
  const { related, latest } = isFeature
    ? { related: [], latest: [] }
    : await loadArticleRecommendations(article);
  const useArticleGrid = isFeature || related.length > 0;

  return (
    <div className="max-w-[1280px] mx-auto px-4 md:px-6 lg:px-8 py-8 md:py-12">
      <JsonLd data={newsArticleJsonLd} />
      <JsonLd data={breadcrumbJsonLd} />
      {isFeature ? (
        <Link href="/features/" className="text-sm text-gray-500 hover:text-black">← 특집 목록으로</Link>
      ) : <BackLink />}

      <div className={useArticleGrid ? "mt-6 grid gap-y-8 lg:has-[aside]:grid-cols-[minmax(0,720px)_minmax(240px,330px)] lg:has-[aside]:justify-between lg:gap-x-12" : "contents"}>
      <article className={useArticleGrid ? "w-full min-w-0 max-w-[720px] lg:only:justify-self-center" : "mt-6 max-w-[720px]"}>
        {/* 날짜 + 초안 뱃지 */}
        <div className="flex flex-wrap items-center gap-2 mb-4 text-xs text-gray-500">
          {article.published_at ? (
            <time>발행 {formatDate(article.published_at)}</time>
          ) : (
            <time>생성 {formatDate(article.created_at)}</time>
          )}
          {showUpdated && article.updated_at && (
            <span className="text-gray-400">
              · 수정됨 {formatDate(article.updated_at)}
            </span>
          )}
          {!article.published && (
            <span className="px-1.5 py-0.5 bg-gray-200 text-gray-600 text-[11px] font-medium">
              초안
            </span>
          )}
        </div>

        {/* 카테고리 + 장르 배지 */}
        {Boolean(article.category || article.genre || article.tags?.length) && (
          <div className="flex flex-wrap items-center gap-1.5 mb-4">
            <ArticleBadges category={article.category} tags={article.tags} />
            {articleCountries(article.tags).map(code => (
              <Link key={code} href={`/countries/${code}/`} className="border border-zinc-300 px-2 py-1 text-xs font-medium hover:border-black">
                {countryName(code)}
              </Link>
            ))}
            {article.genre && (
              <span
                className="inline-block px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider border border-gray-300 text-gray-600"
                style={{ fontFamily: "var(--font-display), sans-serif" }}
              >
                {article.genre}
              </span>
            )}
          </div>
        )}

        {/* 제목 */}
        {isFeature && article.series_name && article.series_episode != null && (
          <p className="mb-2 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm font-semibold text-neutral-600">
            <span>{article.series_name}</span>
            <span className="border-l border-neutral-300 pl-2">{article.series_episode}회</span>
          </p>
        )}
        <h1 className={`text-2xl sm:text-3xl md:text-4xl font-black leading-tight tracking-tight mb-4${isFeature ? ' break-keep [overflow-wrap:anywhere]' : ''}`}>
          {headline}
        </h1>

        {/* 작성자 구분선 */}
        <div className="mb-8 pb-4 border-b border-gray-200 text-sm">
          <span className="text-gray-500">기사 · 편집</span>
          <span className="ml-2 text-gray-800 font-medium">{EDITOR_NAME}</span>
        </div>

        {/* 본문 블록 */}
        {isFeature && <FeatureMobileContents headings={headings} />}
        <ArticleRenderer
          content={article.content}
          contentBlocks={article.content_blocks}
          leadingImageUrl={leadingImageUrl}
          enableHeadingAnchors={isFeature}
        />

        {/* 하단 */}
        {featureLinks && (featureLinks.previousEpisode || featureLinks.nextEpisode) && (
          <nav aria-label="연재 이전 편·다음 편" className="mt-10 grid divide-y border-y border-neutral-300 sm:grid-cols-2 sm:divide-y-0">
            {([['이전 편', featureLinks.previousEpisode], ['다음 편', featureLinks.nextEpisode]] as const).map(([label, item]) => item && (
              <Link key={label} href={item.href} className={`group min-w-0 py-4 ${label === '다음 편' ? 'sm:col-start-2 sm:pl-5 sm:text-right' : 'sm:pr-5'}`}>
                <span className="mb-1 block text-xs font-semibold text-neutral-600">{label} · {item.episode}회</span>
                <span className="font-bold break-keep group-hover:underline underline-offset-4">{item.title}</span>
              </Link>
            ))}
          </nav>
        )}
        {!isFeature && <div className="mt-12 pt-8 border-t border-gray-200">
          <BackLink />
        </div>}
      </article>
      {featureLinks && <FeatureSidebar headings={headings} {...featureLinks} />}
      {related.length > 0 && (
        <aside aria-labelledby="read-together" className="min-w-0 self-start border-t-2 border-black pt-4 lg:sticky lg:top-40">
          <h2 id="read-together" className="mb-2 text-lg font-bold tracking-tight">함께 읽기</h2>
          <ul className="divide-y divide-neutral-200">
            {related.map(({ article: item, reason }) => (
              <li key={item.id}>
                <Link href={getArticlePath(item)} className="group flex items-start gap-3 py-4">
                  {item.imageUrl && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={item.imageUrl} alt="" loading="lazy" decoding="async" className="size-16 shrink-0 bg-neutral-100 object-cover" />
                  )}
                  <span className="min-w-0">
                    <span className="mb-1 block text-xs font-bold uppercase tracking-wider text-neutral-600">{reason}</span>
                    <span className="text-sm font-bold leading-relaxed break-keep [overflow-wrap:anywhere] group-hover:underline underline-offset-4">{item.title}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </aside>
      )}
      </div>

      {latest.length > 0 && article.category && (
        <section className="mt-16 pt-12 border-t border-gray-200 max-w-[1280px]">
          <h2
            className="text-sm font-bold tracking-[0.2em] uppercase mb-8"
            style={{ fontFamily: "var(--font-display), sans-serif" }}
          >
            최신 {categoryLabel(article.category)}
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-10">
            {latest.map((a) => (
              <ArticleCard key={a.id} article={a} />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function BackLink() {
  return (
    <Link
      href="/"
      className="text-sm text-gray-500 hover:text-black transition-colors"
    >
      ← 목록으로
    </Link>
  );
}

function toIsoDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid article date: ${value}`);
  }
  return date.toISOString();
}
