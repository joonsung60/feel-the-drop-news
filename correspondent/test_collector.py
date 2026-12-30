import asyncio
import importlib
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from collector import collect, connect, render, pagination, safe_link, flags
from discovery import Budget, SOURCES

class HTTP:
    def __init__(self, failure=False, changed=False):
        self.started=time.monotonic();self.requests=[];self.failure=failure;self.changed=changed
    async def get(self,url,kind,sample=False):
        self.requests.append({"url":url,"kind":kind,"status":200})
        if kind=="list":
            if "seoul.go.kr" in url:
                return {"html":'<a class="card-inner" href="festivalView.do?festacode=1"><span class="title">DJ 파티</span><span class="date">2024-01-01 ~ 2024-01-02</span></a><a class="card-inner" href="festivalView.do?festacode=2"><span class="title">일반 축제</span></a>'}
            return {"html":'<div class="empty_table">게시물이 없습니다</div>'}
        if self.failure: return {"error":"http_403"}
        change=" 변경" if self.changed else ""
        if "festacode=2" in url: return {"html":'<section class="detail-section-1">전자음악 프로그램 날짜 추후 안내</section>'}
        return {"html":'<section class="detail-section-1"><p>DJ 파티 성인만 입장'+change+'</p><img alt="포스터 원문"></section>'}

class CollectorTests(unittest.IsolatedAsyncioTestCase):
    async def test_ended_and_unknown_preserved_without_model_or_gate(self):
        with tempfile.TemporaryDirectory() as tmp:
            db=connect(Path(tmp))
            r=await collect(db,http=HTTP())
            rows=list(db.execute("SELECT * FROM candidates"))
            self.assertEqual(len(rows),2)
            self.assertEqual(sum(s["new"] for s in r["sources"].values()),2)
            self.assertTrue(all(r[k]==0 for k in ("model_calls","gate_calls","suggest_calls","article_calls")))
            page=db.execute("SELECT * FROM pages WHERE url LIKE '%=1'").fetchone()
            candidate=db.execute("SELECT * FROM candidates WHERE url LIKE '%=1'").fetchone()
            markers=flags(json.loads(candidate["payload"]),page,"2026-09-25")
            self.assertIn("종료 일정",markers)
            self.assertIn("연령 제한 관련 문구",markers)
            db.close()

    async def test_listing_committed_before_failed_detail_and_no_duplicate_revisions(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory=Path(tmp);db=connect(directory)
            class InspectHTTP(HTTP):
                async def get(self,url,kind,sample=False):
                    if kind=="detail" and "festacode=1" in url:
                        other=connect(directory)
                        assert other.execute("SELECT COUNT(*) FROM candidates").fetchone()[0]==1
                        other.close()
                    return await super().get(url,kind,sample)
            first=await collect(db,http=InspectHTTP(failure=True))
            self.assertEqual(db.execute("SELECT COUNT(*) FROM candidates").fetchone()[0],1)
            before=db.execute("SELECT COUNT(*) FROM revisions").fetchone()[0]
            second=await collect(db,http=HTTP(failure=True))
            self.assertEqual(db.execute("SELECT COUNT(*) FROM revisions").fetchone()[0],before)
            self.assertEqual(second["sources"]["seoul"]["reused"],1)
            self.assertEqual(second["sources"]["seoul"]["failed"],2)
            db.close()

    async def test_body_change_keeps_previous_version_and_reuse_does_not_duplicate(self):
        with tempfile.TemporaryDirectory() as tmp:
            db=connect(Path(tmp))
            await collect(db,http=HTTP())
            before=db.execute("SELECT COUNT(*) FROM revisions").fetchone()[0]
            result=await collect(db,http=HTTP())
            self.assertEqual(db.execute("SELECT COUNT(*) FROM revisions").fetchone()[0],before)
            self.assertEqual(result["sources"]["seoul"]["reused"],2)
            result=await collect(db,http=HTTP(changed=True))
            self.assertEqual(result["sources"]["seoul"]["changed"],1)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM revisions").fetchone()[0],before+1)
            db.close()

    async def test_zero_detail_budget_keeps_listing_signal(self):
        with tempfile.TemporaryDirectory() as tmp:
            db=connect(Path(tmp))
            r=await collect(db,budget=Budget(details=0),http=HTTP())
            self.assertEqual(db.execute("SELECT COUNT(*) FROM candidates").fetchone()[0],1)
            self.assertEqual(r["sources"]["seoul"]["pending_detail"],2)
            self.assertEqual(r["sources"]["seoul"]["policy_filtered_before_save"],0)
            db.close()

    async def test_failed_listing_continues_other_sources(self):
        with tempfile.TemporaryDirectory() as tmp:
            db=connect(Path(tmp))
            class FailedList(HTTP):
                async def get(self,url,kind,sample=False):
                    if url==SOURCES["busan"]: return {"error":"http_503"}
                    return await super().get(url,kind,sample)
            r=await collect(db,http=FailedList())
            self.assertEqual(r["sources"]["busan"]["failed"],1)
            self.assertEqual(r["candidate_total"],2)
            db.close()

    async def test_view_escapes_source_text(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory=Path(tmp);db=connect(directory)
            await collect(db,http=HTTP())
            row=db.execute("SELECT * FROM candidates LIMIT 1").fetchone()
            p=json.loads(row["payload"]);p["title"]='<script>alert("x")</script>';p["url"]="javascript:alert(1)"
            db.execute("UPDATE candidates SET payload=? WHERE url=?",(json.dumps(p),row["url"]));db.commit()
            render(db,directory)
            html=(directory/"public/index.html").read_text()
            self.assertNotIn("<script>",html)
            self.assertIn("&lt;script&gt;",html)
            self.assertIn('href="#"',html)
            db.close()

    def test_pagination_uses_observed_same_origin_list_only(self):
        html='<a href="/press?page=2">2</a><a href="https://evil.test/press?page=3">3</a><a href="/press/74?page=4">bad</a><a href="/press?page=101">limit</a>'
        self.assertEqual(pagination("busan",html),["https://festivalbusan.com/press?page=2"])
        self.assertEqual(safe_link("javascript:alert(1)"),"#")



class FailureIsolationTests(unittest.IsolatedAsyncioTestCase):
    async def test_unexpected_list_parser_exception_is_isolated(self):
        from collector import parse_listing as original
        def parse(source,html,today):
            if source=="busan": raise RuntimeError("fixture parser error")
            return original(source,html,today)
        with tempfile.TemporaryDirectory() as tmp, patch("collector.parse_listing",side_effect=parse):
            db=connect(Path(tmp));r=await collect(db,http=HTTP())
            self.assertEqual(r["candidate_total"],2)
            self.assertEqual(r["sources"]["busan"]["failed"],1)
            db.close()

    async def test_unexpected_detail_parser_exception_keeps_listing(self):
        with tempfile.TemporaryDirectory() as tmp, patch("collector.parse_detail",side_effect=RuntimeError("fixture parser error")):
            db=connect(Path(tmp));r=await collect(db,http=HTTP())
            self.assertEqual(r["candidate_total"],1)
            self.assertEqual(r["sources"]["seoul"]["failed"],2)
            db.close()

    async def test_changed_listing_gets_detail_priority(self):
        with tempfile.TemporaryDirectory() as tmp:
            db=connect(Path(tmp))
            await collect(db,http=HTTP())
            row=db.execute("SELECT * FROM pages WHERE url LIKE '%=2'").fetchone()
            card=json.loads(row["card"]);card["listing_hash"]="changed-fixture";card["title"]="일반 축제 변경"
            # Fail list refresh to keep changed cached listing; only one detail allowed.
            db.execute("UPDATE pages SET card=?,last_attempt='9999' WHERE url=?",(json.dumps(card),row["url"]));db.commit()
            other=json.loads(row["card"]);other["url"]=other["url"].replace("=2","=3");other["listing_hash"]="stable-other"
            previous=json.loads(row["detail"]);previous["_listing_hash"]="stable-other"
            db.execute("INSERT INTO pages(url,source,card,detail,first_seen,last_seen,last_attempt) VALUES(?,?,?,?,?,?,?)",
                       (other["url"],row["source"],json.dumps(other),json.dumps(previous),"2000","2000","2000"))
            db.commit()
            class NoList(HTTP):
                async def get(self,url,kind,sample=False):
                    if kind=="list": return {"error":"http_503"}
                    return await super().get(url,kind,sample)
            http=NoList()
            await collect(db,budget=Budget(details=2),http=http)
            self.assertTrue(any(q["url"]==row["url"] for q in http.requests))
            db.close()

class YearOnlyTests(unittest.TestCase):
    def test_past_year_is_marked_ended_without_inventing_day(self):
        p={"fields":{},"signals":[],"listing_date":{"class":"ended","year":2018,"end":None}}
        row={"detail":None,"last_error":None}
        markers=flags(p,row,"2026-09-25")
        self.assertIn("날짜 불명",markers)
        self.assertIn("종료 일정(연도 근거)",markers)

if __name__=="__main__": unittest.main()
