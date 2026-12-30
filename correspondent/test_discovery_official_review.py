import unittest
from copy import deepcopy
from datetime import date
from discovery_review import apply_review, restore_review, verify_reviews, html_hash
from unittest.mock import AsyncMock

class OfficialReviewTests(unittest.IsolatedAsyncioTestCase):
    def card(self):
        return {"date":{"class":"unknown","start":None,"end":None},"status":"needs_verification",
                "reasons":["event_date_unknown"],"detail":{"hash":"body-a","body":"original","body_alt":"original alt"}}
    def review(self):
        return {"url":"https://example.org/event","candidate_hash":"body-a","decision":"ended",
                "event_period":"2026.8.7 ~ 8.13","checked_at":"2026-09-16T12:00:00+09:00",
                "match_criteria":"same event, dates, venue","sources":[{"url":"https://example.org/proof","sha256":html_hash("proof")}]}
    def test_matching_review_only_excludes_ended_event(self):
        c=self.card(); raw=deepcopy(c["detail"])
        apply_review(c,(self.review(),True),date(2026,9,16))
        self.assertEqual(c["status"],"ended")
        self.assertEqual(c["detail"],raw)
        restore_review(c)
        self.assertEqual(c,self.card())
    def test_body_change_invalidates_old_ended_decision(self):
        c=self.card(); c["detail"]["hash"]="changed"
        apply_review(c,(self.review(),True),date(2026,9,16))
        self.assertEqual(c["status"],"needs_verification")
        self.assertEqual(c["date"]["class"],"unknown")
        self.assertEqual(c["official_review"]["validation"],"requires_recheck")
    async def test_source_change_or_http_failure_requires_recheck(self):
        for response in ({"html":"changed"},{"error":"http_503"},{"error":"request_budget"}):
            http=type("Http",(),{"get":AsyncMock(return_value=response)})()
            checked=await verify_reviews([self.review()],http)
            c=self.card();apply_review(c,checked[self.review()["url"]],date(2026,9,16))
            self.assertEqual(c["status"],"needs_verification")
    def test_note_preserves_gate_and_original_alt(self):
        c=self.card(); before=deepcopy(c)
        review=self.review();review["decision"]="note_only"
        apply_review(c,(review,True),date(2026,9,16))
        for key in before: self.assertEqual(c[key],before[key])
    def test_review_cannot_approve_upcoming_event(self):
        c=self.card();r=self.review();r["event_period"]="2026.9.26"
        apply_review(c,(r,True),date(2026,9,16))
        self.assertEqual(c["status"],"needs_verification")



class DiscoveryReviewIntegration(unittest.IsolatedAsyncioTestCase):
    async def test_review_rechecks_after_ended_and_keeps_null_detail_safe(self):
        from discovery import Budget, discover
        from test_discovery import TODAY, FakeHttp, state
        st=state()
        first=await discover(st,Budget(),TODAY,FakeHttp())
        candidate=next(c for c in first["items"] if c["status"]=="precision_pending")
        review={"url":candidate["url"],"candidate_hash":candidate["detail"]["hash"],"checked_at":"2026-09-16T12:00:00+09:00",
                "match_criteria":"fixture reviewed", "decision":"ended","event_period":"2026.8.7 ~ 8.13",
                "sources":[{"url":"https://example.org/proof","sha256":html_hash("proof")}]}
        class ReviewedHttp(FakeHttp):
            async def get(self,url,kind,sample=False):
                if url=="https://example.org/proof": return {"html":self.proof}
                return await super().get(url,kind,sample)
        http=ReviewedHttp();http.proof="proof"
        second=await discover(st,Budget(),TODAY,http,reviews=[review])
        self.assertEqual(next(c for c in second["items"] if c["url"]==candidate["url"])["status"],"ended")
        http=ReviewedHttp();http.proof="changed"
        third=await discover(st,Budget(),TODAY,http,reviews=[review])
        changed=next(c for c in third["items"] if c["url"]==candidate["url"])
        self.assertEqual(changed["status"],"needs_verification")
        self.assertNotEqual(changed["date"]["class"],"ended")
        st["items"][candidate["url"]]["candidate"]["detail"]=None
        await discover(st,Budget(),TODAY,FakeHttp())

    def test_content_hash_ignores_outer_chrome_but_tracks_text_and_alt(self):
        from discovery_review import evidence_hash
        a='<nav>1</nav><main>event<img alt="one" src="poster.png"></main>'
        b=a.replace("<nav>1","<nav>2")
        self.assertEqual(evidence_hash(a,"main"),evidence_hash(b,"main"))
        self.assertNotEqual(evidence_hash(a,"main"),evidence_hash(a.replace("event","new event"),"main"))
        self.assertNotEqual(evidence_hash(a,"main"),evidence_hash(a.replace('alt="one"','alt="two"'),"main"))

class NullDetailReviewTests(unittest.IsolatedAsyncioTestCase):
    async def test_null_detail_and_budget_failure_are_review_only(self):
        c=OfficialReviewTests().card();c["detail"]=None
        r=OfficialReviewTests().review()
        http=type("Http",(),{"get":AsyncMock(return_value={"error":"request_budget"})})()
        checked=await verify_reviews([r],http)
        apply_review(c,checked[r["url"]],date(2026,9,16))
        self.assertEqual(c["status"],"needs_verification")
        self.assertEqual(c["official_review"]["failures"][0]["reason"],"request_budget")

if __name__=="__main__": unittest.main()
