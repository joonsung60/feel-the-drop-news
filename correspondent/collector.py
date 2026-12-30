#!/usr/bin/env python3
"""HTTP-only candidate collector. No model, gate, application DB or article calls."""
from __future__ import annotations
import argparse
import asyncio
from collections import Counter
from contextlib import contextmanager
from datetime import datetime
import fcntl
import hashlib
from html import escape
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import re
import sqlite3
import time
from urllib.parse import parse_qs, urljoin, urlsplit
from zoneinfo import ZoneInfo

from bs4 import BeautifulSoup
from discovery import Budget, Http, ROOT, SOURCES, parse_listing, parse_detail, signals, STRONG, WEAK

DEFAULT_DIR = ROOT / "correspondent/logs/collector"
SIGNAL = re.compile(STRONG.pattern + "|" + WEAK.pattern + r"|(?<![A-Za-z])(?:party|dance|rave|electronic)(?![A-Za-z])", re.I)

def now():
    return datetime.now(ZoneInfo("Asia/Seoul")).isoformat()

def encode(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True)

def fingerprint(value):
    return hashlib.sha256(encode(value).encode()).hexdigest()

def connect(directory):
    directory.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(directory / "candidates.sqlite3", timeout=5)
    db.row_factory = sqlite3.Row
    db.executescript("""
    CREATE TABLE IF NOT EXISTS pages (
        url TEXT PRIMARY KEY, source TEXT NOT NULL, card TEXT NOT NULL,
        detail TEXT, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
        last_attempt TEXT, last_success TEXT, last_error TEXT);
    CREATE TABLE IF NOT EXISTS candidates (
        url TEXT PRIMARY KEY, source TEXT NOT NULL, content_hash TEXT NOT NULL,
        payload TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS revisions (
        id INTEGER PRIMARY KEY, url TEXT NOT NULL, content_hash TEXT NOT NULL,
        payload TEXT NOT NULL, captured_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY, started_at TEXT NOT NULL, finished_at TEXT,
        trigger TEXT NOT NULL, status TEXT NOT NULL, report TEXT);
    CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    """)
    return db

@contextmanager
def exclusive(directory):
    directory.mkdir(parents=True, exist_ok=True)
    with (directory / "collector.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield

def pagination(source, html):
    """Use only observed same-origin listing links; never synthesize endpoints."""
    base = SOURCES[source]
    origin = urlsplit(base)
    found = set()
    for a in BeautifulSoup(html, "html.parser").select("a[href]"):
        url = urljoin(base, a["href"])
        p = urlsplit(url)
        q = parse_qs(p.query)
        page = q.get("page", [""])[0]
        if (p.scheme == "https" and p.netloc == origin.netloc and p.path == origin.path
                and page.isdigit() and 1 < int(page) <= 100 and "mode" not in q
                and "idx" not in q and "bo_table" not in q):
            found.add(url)
    return sorted(found, key=lambda u: (int(parse_qs(urlsplit(u).query)["page"][0]), u))

def card_signals(card):
    return signals({k: card.get(k) for k in ("title", "intro", "alt")}, SIGNAL)

def candidate_payload(row):
    card = json.loads(row["card"])
    detail = json.loads(row["detail"]) if row["detail"] else {}
    fields = {k: card.get(k) for k in ("title", "intro", "alt")}
    fields.update(body=detail.get("body"), body_alt=detail.get("body_alt"))
    hits = signals(fields, SIGNAL)
    payload = {"url": row["url"], "source": row["source"], "listing_url": SOURCES[row["source"]],
               "title": card["title"], "fields": fields, "signals": hits,
               "listing_date": card["date"], "detail_date": detail.get("date"),
               "venue": detail.get("venue") or card.get("venue"),
               "review_flags": detail.get("review_flags", [])}
    # Time-derived classifications and HTTP failures do not create content revisions.
    identity = {"fields": fields, "listing_date_evidence": card.get("listing_date_evidence"),
                "venue": payload["venue"], "detail_hash": detail.get("hash")}
    return payload, fingerprint(identity), hits

def preserve(db, url, observed):
    row = db.execute("SELECT * FROM pages WHERE url=?", (url,)).fetchone()
    payload, content_hash, hits = candidate_payload(row)
    old = db.execute("SELECT * FROM candidates WHERE url=?", (url,)).fetchone()
    if not hits and not old:
        return False
    stamp = now()
    if not old or old["content_hash"] != content_hash:
        db.execute("INSERT INTO revisions(url,content_hash,payload,captured_at) VALUES(?,?,?,?)",
                   (url, content_hash, encode(payload), stamp))
    db.execute("""INSERT INTO candidates VALUES(?,?,?,?,?,?)
        ON CONFLICT(url) DO UPDATE SET content_hash=excluded.content_hash,
        payload=excluded.payload,last_seen=excluded.last_seen""",
        (url, row["source"], content_hash, encode(payload), stamp, stamp))
    db.commit()  # A later HTTP failure/process interruption cannot discard a listing candidate.
    observed.add(url)
    return True

def flags(payload, row, today):
    result = ["관련성 미확정 · 사람 검토 전"]
    dates = payload.get("detail_date") or {}
    listing = payload.get("listing_date") or {}
    effective = dates if dates.get("start") else listing
    if not effective.get("end"):
        result.append("날짜 불명")
        if effective.get("class") == "ended":
            result.append("종료 일정(연도 근거)")
    elif effective["end"] < today:
        result.append("종료 일정")
    if listing.get("start") and dates.get("start") and (listing["start"],listing["end"]) != (dates["start"],dates["end"]):
        result.append("목록/본문 일정 충돌")
    body = " ".join(v for v in payload["fields"].values() if v)
    if not re.search(r"입장|예매|티켓|예약|현장접수|무료|admission|ticket", body, re.I):
        result.append("입장 조건 불명")
    else:
        result.append("입장 관련 문구 있음 · 미검증")
    if re.search(r"성인|미성년|만\s*(?:19|20)|(?:19|20)\s*세|19금|adult|over\s*20|20\+", body, re.I):
        result.append("연령 제한 관련 문구")
    if not row["detail"]:
        result.append("상세 미확보 · 목록 근거")
    if row["last_error"]:
        result.append("상세 접근 실패: " + row["last_error"])
    if not payload["signals"]:
        result.append("현재 신호 없음 · 이전 근거 보존")
    if row["detail"]:
        detail = json.loads(row["detail"])
        if detail.get("_listing_hash") != json.loads(row["card"])["listing_hash"]:
            result.append("목록 변경 · 상세 재확인 필요")
    result.extend(payload.get("review_flags", []))
    return result

async def collect(db, budget=None, http=None, trigger="manual"):
    budget = budget or Budget(details=12, samples=12, seconds=180)
    http = http or Http(budget)
    stamp = now()
    today = stamp[:10]
    run_id = db.execute("INSERT INTO runs(started_at,trigger,status) VALUES(?,?,'running')",
                        (stamp, trigger)).lastrowid
    db.commit()
    initial = {r["url"]:r["content_hash"] for r in db.execute("SELECT url,content_hash FROM candidates")}
    observed = set()
    stats = {s: Counter(list_requests=0, listing_cards=0, detail_requests=0, blind_details=0,
                        failed=0, parse_empty=0, no_signal_after_detail=0, pending_detail=0,
                        policy_filtered_before_save=0) for s in SOURCES}
    report = {"id":run_id, "trigger":trigger, "started_at":stamp, "sources":stats,
              "limits":{"list_pages_per_source":2,"details":budget.details,"seconds":budget.seconds,
                        "concurrency":budget.concurrency,"request_seconds":budget.request_seconds},
              "model_calls":0,"gate_calls":0,"suggest_calls":0,"article_calls":0,"errors":[]}
    try:
        async def listing(source, url):
            stats[source]["list_requests"] += 1
            response = await http.get(url, "list")
            if "html" not in response:
                stats[source]["failed"] += 1
                report["errors"].append({"source":source,"url":url,"stage":"list","reason":response["error"]})
                return None
            try:
                cards, status = parse_listing(source, response["html"], datetime.fromisoformat(stamp).date())
            except Exception as exc:
                stats[source]["failed"] += 1
                report["errors"].append({"source":source,"url":url,"stage":"parse_list",
                                         "reason":type(exc).__name__ + ": " + str(exc)})
                return None
            if status != "ok":
                stats[source]["parse_empty"] += 1
                report["errors"].append({"source":source,"url":url,"stage":"parse_list","reason":status})
            stats[source]["listing_cards"] += len(cards)
            for card in cards:
                # No ended/date/category/access/relevance gate here.
                db.execute("""INSERT INTO pages(url,source,card,first_seen,last_seen) VALUES(?,?,?,?,?)
                    ON CONFLICT(url) DO UPDATE SET card=excluded.card,last_seen=excluded.last_seen""",
                    (card["url"],source,encode(card),stamp,stamp))
                preserve(db,card["url"],observed)
            db.commit()
            return response["html"]
        first = await asyncio.gather(*(listing(s,u) for s,u in SOURCES.items()))
        # One additional observed page per source, round-robin across runs.
        extras = []
        for source, html in zip(SOURCES,first):
            links = pagination(source,html) if html else []
            if links:
                key = "pagination:"+source
                row = db.execute("SELECT value FROM metadata WHERE key=?",(key,)).fetchone()
                cursor = int(row[0]) if row else 0
                extras.append((source,links[cursor % len(links)]))
                db.execute("INSERT OR REPLACE INTO metadata VALUES(?,?)",(key,str(cursor+1)))
        db.commit()
        await asyncio.gather(*(listing(s,u) for s,u in extras))
        # All observed pages remain in the catalog. Oldest attempt first: failures
        # and ended events rotate like other pages; no three-event shortlist.
        pools = {}
        for source in SOURCES:
            rows = list(db.execute("SELECT * FROM pages WHERE source=? ORDER BY COALESCE(last_attempt,''),url",(source,)))
            def priority(row):
                old_detail = json.loads(row["detail"]) if row["detail"] else {}
                changed = bool(old_detail and old_detail.get("_listing_hash") != json.loads(row["card"])["listing_hash"])
                return (not changed, row["last_attempt"] or "", row["url"])
            rows.sort(key=priority)
            strong = [r for r in rows if card_signals(json.loads(r["card"]))]
            blind = [r for r in rows if not card_signals(json.loads(r["card"]))]
            pools[source] = []
            while strong or blind:
                for group in (strong,blind):
                    if group: pools[source].append(group.pop(0))
        order = list(SOURCES)
        offset = (run_id-1) % len(order)
        order = order[offset:]+order[:offset]
        chosen = []
        while len(chosen) < budget.details and any(pools.values()):
            for source in order:
                if pools[source] and len(chosen) < budget.details:
                    chosen.append(pools[source].pop(0))
        for source in SOURCES:
            stats[source]["pending_detail"] = len(pools[source])
        async def detail(row):
            source,url = row["source"],row["url"]
            stats[source]["detail_requests"] += 1
            stats[source]["blind_details"] += int(not card_signals(json.loads(row["card"])))
            response = await http.get(url,"detail")
            error = response.get("error")
            parsed = None
            if not error:
                try: parsed = parse_detail(source,response["html"],datetime.fromisoformat(stamp).date())
                except Exception as exc: error = type(exc).__name__ + ": " + str(exc)
            checked = now()
            if error:
                stats[source]["failed"] += 1
                report["errors"].append({"source":source,"url":url,"stage":"detail","reason":error})
                db.execute("UPDATE pages SET last_attempt=?,last_error=? WHERE url=?",(checked,error,url))
            else:
                parsed.pop("body_html",None)
                parsed["_listing_hash"] = json.loads(row["card"])["listing_hash"]
                db.execute("UPDATE pages SET detail=?,last_attempt=?,last_success=?,last_error=NULL WHERE url=?",
                           (encode(parsed),checked,checked,url))
            saved = preserve(db,url,observed)
            if not saved and not error:
                stats[source]["no_signal_after_detail"] += 1
            db.commit()
        await asyncio.gather(*(detail(row) for row in chosen))
        final = {r["url"]:r for r in db.execute("SELECT url,source,content_hash FROM candidates")}
        for source in SOURCES:
            urls = [u for u in observed if final[u]["source"]==source]
            stats[source].update(new=sum(u not in initial for u in urls),
                                 changed=sum(u in initial and initial[u]!=final[u]["content_hash"] for u in urls),
                                 reused=sum(u in initial and initial[u]==final[u]["content_hash"] for u in urls))
        report.update(candidate_total=len(final),observed_candidates=len(observed),
                      requests=http.requests,elapsed_seconds=round(time.monotonic()-http.started,3),
                      status="completed_with_errors" if report["errors"] else "completed")
    except Exception as exc:
        report.update(status="failed",fatal=type(exc).__name__ + ": " + str(exc))
        raise
    finally:
        report["finished_at"]=now()
        db.execute("UPDATE runs SET finished_at=?,status=?,report=? WHERE id=?",
                   (report["finished_at"],report.get("status","failed"),encode(report),run_id))
        db.commit()
    return report

def safe_link(url):
    return escape(url,quote=True) if urlsplit(url).scheme in {"http","https"} else "#"

def render(db, directory):
    rows=list(db.execute("""SELECT c.*,p.card,p.detail,p.last_attempt,p.last_success,p.last_error
        FROM candidates c JOIN pages p USING(url) ORDER BY c.first_seen DESC,c.url"""))
    run=db.execute("SELECT * FROM runs ORDER BY id DESC LIMIT 1").fetchone()
    report=json.loads(run["report"]) if run and run["report"] else {}
    parts=['<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>국내 행사 발견 후보</title><style>body{font:16px/1.6 system-ui,sans-serif;max-width:1200px;margin:32px auto;padding:0 24px;background:#f5f6fa;color:#182234}h1{margin-bottom:4px}article{background:white;border:1px solid #dce1eb;border-radius:12px;padding:22px;margin:16px 0}a{color:#2152b5;overflow-wrap:anywhere}.meta{color:#536078;font-size:14px}.flags{color:#7b4410}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:14px/1.7 system-ui}table{border-collapse:collapse;width:100%;font-size:13px}th,td{border:1px solid #dce1eb;padding:7px;text-align:left}summary{cursor:pointer}header{padding:12px 0}details{margin-top:14px}</style>',
    f'<header><h1>국내 행사 발견 후보 <small>{len(rows)}건</small></h1><p>수집된 근거를 검토하는 목록입니다. 기사 승인·생성·공개와 연결되지 않습니다.</p><p class="meta">갱신 {escape(now())} · 마지막 실행 {escape(str(report.get("id","")))} / {escape(report.get("trigger",""))} · {escape(report.get("status",""))}</p></header>',
    '<h2>마지막 탐색</h2><div style="overflow:auto"><table><tr><th>출처</th><th>목록 요청/카드</th><th>상세/무신호 표본</th><th>신규/변경/재사용</th><th>실패/추출없음</th><th>무신호 상세</th><th>상세 대기</th><th>저장 전 정책 탈락</th></tr>']
    for source,counts in report.get("sources",{}).items():
        vals=[source,f'{counts["list_requests"]}/{counts["listing_cards"]}',f'{counts["detail_requests"]}/{counts["blind_details"]}',
              f'{counts.get("new",0)}/{counts.get("changed",0)}/{counts.get("reused",0)}',
              f'{counts["failed"]}/{counts["parse_empty"]}',str(counts["no_signal_after_detail"]),str(counts["pending_detail"]),str(counts["policy_filtered_before_save"])]
        parts.append("<tr>"+"".join("<td>"+escape(v)+"</td>" for v in vals)+"</tr>")
    parts.append('</table></div><p class="meta">모델 0 · gate 0 · Suggest 0 · 기사 호출 0. 무신호 상세는 후보 미등록 수이며, 날짜·종료·입장 조건에 따른 탈락은 없습니다. 상세 대기는 누적 목록의 이번 미조회 URL 수입니다.</p>')
    if report.get("errors"):
        parts.append("<details><summary>접근·추출 실패 기록</summary><pre>"+escape(encode(report["errors"]))+"</pre></details>")
    for row in rows:
        p=json.loads(row["payload"])
        markers=flags(p,row,now()[:10])
        signal_text=", ".join(dict.fromkeys(h["word"]+" ("+h["field"]+")" for h in p["signals"]))
        parts.append(f'<article><h2><a href="{safe_link(p["url"])}" target="_blank" rel="noopener noreferrer">{escape(p["title"])}</a></h2><div class="meta">출처 {escape(p["source"])} · <a href="{safe_link(p["listing_url"])}">공식 목록</a><br>URL {escape(p["url"])}<br>최초 발견 {escape(row["first_seen"])} · 최근 발견 {escape(row["last_seen"])}<br>상세 확인 {escape(row["last_success"] or "미확보")} · 최근 시도 {escape(row["last_attempt"] or "미시도")}</div>')
        parts.append('<p><b>신호</b> '+escape(signal_text or "과거 신호 보존")+'</p><p class="flags">'+escape(" · ".join(markers))+'</p>')
        period=p.get("detail_date") if (p.get("detail_date") or {}).get("start") else p["listing_date"]
        parts.append('<p class="meta">확보 일정: '+escape(period.get("evidence") or p["listing_date"].get("evidence") or "불명")+' · 장소: '+escape(p.get("venue") or "불명")+'</p>')
        parts.append("<details><summary>확보 텍스트와 이전 근거 보기</summary>")
        for field,value in p["fields"].items():
            if value: parts.append("<h3>"+escape(field)+"</h3><pre>"+escape(value)+"</pre>")
        revisions=list(db.execute("SELECT content_hash,captured_at,payload FROM revisions WHERE url=? ORDER BY id DESC",(row["url"],)))
        parts.append("<p class='meta'>근거 버전 "+str(len(revisions))+"개 · 같은 URL만 묶음, 다른 출처는 별도 보존</p>")
        for revision in revisions[1:]:
            old=json.loads(revision["payload"])
            parts.append("<details><summary>"+escape(revision["captured_at"])+" 이전 근거</summary><pre>"+escape(encode(old))+"</pre></details>")
        parts.append("</details></article>")
    parts.append("</html>")
    public=directory/"public"
    public.mkdir(exist_ok=True)
    tmp=public/"index.tmp"
    tmp.write_text("\n".join(parts),encoding="utf-8")
    tmp.replace(public/"index.html")

def serve(directory, port):
    class Viewer(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path not in ("/","/index.html"):
                self.send_error(404);return
            path=directory/"public/index.html"
            if not path.exists():
                self.send_error(503);return
            body=path.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type","text/html; charset=utf-8")
            self.send_header("Content-Length",str(len(body)))
            self.send_header("Cache-Control","no-store")
            self.send_header("X-Content-Type-Options","nosniff")
            self.send_header("Content-Security-Policy","default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'")
            self.end_headers();self.wfile.write(body)
    HTTPServer(("127.0.0.1",port),Viewer).serve_forever()

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory",type=Path,default=DEFAULT_DIR)
    parser.add_argument("--trigger",choices=("manual","timer"),default="manual")
    parser.add_argument("--serve",action="store_true")
    parser.add_argument("--port",type=int,default=3003)
    args=parser.parse_args()
    if args.serve:
        serve(args.directory,args.port);return
    with exclusive(args.directory):
        db=connect(args.directory)
        try:
            report=asyncio.run(collect(db,trigger=args.trigger))
            (args.directory/"runs").mkdir(exist_ok=True)
            (args.directory/"runs"/f'{report["id"]:06d}.json').write_text(encode(report)+"\n",encoding="utf-8")
            render(db,args.directory)
            print(encode(report),flush=True)
        finally:
            db.close()

if __name__=="__main__":
    main()
