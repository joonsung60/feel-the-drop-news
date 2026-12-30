import sys
import unittest
from unittest.mock import AsyncMock, Mock, patch

from crawler import SupabaseRest, parse_args, CorrespondentCrawler, CollectionStop, BeatSummary


class DailyRunnerContractTest(unittest.TestCase):
    def test_explicit_ingestion_id_and_result_path(self):
        with patch.object(sys, "argv", ["crawler", "--execute", "--ingestion-run-id",
                                       "10000000-0000-4000-8000-000000000001",
                                       "--result-file", "/tmp/result.json"]):
            args = parse_args()
        self.assertEqual(str(args.ingestion_run_id), "10000000-0000-4000-8000-000000000001")
        self.assertEqual(str(args.result_file), "/tmp/result.json")

    def test_storage_error_preserves_database_code_and_message(self):
        database = SupabaseRest("https://example.invalid", "test")
        response = Mock(ok=False, status_code=400)
        response.json.return_value = {"code": "PGRST204", "message": "Column unavailable"}
        database.session.post = Mock(return_value=response)
        with self.assertRaisesRegex(RuntimeError, "PGRST204 Column unavailable"):
            database.insert_raw_article({"url": "https://example.invalid/story"})

    def test_duplicate_insert_is_not_a_new_candidate(self):
        database = SupabaseRest("https://example.invalid", "test")
        response = Mock(ok=True)
        response.json.return_value = []
        database.session.post = Mock(return_value=response)
        self.assertFalse(database.insert_raw_article({"url": "https://example.invalid/story"}))
        self.assertEqual(database.session.post.call_args.kwargs["headers"]["Prefer"],
                         "resolution=ignore-duplicates,return=representation")

    def test_successful_insert_is_counted(self):
        database = SupabaseRest("https://example.invalid", "test")
        response = Mock(ok=True)
        response.json.return_value = [{"id": "new"}]
        database.session.post = Mock(return_value=response)
        self.assertTrue(database.insert_raw_article({"url": "https://example.invalid/story"}))


if __name__ == "__main__":
    unittest.main()

class GracefulCollectionTest(unittest.IsolatedAsyncioTestCase):
    async def test_stopped_collection_never_fetches_or_marks_beat_complete(self):
        stop = CollectionStop()
        stop.request(15, None)
        crawler = CorrespondentCrawler.__new__(CorrespondentCrawler)
        crawler.should_stop = stop
        crawler.fetcher = Mock(fetch=AsyncMock())
        crawler.database = Mock(mark_beat_crawled=Mock())
        crawler.dry_run = False
        summary = await crawler.run_beat(Mock())
        self.assertEqual(summary.inserted, 0)
        crawler.fetcher.fetch.assert_not_called()
        await crawler.mark_beat_finished(Mock(), BeatSummary(inserted=2))
        crawler.database.mark_beat_crawled.assert_not_called()

    async def test_current_page_inserts_survive_stop_without_marking_beat_complete(self):
        stop = CollectionStop()
        crawler = CorrespondentCrawler.__new__(CorrespondentCrawler)
        crawler.should_stop = stop
        crawler.fetcher = Mock(fetch=AsyncMock(return_value=Mock(fetch_mode="plain", final_url="https://example.invalid")))
        crawler.database = Mock(mark_beat_crawled=Mock())
        crawler.observer = Mock()
        crawler.dry_run = False
        async def harvest(beat, page, summary):
            summary.inserted = 2
            stop.request(15, None)
        crawler.harvest_page = harvest
        summary = await crawler.run_beat(Mock(crawl_mode="page", url="https://example.invalid"))
        self.assertEqual(summary.inserted, 2)
        self.assertEqual(crawler.fetcher.fetch.await_count, 1)
        crawler.database.mark_beat_crawled.assert_not_called()
