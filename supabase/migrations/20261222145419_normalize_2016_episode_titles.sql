-- Only normalize the original, verified titles. Preserve later editorial edits.
update public.articles as a
set title = episode.headline
from public.feature_series as series,
  (values
    ('the-year-2016-01', 1, '페스티벌 버블의 정점과 균열'),
    ('the-year-2016-02', 2, 'EDM의 팝 시장 장악과 빅룸 이후'),
    ('the-year-2016-03', 3, '스트리밍의 대중화와 음악 소비의 개인화')
  ) as episode(slug, number, headline)
where a.series_id = series.id
  and series.name = '2026년에 돌아보는 2016년'
  and a.slug = episode.slug
  and a.series_episode = episode.number
  and a.title = format('[특집] %s (%s) - %s', series.name, episode.number, episode.headline);
