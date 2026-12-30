import unittest
from unittest.mock import patch
from bs4 import BeautifulSoup
from discover import render,rotate,news,dt,rows,ROOT,json
from scout import clean,due,fetch

class Tests(unittest.TestCase):
    def test_registry(self):
        a=rows('sources.csv')
        self.assertEqual(len(set(x['source_id'] for x in a)),len(a))
        for q in json.loads((ROOT/'search_queries.json').read_text()):
            self.assertNotIn('{',render(q,dt.date(2026,12,25)))
    def test_runtime_catalogs_do_not_include_research_columns(self):
        sources = rows('sources.csv')
        self.assertTrue(sources)
        for source in sources:
            self.assertEqual(set(source), {
                'source_id', 'source_name', 'country', 'source_type',
                'monitor_url', 'rss_url', 'recommended_frequency',
            })
            endpoint = source['monitor_url'] or source['rss_url']
            if endpoint:
                clean(endpoint)
        queries = json.loads((ROOT/'search_queries.json').read_text())
        self.assertTrue(queries)
        self.assertEqual(len({q['query_id'] for q in queries}), len(queries))
        for q in queries:
            self.assertTrue(set(q) <= {
                'query_id', 'country', 'language', 'query', 'query_template',
                'topic', 'recommended_frequency',
            })
        refs = rows('discovered_stories.csv')
        self.assertTrue(refs)
        for ref in refs:
            self.assertEqual(set(ref), {'original_url', 'secondary_urls'})

    def test_inventory_preserves_exclusions_without_loading_story_metadata(self):
        from discover import inventory, key
        url = rows('discovered_stories.csv')[0]['original_url']
        state = {
            'fixed.json': {'fixture': {
                'ts': 1, 'country': 'KR', 'kind': 'test', 'name': 'fixture',
                'links': {url: 'Excluded', 'https://example.test/news': 'Eligible'},
            }},
        }
        with patch('discover.read', lambda name: state.get(name, {})), patch('discover.save'):
            result = inventory()
        self.assertTrue(result[key(url)]['reference'])
        self.assertFalse(result[key('https://example.test/news')]['reference'])

    def test_next(self):
        self.assertEqual(render({'query_template':'{next_year}-{next_month}'},dt.date(2026,12,25)),'2027-1')
    def test_rotation(self):
        self.assertEqual(list(rotate('aaabc',str)),list('abcaa'))
    def test_tracking(self):
        self.assertEqual(clean('https://site.test/event?id=3&utm_campaign=x#y'),'https://site.test/event?id=3')
    def test_local(self):
        with self.assertRaises(ValueError):fetch('http://127.0.0.1/')
    def test_due(self):
        self.assertFalse(due({'recommended_frequency':'weekly'},{'ts':dt.datetime.now().timestamp()}))
    def test_rss(self):
        xml='<rss><item><title>Test</title><link>https://www.bing.com/news/?url=https%3A%2F%2Fexample.com%2Fe</link></item></rss>'
        with patch('discover.fetch',return_value=('',BeautifulSoup(xml,'xml'))):
            self.assertEqual(news('test','en')[0]['url'],'https://example.com/e')

class DailyLimit(unittest.TestCase):
    def test_cap_and_short_batch(self):
        import pick
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as tmp, patch.object(pick,'STATE',type(ROOT)(tmp)):
            for count in (2,12):
                rows={i:dict(body='EDM '*150,reference=False,url=f'https://site{i}.test/a',
                             headline='EDM',title='EDM',published_at=None,first=0,
                             origins={'a':dict(path='search',country=str(i))}) for i in range(count)}
                saved={}
                with patch.object(pick,'read',lambda key: rows if key=='candidates.json' else {}), patch.object(pick,'save',saved.__setitem__):
                    pick.pick()
                self.assertEqual(len(saved['selected.json']),min(count,10))
        self.assertIn('sources.slice(0,10)',(ROOT.parent.parent/'scripts/expansion-deliver.ts').read_text())
