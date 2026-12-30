import unittest
import tempfile
from pathlib import Path
from copy import deepcopy
from datetime import datetime, timezone, timedelta
from unittest.mock import AsyncMock

from discovery import Budget, discover, parse_detail
from discovery_precise import process_pending
from test_discovery import TODAY, FakeHttp, state

class FinalizationTests(unittest.IsolatedAsyncioTestCase):
    def test_numbered_programs_keep_alt_facts_separate(self):
        html = """<section class="detail-section-1"><dl class="detail-info"><dt>기간</dt><dd>2026-09-26 ~ 2026-09-27</dd></dl><p>축제 안내</p><img alt="체험 1 무소음 DJ 파티 운영시간 2026.9.26 17:00~17:30 체험장소 야외광장 방문객 현장접수 무료 참여 체험 2 댄스 클래스 운영시간 2026.9.27 14:00~14:50 체험장소 대공연장 회원 전용" /></section>"""
        detail = parse_detail('seoul', html, TODAY)
        units = detail['precision_units']
        self.assertEqual(len(units), 1)
        self.assertEqual(units[0]['field'], 'body_alt')
        self.assertNotIn('대공연장', units[0]['text'])
        self.assertNotIn('회원 전용', units[0]['text'])
        self.assertEqual(units[0]['date']['end'], '2026-09-26')

    def test_program_cannot_borrow_adjacent_date_or_access(self):
        html = """<section class="detail-section-1"><p>프로그램 1 DJ 파티 장소 야외광장 프로그램 2 체험 교실 2026.9.27 14:00 무료 입장</p></section>"""
        detail = parse_detail('seoul', html, TODAY)
        self.assertFalse(detail['precision_units'])
        self.assertIn('program_evidence_incomplete', detail['review_flags'])

    async def test_transient_failure_retries_only_after_backoff_and_once(self):
        st = state(); report = await discover(st, Budget(), TODAY, FakeHttp())
        card = next(c for c in report['items'] if c['status'] == 'precision_pending')
        report['items'] = [card]
        backend = type('Backend', (), {'exists': AsyncMock(return_value=False),
            'harvest': AsyncMock(return_value={'status':'failed', 'retryable':True, 'failure_stage':'model'})})()
        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp)/'ledger.json'
            await process_pending(report, st, 3, backend, ledger)
            again = await discover(st, Budget(), TODAY, FakeHttp())
            again['items'] = [c for c in again['items'] if c['url'] == card['url']]
            await process_pending(again, st, 3, backend, ledger)
            self.assertEqual(backend.harvest.await_count, 1)
            st['items'][card['url']]['retry_after'] = (datetime.now(timezone.utc)-timedelta(seconds=1)).isoformat()
            again = await discover(st, Budget(), TODAY, FakeHttp())
            again['items'] = [c for c in again['items'] if c['url'] == card['url']]
            await process_pending(again, st, 3, backend, ledger)
            self.assertEqual(backend.harvest.await_count, 2)
            st['items'][card['url']]['retry_after'] = '2000-01-01T00:00:00+00:00'
            again = await discover(st, Budget(), TODAY, FakeHttp())
            again['items'] = [c for c in again['items'] if c['url'] == card['url']]
            await process_pending(again, st, 3, backend, ledger)
            self.assertEqual(backend.harvest.await_count, 2)
            self.assertEqual(next(c for c in again['items'] if c['url']==card['url'])['status'], 'failed')

    async def test_database_transient_failure_recovers_without_spending_model_budget(self):
        import requests
        st = state(); report = await discover(st, Budget(), TODAY, FakeHttp())
        card = next(c for c in report['items'] if c['status'] == 'precision_pending')
        report['items'] = [card]
        backend = type('Backend', (), {'exists': AsyncMock(side_effect=[requests.Timeout(), False]),
            'harvest': AsyncMock(return_value={'status':'needs_verification'})})()
        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp)/'ledger.json'
            await process_pending(report, st, 1, backend, ledger)
            self.assertEqual(report['precision_calls'], 0)
            st['items'][card['url']]['retry_after'] = '2000-01-01T00:00:00+00:00'
            again = await discover(st, Budget(), TODAY, FakeHttp())
            again['items'] = [c for c in again['items'] if c['url'] == card['url']]
            await process_pending(again, st, 1, backend, ledger)
            self.assertEqual(backend.harvest.await_count, 1)


    async def test_http_backoff_does_not_reopen_cached_pending_candidate(self):
        st = state(); report = await discover(st, Budget(), TODAY, FakeHttp())
        card = next(c for c in report['items'] if c['status']=='precision_pending')
        st['items'][card['url']]['checked_at']='2000-01-01T00:00:00+09:00'
        await discover(st, Budget(), TODAY, FakeHttp(fail=True))
        http = FakeHttp()
        report = await discover(st, Budget(), TODAY, http)
        current = next(c for c in report['items'] if c['url']==card['url'])
        self.assertEqual(current['status'], 'failed')
        self.assertFalse(any(r['url']==card['url'] for r in http.requests))
        st['items'][card['url']]['http_failure']['after']='2000-01-01T00:00:00+09:00'
        await discover(st, Budget(), TODAY, FakeHttp(fail=True))
        st['items'][card['url']]['http_failure']['after']='2000-01-01T00:00:00+09:00'
        http=FakeHttp();await discover(st, Budget(), TODAY, http)
        self.assertFalse(any(r['url']==card['url'] for r in http.requests))

    async def test_precision_retry_waits_for_successful_http_refresh(self):
        st=state();report=await discover(st, Budget(), TODAY, FakeHttp())
        card=next(c for c in report['items'] if c['status']=='precision_pending')
        entry=st['items'][card['url']]
        entry.update(last_error='http_503', retry_after='2000-01-01T00:00:00+09:00',
                     precision_failure={'hash':card['detail']['hash'], 'retryable':True, 'attempts':1})
        card['status']='failed'; report['items']=[card]
        backend=type('B',(),{'exists':AsyncMock(),'harvest':AsyncMock()})()
        with tempfile.TemporaryDirectory() as tmp:
            await process_pending(report,st,1,backend,Path(tmp)/'ledger.json')
        backend.exists.assert_not_called(); backend.harvest.assert_not_called()

    async def test_program_database_dedup_keeps_unstored_sibling(self):
        from unittest.mock import Mock
        from discovery_precise import ExistingBackend
        b=ExistingBackend.__new__(ExistingBackend);b.db=Mock()
        c={'detail':{'precision_units':[{'key':'a'},{'key':'b'}]}}
        b.db.raw_article_exists.side_effect=[False, True, False]
        self.assertFalse(await b.exists('https://example.test/event', c))
        self.assertEqual(c['active_precision_units'], [{'key':'b'}])
        b.db.raw_article_exists.side_effect=[False, True, True]
        self.assertTrue(await b.exists('https://example.test/event', c))


class BridgeIntegration(unittest.IsolatedAsyncioTestCase):
    async def test_two_programs_one_model_call_through_real_gate_and_storage_contract(self):
        import crawler, discovery_precise
        from unittest.mock import Mock, patch
        from test_crawler import CrawlerTests
        backend = discovery_precise.ExistingBackend.__new__(discovery_precise.ExistingBackend)
        backend.c = crawler; backend.db = Mock()
        backend.db.insert_raw_article.return_value = True
        backend.config = crawler.load_config(Path(__file__).parent/'config.json')
        backend.entities = []; backend.ingestion_id = '10000000-0000-4000-8000-000000000001'
        units = []
        items = []
        for number, venue, day, time in [(1, '해변광장', '2026-09-25', '20:00'), (2, '호텔루프탑', '2026-09-26', '21:00')]:
            body = f'프로그램 {number} EDM 페스티벌 독립 무대 {time}~22:00. {day} 장소 {venue} 요금 무료 입장.'
            unit = {'key': str(number), 'text': body, 'field': 'body_alt', 'missing': []}
            units.append(unit)
            items.append(CrawlerTests().experience_item(body, event_date=day, venue=venue, evidence={
                'dance_centrality': [f'EDM 페스티벌 독립 무대 {time}~22:00'],
                'program_independence': [f'독립 무대 {time}~22:00'], 'public_access':['요금 무료 입장'],
                'schedule':[day], 'venue_or_space':[venue]}))
        card = {'url':'https://festival.seoul.go.kr/festival/main/festivalView.do?festacode=999999',
                'title':'합성 회귀 사례', 'source':'seoul', 'detail':{'precision_units': units, 'programs':units, 'body':'', 'body_html':''}}
        with tempfile.TemporaryDirectory() as tmp, patch.object(discovery_precise, 'ROOT', Path(tmp)), patch.dict('os.environ', {'OLLAMA_CRAWLER_MODEL':'mock-only'}), patch.object(crawler, 'OllamaClient') as model:
            model.return_value.harvest.return_value = items
            model.return_value.last_raw_path = None
            result = await backend.harvest(card, True)
        self.assertEqual(model.return_value.harvest.call_count, 1)
        self.assertEqual(backend.db.insert_raw_article.call_count, 2)
        self.assertEqual(result['status'], 'stored_raw')
        for i, call in enumerate(backend.db.insert_raw_article.call_args_list):
            row = call.args[0]
            self.assertEqual(row['origin'], 'correspondent')
            self.assertEqual(row['suggestion_state'], 'new')
            self.assertEqual(row['ingestion_run_id'], backend.ingestion_id)
            self.assertEqual(row['event_date'], items[i]['event_date'])
            self.assertEqual(row['facts']['venue'], items[i]['facts']['venue'])
            self.assertTrue(row['url'].endswith('#ftd-program-' + str(i+1)))

        # A missing sibling stays unresolved even if another program was stored.
        backend.db.reset_mock()
        with tempfile.TemporaryDirectory() as tmp, patch.object(discovery_precise, 'ROOT', Path(tmp)), patch.dict('os.environ', {'OLLAMA_CRAWLER_MODEL':'mock-only'}), patch.object(crawler, 'OllamaClient') as model:
            model.return_value.harvest.return_value = items[:1]
            model.return_value.last_raw_path = None
            result = await backend.harvest(card, True)
        self.assertEqual(result['status'], 'needs_verification')
        self.assertTrue(result['stored_raw'])
        self.assertTrue(any(g['reason']=='program_not_resolved' for g in result['gate']))
        # Evidence spanning two programs must not reach insertion.
        backend.db.reset_mock()
        mixed = deepcopy(items[0])
        mixed['experience_evidence']['venue_or_space'] = ['호텔루프탑']
        with tempfile.TemporaryDirectory() as tmp, patch.object(discovery_precise, 'ROOT', Path(tmp)), patch.dict('os.environ', {'OLLAMA_CRAWLER_MODEL':'mock-only'}), patch.object(crawler, 'OllamaClient') as model:
            model.return_value.harvest.return_value = [mixed]
            model.return_value.last_raw_path = None
            result = await backend.harvest(card, True)
        backend.db.insert_raw_article.assert_not_called()
        self.assertEqual(result['status'], 'needs_verification')

    async def test_insert_retry_replays_payload_without_model_or_ledger_reservation(self):
        from unittest.mock import Mock
        from discovery_precise import persist_result
        st = state(); report = await discover(st, Budget(), TODAY, FakeHttp())
        card = next(c for c in report['items'] if c['status']=='precision_pending')
        result = {'status':'failed','failure_stage':'insert','retryable':True,
                  'pending_inserts':[{'payload':{'url':card['url'],'ingestion_run_id':'test'},'retryable':True}], 'gate':[]}
        card.update(status='failed', precision_result=result)
        persist_result(st, card, card['detail']['hash'], result)
        st['items'][card['url']]['retry_after']='2000-01-01T00:00:00+00:00'
        backend = Mock(); backend.exists=AsyncMock(return_value=False); backend.harvest=AsyncMock()
        backend.db.insert_raw_article.return_value=True
        with tempfile.TemporaryDirectory() as tmp:
            report['items']=[card]
            await process_pending(report, st, 0, backend, Path(tmp)/'ledger.json')
        backend.harvest.assert_not_called()
        self.assertEqual(report['precision_calls'], 0)
        self.assertEqual(card['status'], 'stored_raw')

if __name__ == '__main__': unittest.main()
