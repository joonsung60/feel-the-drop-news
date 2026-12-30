import asyncio
from copy import deepcopy
from datetime import date
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import AsyncMock, patch
from aiohttp import web

from discovery import (Budget, Http, SOURCES, canonical, discover, event_dates,
                       parse_detail, parse_listing, select_details, signals)
from discovery_precise import process_pending

TODAY = date(2026, 9, 15)
FIX = json.loads((Path(__file__).parent / "fixtures/discovery-pages.json").read_text())


def state():
    return {"version": 1, "items": {}, "rotation": {}}


class FakeHttp:
    def __init__(self, fail=False):
        self.started = time.monotonic()
        self.deadline = self.started+300
        self.requests = []
        self.fail = fail

    async def get(self, url, kind, sample=False):
        self.requests.append({"url": url, "kind": kind, "sample": sample, "status": 200})
        source = next(k for k, v in SOURCES.items() if url.split('/')[2] == v.split('/')[2])
        if self.fail and kind == "detail":
            return {"error": "http_429"}
        return {"html": FIX[source + ("_list" if kind == "list" else "_detail")]}


class DiscoveryTests(unittest.TestCase):
    def test_alt_card_is_selected_without_title_signal(self):
        cards, status = parse_listing("seoul", FIX["seoul_list"], TODAY)
        self.assertEqual(status, "ok")
        self.assertEqual(len(cards), 3)
        self.assertEqual(cards[0]["signals"][0]["field"], "alt")
        self.assertEqual(cards[0]["signals"][0]["word"], "디제이")
        self.assertIsNone(cards[0]["intro"])
        self.assertFalse(cards[1]["signals"])
        self.assertFalse(cards[2]["signals"])

    def test_no_menu_or_recommendation_evidence(self):
        detail = parse_detail("seoul", FIX["seoul_clean_detail"], TODAY)
        self.assertFalse(detail["signals"])
        self.assertNotIn("추천", detail["body"])
        self.assertNotIn("메뉴", detail["body"])

    def test_identifying_queries_survive(self):
        a = canonical("?mode=view&page=1&idx=12&pageSize=9", "hyundai")
        b = canonical("?idx=12&mode=view&page=8", "hyundai")
        self.assertEqual(a, b)
        self.assertNotEqual(a, canonical("?mode=view&idx=13", "hyundai"))
        self.assertNotEqual(canonical("festivalView.do?festacode=537", "seoul"), canonical("festivalView.do?festacode=736", "seoul"))
        self.assertIn("custom=keep", canonical("?mode=view&idx=12&custom=keep", "hyundai"))
        self.assertIsNone(canonical("https://evil.example/?idx=12&mode=view", "hyundai"))

    def test_english_boundaries(self):
        self.assertFalse(signals({"title": "ADJUST EDMS DJANGO"}))
        self.assertEqual(len(signals({"title": "EDM / DJ 공연"})), 2)

    def test_duplicate_cards_do_not_duplicate_candidates(self):
        cards, _ = parse_listing("seoul", FIX["seoul_list"]*2, TODAY)
        self.assertEqual(len(cards), 3)

    def test_publication_date_is_not_event_date(self):
        detail = parse_detail("busan", FIX["busan_detail"], TODAY)
        self.assertEqual(detail["date"]["class"], "unknown")
        detail = parse_detail("hyundai", FIX["hyundai_detail"], TODAY)
        self.assertEqual(detail["date"]["start"], "2026-09-05")
        self.assertEqual(detail["date"]["class"], "ended")
        self.assertEqual(event_dates("2026-09-01 ~ 2026-09-20", TODAY)["class"], "upcoming_or_ongoing")
        cards, _ = parse_listing('busan', "<div class='bo_tit'><a href='/press/58'>2024 부산바다축제 연기</a></div>", TODAY)
        self.assertEqual(cards[0]['date']['class'], 'ended')
        self.assertIsNone(cards[0]['date']['start'])

    def test_hash_ignores_menu_but_tracks_schedule(self):
        original = parse_detail("seoul", FIX["seoul_detail"], TODAY)
        menu = parse_detail("seoul", FIX["seoul_detail"].replace("조회수 123", "조회수 987"), TODAY)
        schedule = parse_detail("seoul", FIX["seoul_detail"].replace("19:30~20:00", "19:40~20:10"), TODAY)
        self.assertEqual(original["hash"], menu["hash"])
        self.assertNotEqual(original["hash"], schedule["hash"])

    def test_empty_vs_structure_failure(self):
        self.assertEqual(parse_listing("busan", "<div>JS shell</div>", TODAY)[1], "parse_failure_or_js")
        self.assertEqual(parse_listing("busan", "<td class='empty_table'>게시물이 없습니다</td>", TODAY)[1], "empty")
        with self.assertRaises(ValueError):
            parse_detail("seoul", "<nav>DJ</nav>", TODAY)

    def test_rotation_and_new_changed_priority(self):
        cards, _ = parse_listing("seoul", FIX["seoul_list"], TODAY)
        blind = deepcopy(cards[2])
        blind["url"] += "&x=2"
        cards.append(blind)
        st = state()
        first = select_details(cards, st, Budget(details=1, samples=1), TODAY)[0][0]
        second = select_details(cards, st, Budget(details=1, samples=1), TODAY)[0][0]
        self.assertNotEqual(first["url"], second["url"])
        st["items"][first["url"]] = {"listing_hash": first["listing_hash"], "checked_at": "2026-09-15"}
        self.assertEqual(select_details(cards, st, Budget(details=1, samples=1), TODAY)[0][0]["url"], second["url"])

    def test_selection_budgets_and_blind_reservation(self):
        cards, _ = parse_listing("seoul", FIX["seoul_list"], TODAY)
        selected = select_details(cards, state(), Budget(details=2, samples=1), TODAY)
        self.assertEqual(len(selected), 2)
        self.assertEqual(sum(sample for _, sample in selected), 1)
        self.assertFalse(next(c for c, sample in selected if sample)["weak_signals"])


class AsyncDiscoveryTests(unittest.IsolatedAsyncioTestCase):
    async def test_real_http_concurrency_dedup_redirect_and_deadline(self):
        active = peak = calls = 0
        async def handler(request):
            nonlocal active, peak, calls
            calls += 1
            if request.path == '/redirect':
                raise web.HTTPFound('/unexpected')
            if request.path == '/denied':
                raise web.HTTPForbidden()
            active += 1
            peak = max(peak, active)
            try:
                await asyncio.sleep(0.05)
                return web.Response(text='<p>event</p>', content_type='text/html')
            finally:
                active -= 1
        app = web.Application()
        app.router.add_get('/{name}', handler)
        runner = web.AppRunner(app)
        await runner.setup()
        server = web.TCPSite(runner, '127.0.0.1', 0)
        await server.start()
        base = 'http://127.0.0.1:' + str(server._server.sockets[0].getsockname()[1])
        try:
            http = Http(Budget(details=2, concurrency=2))
            results = await asyncio.gather(*(http.get(base+p, 'detail') for p in ['/a', '/a', '/b', '/c']))
            self.assertEqual(calls, 2)
            self.assertEqual(peak, 2)
            self.assertEqual(results[-1], {'error': 'request_budget'})
            self.assertEqual(len(http.requests), 2)
            restricted = Http(Budget())
            self.assertEqual(await restricted.get(base+'/redirect', 'detail'), {'error': 'http_302'})
            self.assertEqual(await restricted.get(base+'/denied', 'detail'), {'error': 'http_403'})
            self.assertEqual(calls, 4)  # redirected target never fetched
            short = Http(Budget(seconds=0.01))
            result = await short.get(base+'/slow', 'detail')
            self.assertIn('error', result)
            self.assertLess(time.monotonic()-short.started, 0.5)
        finally:
            await runner.cleanup()

    async def test_bridge_forwards_scoped_body_to_existing_harvest(self):
        import crawler
        import discovery_precise
        from unittest.mock import Mock
        backend = discovery_precise.ExistingBackend.__new__(discovery_precise.ExistingBackend)
        backend.c = crawler
        backend.db = Mock()
        backend.config = crawler.load_config(Path(__file__).parent / 'config.json')
        backend.entities = []
        backend.ingestion_id = 'mock-ingestion'
        report = await discover(state(), Budget(), TODAY, FakeHttp())
        card = next(c for c in report['items'] if c['status'] == 'precision_pending')
        harvest = AsyncMock()
        with tempfile.TemporaryDirectory() as tmp, patch.object(discovery_precise, 'ROOT', Path(tmp)), patch.dict('os.environ', {'OLLAMA_CRAWLER_MODEL': 'mock-only'}), patch.object(crawler, 'OllamaClient') as model, patch.object(crawler.CorrespondentCrawler, 'harvest_page', harvest):
            model.return_value.harvest.return_value = [{}]
            await backend.harvest(card, write=True)
        harvest.assert_awaited_once()
        beat, page, _ = harvest.await_args.args
        self.assertEqual(beat.url, card['url'])
        self.assertIn('춘디', page.markdown)
        self.assertNotIn('준디', page.markdown)  # alt is not silently merged
        self.assertNotIn('추천', page.markdown)
        model.return_value.harvest.assert_called_once()
        backend.db.insert_raw_article.assert_not_called()

    async def test_default_has_no_model_database_browser_access(self):
        # Fail if discovery imports either production bridge dependency.
        with patch.dict(sys.modules, {"crawler": None, "dotenv": None}):
            http = FakeHttp()
            report = await discover(state(), Budget(), TODAY, http)
        self.assertFalse(report["database_checked"])
        urls = [r["url"] for r in http.requests]
        self.assertEqual(len(urls), len(set(urls)))
        self.assertLessEqual(sum(r["kind"] == "detail" for r in http.requests), 10)
        self.assertTrue(all(c["date"]["class"] == "upcoming_or_ongoing" for c in report["items"] if c["status"] == "precision_pending"))
        self.assertNotIn("accepted", [c["status"] for c in report["items"]])

    async def test_failed_request_can_retry(self):
        st = state()
        failed = await discover(st, Budget(), TODAY, FakeHttp(fail=True))
        card = next(c for c in failed["items"] if "537" in c["url"])
        self.assertEqual(card["status"], "failed")
        self.assertNotIn("checked_at", st["items"][card["url"]])
        st['items'][card['url']]['http_failure']['after'] = '2000-01-01T00:00:00+09:00'
        success = await discover(st, Budget(), TODAY, FakeHttp())
        self.assertEqual(next(c for c in success["items"] if "537" in c["url"])["status"], "precision_pending")

    async def test_processed_body_skips_precision_and_changed_requeues(self):
        st = state()
        report = await discover(st, Budget(), TODAY, FakeHttp())
        card = next(c for c in report["items"] if "537" in c["url"])
        st["items"][card["url"]]["processed_hash"] = card["detail"]["hash"]
        report = await discover(st, Budget(), TODAY, FakeHttp())
        self.assertEqual(next(c for c in report["items"] if "537" in c["url"])["status"], "duplicate")
        st["items"][card["url"]]["checked_at"] = "2026-09-01T00:00:00+09:00"
        with patch.dict(FIX, {"seoul_detail": FIX["seoul_detail"].replace("19:30~20:00", "19:40~20:10")}):
            report = await discover(st, Budget(), TODAY, FakeHttp())
        self.assertEqual(next(c for c in report["items"] if "537" in c["url"])["status"], "precision_pending")

    async def test_time_budget_no_request(self):
        http = Http(Budget(seconds=0.001))
        http.deadline = time.monotonic()-1
        self.assertEqual(await http.get(SOURCES["seoul"], "list"), {"error": "time_budget"})
        self.assertEqual(http.requests, [])

    async def test_http_dedup_and_request_sample_limits(self):
        http = Http(Budget(details=0))
        result = await asyncio.gather(http.get("https://example.test/a", "detail"), http.get("https://example.test/a", "detail"))
        self.assertEqual(result[0], {"error": "request_budget"})
        self.assertEqual(len(http.cache), 1)
        self.assertFalse(http.requests)
        http = Http(Budget(details=2, samples=0))
        self.assertEqual(await http.get("https://example.test/a", "detail", True), {"error": "request_budget"})

    async def test_battle_remains_candidate_not_approval(self):
        with patch.dict(FIX, {"seoul_detail": FIX["battle_detail"]}):
            report = await discover(state(), Budget(), TODAY, FakeHttp())
        card = next(c for c in report["items"] if "537" in c["url"])
        self.assertIn("battle_dj_not_participation_evidence", card["detail"]["review_flags"])
        self.assertEqual(card["status"], "needs_verification")  # date conflict, no inference

    async def test_alt_only_stays_verification(self):
        with patch.dict(FIX, {"seoul_detail": FIX["seoul_clean_detail"]}):
            report = await discover(state(), Budget(), TODAY, FakeHttp())
        card = next(c for c in report["items"] if "537" in c["url"])
        self.assertEqual(card["status"], "needs_verification")
        self.assertIn("alt_or_listing_only", card["reasons"])

    async def test_precision_db_failure_is_closed(self):
        report = await discover(state(), Budget(), TODAY, FakeHttp())
        backend = type("Backend", (), {"exists": AsyncMock(side_effect=RuntimeError()), "harvest": AsyncMock()})()
        with tempfile.TemporaryDirectory() as tmp:
            await process_pending(report, state(), 3, backend, Path(tmp)/"ledger.json")
        backend.harvest.assert_not_called()

    async def test_precision_reserves_daily_limit_across_state_files(self):
        report = await discover(state(), Budget(), TODAY, FakeHttp())
        template = next(c for c in report["items"] if c["status"] == "precision_pending")
        backend = type("Backend", (), {"exists": AsyncMock(return_value=False), "harvest": AsyncMock(return_value={"status": "needs_verification"})})()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/"ledger.json"
            for _ in range(3):
                run = {"items": [deepcopy(template)]}
                await process_pending(run, state(), 2, backend, path)
            self.assertEqual(backend.harvest.await_count, 2)
            self.assertEqual(len(json.loads(path.read_text())["days"].popitem()[1]["calls"]), 2)

    async def test_precision_duplicate_before_llm_changed_source_no_overwrite(self):
        st = state()
        report = await discover(st, Budget(), TODAY, FakeHttp())
        template = deepcopy(next(c for c in report["items"] if c["status"] == "precision_pending"))
        backend = type("Backend", (), {"exists": AsyncMock(return_value=True), "harvest": AsyncMock(return_value={"status": "needs_verification"})})()
        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp)/"ledger.json"
            await process_pending(report, st, 3, backend, ledger)
            backend.harvest.assert_not_called()
            template["detail"]["hash"] = "changed-schedule"
            await process_pending({"items": [template]}, st, 3, backend, ledger)
        backend.harvest.assert_awaited_once_with(template, write=False)


if __name__ == "__main__":
    unittest.main()
