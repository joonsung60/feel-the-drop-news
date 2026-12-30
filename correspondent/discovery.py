#!/usr/bin/env python3
"""Bounded, HTTP-only event discovery. No crawler/DB/model import in dry-run."""
from __future__ import annotations

import argparse
from copy import deepcopy
import asyncio
from collections import Counter
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import date, datetime, timedelta
import hashlib
import json
import math
from pathlib import Path
import re
import time
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit
from zoneinfo import ZoneInfo

import aiohttp
from bs4 import BeautifulSoup

ROOT = Path(__file__).resolve().parents[1]
SOURCES = {
    "seoul": "https://festival.seoul.go.kr/festival/main/festivalMain.do",
    "busan": "https://festivalbusan.com/press",
    "hyundai": "https://www.hyundaigroup.com/media/list.asp",
}
STRONG = re.compile(r"(?<![A-Za-z0-9_])(?:EDM|DJ)(?![A-Za-z0-9_])|디제잉|디제이|전자음악|레이브|풀\s*파티|디스코", re.I)
WEAK = re.compile(r"음악|뮤직|댄스|파티", re.I)
FULL_DATE = re.compile(r"(20\d{2})\s*[.년/-]\s*(\d{1,2})\s*[.월/-]\s*(\d{1,2})(?:\s*[.일])?")


def clean(value):
    return re.sub(r"\s+", " ", value or "").strip()


def text(node):
    return clean(node.get_text(" ", strip=True)) if node else ""


def canonical(url, source):
    """Only audited site return-navigation fields are removed; IDs survive."""
    parts = urlsplit(urljoin(SOURCES[source], url))
    if parts.scheme != "https" or parts.netloc.lower() != urlsplit(SOURCES[source]).netloc:
        return None
    pairs = parse_qsl(parts.query, keep_blank_values=True)
    query = dict(pairs)
    if source == "seoul":
        if parts.path != "/festival/main/festivalView.do" or not query.get("festacode", "").isdigit():
            return None
    elif source == "busan":
        if not re.fullmatch(r"/press/\d+/?", parts.path):
            return None
    else:
        if parts.path != "/media/list.asp" or not query.get("idx", "").isdigit() or query.get("mode") != "view":
            return None
        # Observed list anchors carry these solely to return to the list.
        pairs = [(k, v) for k, v in pairs if k not in {"page", "pageSize", "serboardsort", "searchStr"}]
    return urlunsplit(("https", parts.netloc.lower(), parts.path.rstrip("/"), urlencode(sorted(pairs)), ""))


def signals(fields, pattern=STRONG):
    hits = []
    for field, value in fields.items():
        for match in pattern.finditer(value or ""):
            hits.append({"field": field, "word": match.group(), "context": value[max(0, match.start()-45):match.end()+65]})
    return hits


def event_dates(value, today):
    """Parse explicit-year event ranges; inherit only components stated by a range."""
    raw = value or ""
    unknown = {"start": None, "end": None, "class": "unknown", "evidence": value or None}
    dates = []
    for match in FULL_DATE.finditer(raw):
        try:
            start = date(*map(int, match.groups()))
            end = start
            tail = raw[match.end():]
            separator = re.match(r"\s*(?:\([^)]*\))?\s*(?:~|～|–|—|부터|-)\s*", tail)
            if separator:
                rest = tail[separator.end():]
                full = FULL_DATE.match(rest)
                if full:
                    end = date(*map(int, full.groups()))
                else:
                    partial = re.match(r"(?:(\d{1,2})\s*[.월/-]\s*)?(\d{1,2})(?:\s*[.일])?(?!\d)", rest)
                    if not partial:
                        return unknown
                    month = int(partial[1]) if partial[1] else start.month
                    day = int(partial[2])
                    year = start.year + int(bool(partial[1]) and month < start.month)
                    end = date(year, month, day)
                if end < start:
                    return unknown
            dates.extend([start.isoformat(), end.isoformat()])
        except ValueError:
            return unknown
    if not dates:
        return unknown
    return {"start": min(dates), "end": max(dates),
            "class": "ended" if max(dates) < today.isoformat() else "upcoming_or_ongoing", "evidence": value}


def publication_date(node):
    match = FULL_DATE.search(text(node))
    if match:
        try:
            return date(*map(int, match.groups())).isoformat()
        except ValueError:
            pass
    return None


def parse_listing(source, html, today):
    soup = BeautifulSoup(html, "html.parser")
    selectors = {"seoul": "a.card-inner[href]", "busan": ".bo_tit a[href]", "hyundai": ".media li a[href]"}
    cards = {}
    for node in soup.select(selectors[source]):
        url = canonical(node["href"], source)
        if not url:
            continue
        title_node = node.select_one(".title")
        title = text(title_node) if title_node else text(node)
        if not title:
            continue
        fields = {"title": title, "intro": None, "alt": clean(" ".join(i.get("alt", "") for i in node.select("img"))) or None}
        date_text = text(node.select_one(".date")) if source == "seoul" else ""
        card = {"source": source, "url": url, **fields, "date": event_dates(date_text, today), "venue": text(node.select_one(".location")) or None, "listing_date_evidence": date_text}
        # An explicit past event year in a title is enough to exclude historical
        # material, but is not expanded into an invented month/day.
        year = re.match(r"^(20\d{2})\s+.*(?:축제|페스티벌|풀파티)", title)
        if card["date"]["class"] == "unknown" and year and int(year[1]) < today.year:
            card["date"].update({"class": "ended", "year": int(year[1]), "evidence": title})
        card["category"] = text(node.select_one("h4")) if source == "hyundai" else None
        container = node.find_parent("li") or node.find_parent("tr") or node.parent.parent
        card["published_at"] = publication_date(container.select_one(".td_datetime, .datetime, .date, time")) if source != "seoul" else None
        card["signals"] = signals(fields)
        card["weak_signals"] = signals(fields, WEAK)
        card["listing_hash"] = digest({"fields": fields, "date": date_text, "venue": card["venue"]})
        if url not in cards:
            cards[url] = card
        elif cards[url]["listing_hash"] != card["listing_hash"]:
            cards[url]["card_variants"] = True
            # Keep an entire coherent card, never concatenate neighboring cards.
            if len(card["signals"]) > len(cards[url]["signals"]):
                card["card_variants"] = True
                cards[url] = card
    if not cards:
        empty = soup.select_one(".empty_table, .no-data, .no_data")
        return [], "empty" if empty and re.search(r"없|no (?:data|results)", text(empty), re.I) else "parse_failure_or_js"
    return list(cards.values()), "ok"


# Explicit numbered source labels only: never split on an artist name or event ID.
PROGRAM_LABEL = re.compile(r"(?<![가-힣A-Za-z])(?:체험|프로그램|PROGRAM)\s*\d{1,2}\s*[.：:)]?\s+", re.I)
PROGRAM_ACCESS = re.compile(r"입장|예매|티켓|접수|참여|예약|admission|ticket|registration", re.I)
PROGRAM_VENUE = re.compile(r"장\s*소\s*[:：]?|venue\s*:", re.I)
PROGRAM_TIME = re.compile(r"\d{1,2}:\d{2}")


def program_evidence(node, today):
    """Keep each explicitly numbered program inside its own source field.

    Complete official alt text is attributed as alt, never merged into body.
    Missing fields cannot be supplied by the page header or a sibling program.
    Unnumbered alt remains review-only (no OCR and no speculative segmentation).
    """
    sections = []
    for field, value in [("body", text(node)), *[("body_alt", clean(i.get("alt", ""))) for i in node.select("img[alt]")]]:
        starts = list(PROGRAM_LABEL.finditer(value))
        for index, match in enumerate(starts):
            chunk = value[match.start():starts[index+1].start() if index+1 < len(starts) else len(value)].strip()
            if not STRONG.search(chunk):
                continue
            dates = event_dates(chunk, today)
            missing = []
            if not dates["start"]: missing.append("explicit_program_date")
            if not PROGRAM_TIME.search(chunk): missing.append("program_time")
            if not PROGRAM_VENUE.search(chunk): missing.append("program_venue")
            if not PROGRAM_ACCESS.search(chunk): missing.append("program_access")
            section = {"field": field, "text": chunk, "date": dates, "missing": missing,
                       "key": digest({"field": field, "label": clean(match.group())})[:24]}
            previous = next((x for x in sections if x["key"] == section["key"]), None)
            if previous and previous["text"] != section["text"]:
                previous["missing"].append("ambiguous_program_label")
            elif previous is None:
                sections.append(section)
    return sections


def retry_ready(old, content_hash=None):
    failure = old.get("precision_failure") or {}
    if not failure.get("retryable") or failure.get("attempts", 2) >= 2:
        return False
    if content_hash is not None and failure.get("hash") != content_hash:
        return False
    try:
        return datetime.now(ZoneInfo("Asia/Seoul")) >= datetime.fromisoformat(old["retry_after"])
    except (KeyError, ValueError, TypeError):
        return False


def parse_detail(source, html, today):
    soup = BeautifulSoup(html, "html.parser")
    selector = {"seoul": ".detail-section-1", "busan": "#bo_v_con", "hyundai": ".view-content"}[source]
    node = soup.select_one(selector)
    if not node:
        raise ValueError("missing_event_body_selector")
    for unwanted in node.select("script, style, nav, button, .related, .recommend, .view-count"):
        unwanted.decompose()
    body = text(node)
    if not body:
        raise ValueError("empty_event_body")
    alts = clean(" ".join(i.get("alt", "") for i in node.select("img")))
    date_text = ""
    venue = None
    if source == "seoul":
        for dt in node.select(".detail-info dt"):
            dd = dt.find_next_sibling("dd")
            if text(dt) == "기간":
                date_text = text(dd)
            if text(dt) == "장소":
                venue = text(dd)
    else:
        # Press publication timestamps are outside the content selector. Require
        # an explicit event-period label, not an arbitrary date in mixed prose.
        match = re.search(r"(?<![가-힣])(?:행\s*사\s*)?(?:기\s*간|일\s*시|일\s*자)\s*[:：]\s*(.{0,160})", body)
        if match:
            date_text = re.split(r"ㅇ|□|장\s*소|시\s*간|문\s*의", match.group(1))[0]
        match = re.search(r"장\s*소\s*[:：]\s*(.{1,70}?)(?:문의|예약|시간|$)", body)
        if match:
            venue = clean(match.group(1))
    flags = []
    if re.search(r"일정\s*\(안\)|예정|변경될 수", body):
        flags.append("provisional_program")
    if "배틀" in body:
        flags.append("battle_dj_not_participation_evidence")
    if "선셋클럽" in body and "선셋펍" in body:
        flags.append("separate_club_and_pub_programs")
    if "웰니스" in body:
        flags.append("mixed_wellness_program")
    if any(len(row.select('[colspan]')) > 1 for row in node.select('table tr')):
        flags.append("parallel_schedule_requires_scoping")
    programs = program_evidence(node, today)
    units = [p for p in programs if not p["missing"] and p["date"]["class"] != "ended"]
    if any(p["missing"] for p in programs):
        flags.append("program_evidence_incomplete")
    return {"programs": programs, "precision_units": units,
            "body": body, "body_alt": alts or None, "body_html": str(node), "review_flags": flags,
            "date": event_dates(date_text, today), "venue": venue,
            "published_at": publication_date(soup.select_one("#bo_v_info .if_date, .view-top .date, meta[property='article:published_time']")),
            "hash": digest({"body": body, "alt": alts, "date": date_text, "venue": venue}),
            "signals": signals({"body": body, "body_alt": alts}),
            "references": [urljoin(SOURCES[source], a["href"]) for a in node.select("a[href]") if a["href"].startswith(("http://", "https://"))]}


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


@dataclass
class Budget:
    details: int = 10
    samples: int = 5
    precise: int = 3
    concurrency: int = 2
    seconds: float = 300
    request_seconds: float = 30
    near_recheck_hours: float = 6
    recheck_hours: float = 24


class Http:
    def __init__(self, budget):
        self.budget = budget
        self.started = time.monotonic()
        self.deadline = self.started + budget.seconds
        self.requests = []
        self.detail_count = 0
        self.sample_count = 0
        self.sem = asyncio.Semaphore(budget.concurrency)
        self.cache = {}

    async def get(self, url, kind, sample=False):
        if url not in self.cache:
            self.cache[url] = asyncio.create_task(self._get(url, kind, sample))
        return await self.cache[url]

    async def _get(self, url, kind, sample):
        async with self.sem:
            remaining = self.deadline - time.monotonic()
            if remaining <= 0:
                return {"error": "time_budget"}
            if kind == "detail" and (self.detail_count >= self.budget.details or sample and self.sample_count >= self.budget.samples):
                return {"error": "request_budget"}
            if kind == "detail":
                self.detail_count += 1
                self.sample_count += int(sample)
            entry = {"url": url, "kind": kind, "sample": sample}
            self.requests.append(entry)
            started = time.monotonic()
            try:
                timeout = aiohttp.ClientTimeout(total=min(self.budget.request_seconds, remaining))
                async with aiohttp.ClientSession(timeout=timeout, trust_env=False) as session:
                    async with session.get(url, allow_redirects=False, headers={"User-Agent": "FEEL-THE-DROP-Discovery/1.0", "Accept": "text/html"}) as response:
                        entry["status"] = response.status
                        if response.status != 200:
                            # No automatic retry, redirect, browser escalation or bypass.
                            entry["error"] = f"http_{response.status}"
                            return {"error": entry["error"]}
                        if "html" not in response.headers.get("Content-Type", "").lower():
                            entry["error"] = "not_html"
                            return {"error": "not_html"}
                        chunks = bytearray()
                        async for chunk in response.content.iter_chunked(65536):
                            chunks.extend(chunk)
                            if len(chunks) > 4_000_000:
                                entry["error"] = "response_too_large"
                                return {"error": "response_too_large"}
                        charset = response.charset or "utf-8"
                        try:
                            html = chunks.decode(charset)
                        except (UnicodeError, LookupError):
                            html = chunks.decode("cp949", errors="replace")
                        return {"html": html}
            except (aiohttp.ClientError, asyncio.TimeoutError) as error:
                entry["error"] = type(error).__name__
                return {"error": type(error).__name__}
            finally:
                entry["seconds"] = round(time.monotonic()-started, 3)


@contextmanager
def locked_state(path):
    import fcntl
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        state = json.loads(path.read_text()) if path.exists() else {"version": 1, "items": {}, "rotation": {}}
        if state.get("version") != 1:
            raise ValueError("unsupported_discovery_state")
        try:
            yield state
        finally:
            save_state(path, state)


def save_state(path, state):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(state, ensure_ascii=False, indent=2)+"\n")
    temporary.replace(path)


def rotate(items, state, key):
    items = sorted(items, key=lambda c: c["url"])
    if not items:
        return []
    cursor = state.setdefault("rotation", {}).get(key, 0) % len(items)
    return items[cursor:] + items[:cursor]


def publication_rank(card):
    return -date.fromisoformat(card["published_at"]).toordinal() if card.get("published_at") else 0


def detail_due(card, old, budget, today):
    changed = old.get("fetched_listing_hash", old.get("listing_hash")) != card["listing_hash"]
    if not changed and (old.get("candidate") or {}).get("date", {}).get("class") == "ended":
        return False
    if old.get("http_failure", {}).get("listing_hash") == card["listing_hash"]:
        failure = old["http_failure"]
        if not failure.get("retryable") or failure.get("attempts", 2) >= 2:
            return False
        if datetime.now(ZoneInfo("Asia/Seoul")) < datetime.fromisoformat(failure["after"]):
            return False
    if changed or not old.get("checked_at") or old.get("last_error") or not old.get("candidate"):
        return True
    try:
        checked = datetime.fromisoformat(old["checked_at"])
        if checked.tzinfo is None:
            checked = checked.replace(tzinfo=ZoneInfo("Asia/Seoul"))
        event_end = card["date"].get("end")
        near = event_end and today.isoformat() <= event_end <= (today+timedelta(days=14)).isoformat()
        hours = budget.near_recheck_hours if near else budget.recheck_hours
        return (datetime.now(ZoneInfo("Asia/Seoul"))-checked).total_seconds() >= hours*3600
    except ValueError:
        return True


def select_details(cards, state, budget, today):
    def priority(card):
        old = state["items"].get(card["url"], {})
        fresh = old.get("fetched_listing_hash", old.get("listing_hash")) != card["listing_hash"] or not old.get("checked_at")
        return (not fresh, old.get("checked_at", ""), publication_rank(card), card["date"]["start"] or "9999")
    eligible = [c for c in cards if c["date"]["class"] != "ended" and (c["source"] != "hyundai" or re.search(r"호텔|리조트|hotel|resort", c.get("category") or "", re.I))
                and detail_due(c, state["items"].get(c["url"], {}), budget, today)]
    def known_strong(c):
        return bool(c["signals"] or ((state["items"].get(c["url"], {}).get("candidate") or {}).get("detail") or {}).get("signals"))
    strong = sorted([c for c in eligible if known_strong(c)], key=priority)
    weak = [c for c in eligible if not known_strong(c) and c["weak_signals"] and c["date"]["class"] != "ended"]
    blind = [c for c in eligible if not known_strong(c) and not c["weak_signals"] and c["date"]["class"] != "ended"]
    def sample_choices(pool, source, group):
        choices = rotate([c for c in pool if c["source"] == source], state, f"{group}:{source}")
        # Stable sort preserves rotation among equally fresh candidates. New or
        # changed cards first, then near events, then oldest successful check.
        def rank(c):
            old = state["items"].get(c["url"], {})
            fresh = old.get("fetched_listing_hash", old.get("listing_hash")) != c["listing_hash"] or not old.get("checked_at") or bool(old.get("last_error"))
            near = c["date"]["start"] and c["date"]["start"] <= (today+timedelta(days=14)).isoformat()
            return (not fresh, old.get("checked_at", ""), publication_rank(c), not near)
        return sorted(choices, key=rank)
    # Reserve blind slots; source round-robin avoids Seoul's much larger list
    # consuming every exploratory request. Rotation breaks ties deterministically.
    samples = []
    source_order = list(SOURCES)
    offset = state["rotation"].get("sources", 0) % len(source_order)
    source_order = source_order[offset:] + source_order[:offset]
    state["rotation"]["sources"] = offset + 1
    for source in source_order:
        choices = sample_choices(blind, source, "blind")
        if choices and len(samples) < min(budget.samples, budget.details):
            samples.append(choices[0])
            state["rotation"][f"blind:{source}"] = state["rotation"].get(f"blind:{source}", 0)+1
    # Fill remaining sample slots, preferring weak signals; rotate per source.
    for group, pool in (("weak", weak), ("blind", blind)):
        for source in source_order:
            choices = sample_choices(pool, source, group)
            for c in choices:
                if len(samples) >= min(budget.samples, budget.details):
                    break
                if c not in samples:
                    samples.append(c)
                    state["rotation"][f"{group}:{source}"] = state["rotation"].get(f"{group}:{source}", 0)+1
                    break
    selected = [(c, False) for c in strong[:max(0, budget.details-len(samples))]] + [(c, True) for c in samples]
    # Unused sample budget is available to strong candidates.
    seen = {c["url"] for c, _ in selected}
    for c in strong:
        if len(selected) < budget.details and c["url"] not in seen:
            selected.append((c, False)); seen.add(c["url"])
    return selected


async def discover(state, budget, today, http=None, reviews=None):
    http = http or Http(budget)
    from discovery_review import restore_review, verify_reviews, apply_review
    for entry in state["items"].values():
        if entry.get("candidate"):
            restore_review(entry["candidate"])
            if entry["candidate"].get("detail") is None:
                entry["candidate"].pop("detail", None)
    verified_reviews = await verify_reviews(reviews or [], http)
    report = {"mode": "dry-run", "date": today.isoformat(), "sources": [], "items": [], "limits": vars(budget), "database_checked": False}
    results = await asyncio.gather(*(http.get(url, "list") for url in SOURCES.values()))
    cards = []
    for source, result in zip(SOURCES, results):
        if "error" in result:
            report["sources"].append({"source": source, "status": result["error"], "count": 0})
            continue
        extracted, status = parse_listing(source, result["html"], today)
        report["sources"].append({"source": source, "status": status, "count": len(extracted)})
        cards.extend(extracted)
    cards_by_url = {c["url"]: c for c in cards}
    # Small local continuation set: detail discoveries survive listing rotation.
    for url, old in state["items"].items():
        cached = old.get("candidate")
        if url not in cards_by_url and cached and (old.get("result") in {"precision_pending", "needs_verification", "failed", "deferred"} or url in verified_reviews):
            cards_by_url[url] = deepcopy(cached)
            cards_by_url[url]["retained_from_state"] = True
    cards = list(cards_by_url.values())
    chosen = select_details(cards, state, budget, today)
    results = await asyncio.gather(*(http.get(c["url"], "detail", sample) for c, sample in chosen))
    by_url = {c["url"]: (r, sample) for (c, sample), r in zip(chosen, results)}
    for card in cards:
        old = state["items"].get(card["url"], {})
        card["status"] = "ended" if card["date"]["class"] == "ended" else "discovered"
        card["reasons"] = []
        cached = old.get("candidate")
        listing_changed = old.get("fetched_listing_hash", old.get("listing_hash")) != card["listing_hash"]
        if cached and not listing_changed:
            for key in ("detail", "date", "status", "reasons", "precision_result", "signals", "published_at"):
                if key in cached:
                    card[key] = deepcopy(cached[key])
            if (card.get("detail") or {}).get("body_html") and "programs" not in card["detail"]:
                fresh_detail = parse_detail(card["source"], card["detail"]["body_html"], today)
                for key in ("programs", "precision_units"):
                    card["detail"][key] = fresh_detail[key]
                if fresh_detail["precision_units"] and not old.get("attempted_hash") and card["reasons"] == ["alt_or_listing_only"]:
                    card["status"] = "precision_pending"
                    card["reasons"] = []
            card["cached_detail"] = True
        elif old.get("http_failure", {}).get("listing_hash") == card["listing_hash"] and old.get("last_error"):
            card["status"] = "failed"
            card["reasons"] = [old["last_error"]]
        elif cached:
            card["status"] = "deferred"
            card["reasons"].append("changed_listing_requires_http")
        if old.get("last_error"):
            card["status"] = "deferred" if old["last_error"].endswith("budget") else "failed"
            card["reasons"] = list(dict.fromkeys(card["reasons"] + [old["last_error"]]))
        if card["url"] in by_url:
            result, sample = by_url[card["url"]]
            card["sample"] = sample
            attempted = datetime.now(ZoneInfo("Asia/Seoul")).isoformat()
            error = result.get("error")
            detail = None
            if not error:
                try:
                    detail = parse_detail(card["source"], result["html"], today)
                except ValueError as exc:
                    error = str(exc)
            if error:
                card["status"] = "deferred" if error.endswith("budget") else "failed"
                card["reasons"] = [error]
                previous_failure = old.get("http_failure", {})
                attempts = previous_failure.get("attempts", 0) if previous_failure.get("listing_hash") == card["listing_hash"] else 0
                transient = error in {"http_408", "http_429", "http_500", "http_502", "http_503", "http_504", "TimeoutError", "ServerTimeoutError", "ClientConnectorError", "ServerDisconnectedError", "ClientPayloadError"}
                old = {**old, "last_attempt": attempted, "last_error": error,
                       "http_failure": {"listing_hash": card["listing_hash"], "attempts": attempts+1, "retryable": transient,
                                        "after": (datetime.now(ZoneInfo("Asia/Seoul"))+timedelta(minutes=30)).isoformat()}}
                if error.endswith("budget"):
                    old.pop("http_failure", None)
            else:
                old.pop("http_failure", None)
                card.pop("cached_detail", None)
                card.pop("precision_result", None)
                card["reasons"] = []
                card["detail"] = detail
                card["changed"] = old.get("hash") != detail["hash"]
                card["signals"] = signals({k: card[k] for k in ("title", "intro", "alt")}) + detail["signals"]
                card["published_at"] = detail.get("published_at") or card.get("published_at")
                # Compare current listing's date rather than last run's resolved date.
                listing_date = event_dates(card.get("listing_date_evidence") or "", today)
                if not listing_date["start"]:
                    listing_date = card["date"]
                dates = detail["date"] if detail["date"]["start"] else listing_date
                if detail["date"]["start"] and listing_date["start"]:
                    if (detail["date"]["start"], detail["date"]["end"]) != (listing_date["start"], listing_date["end"]):
                        card["reasons"].append("date_conflict")
                if card["venue"] and detail["venue"] and clean(card["venue"]) != clean(detail["venue"]):
                    card["reasons"].append("venue_conflict")
                card["date"] = dates
                if dates["class"] == "ended":
                    card["status"] = "ended"
                elif card["signals"]:
                    if not detail.get("precision_units") and not any(h["field"] == "body" for h in detail["signals"]):
                        card["reasons"].append("alt_or_listing_only")
                    if "parallel_schedule_requires_scoping" in detail["review_flags"] and not detail.get("precision_units"):
                        card["reasons"].append("parallel_schedule_requires_scoping")
                    if detail.get("programs") and not detail.get("precision_units"):
                        card["reasons"].append("program_evidence_incomplete")
                    if dates["class"] == "unknown" and not detail.get("precision_units"):
                        card["reasons"].append("event_date_unknown")
                    card["status"] = "needs_verification" if card["reasons"] else "precision_pending"
                else:
                    card["status"] = "discovered"
                old = {**old, "fetched_listing_hash": card["listing_hash"], "hash": detail["hash"],
                       "checked_at": attempted, "last_attempt": attempted, "last_error": None}
        # Reuse model outcome, not a lossy duplicate label. Failures remain failures.
        detail = card.get("detail")
        if detail and old.get("attempted_hash", old.get("processed_hash")) == detail["hash"] and card["status"] not in {"ended", "deferred"} and not old.get("last_error"):
            outcome = old.get("precision_result")
            if outcome:
                card["precision_result"] = deepcopy(outcome)
                card["status"] = "needs_verification" if any(x in card["reasons"] for x in ("date_conflict", "venue_conflict")) else outcome["status"]
                gate_reasons = []
                for gate in outcome.get("gate", []):
                    gate_reasons.extend((gate.get("detail") or {}).get("reasons") or [gate.get("reason")])
                card["reasons"] = list(dict.fromkeys(card["reasons"] + old.get("precision_reasons", []) + [x for x in gate_reasons if x]))
                card["model_reused"] = True
            elif old.get("processed_hash"):
                card["status"] = "needs_verification" if old.get("result") == "needs_verification" else "duplicate"
        if card["date"].get("end") and card["date"]["end"] < today.isoformat():
            card["status"] = "ended"
        apply_review(card, verified_reviews.get(card["url"]), today)
        # Do not replace useful cached body on a failed HTTP attempt.
        snapshot = deepcopy(card) if not old.get("last_error") else old.get("candidate")
        if listing_changed and not card.get("detail") and cached and cached.get("detail") and snapshot:
            snapshot["detail"] = deepcopy(cached.get("detail"))
            # It stays deferred until current HTTP evidence is obtained.
        state["items"][card["url"]] = {**old, "listing_hash": card["listing_hash"],
            "last_seen": datetime.now(ZoneInfo("Asia/Seoul")).isoformat(), "result": card["status"],
            "candidate": snapshot}
        report["items"].append(card)
    # No pre-DB model-budget truncation. process_pending backfills after dedup.
    report["items"].sort(key=lambda c: (c["status"] != "precision_pending", publication_rank(c), c["date"]["start"] or "9999", c["url"]))
    report["requests"] = http.requests
    report["elapsed_seconds"] = round(time.monotonic()-http.started, 3)
    report["time_budget_exhausted"] = time.monotonic() >= http.deadline
    summarize(report)
    return report


def summarize(report):
    report["counts"] = {"extracted": len(report["items"]), "strong_listing": sum(bool(signals({k:c[k] for k in ("title", "intro", "alt")})) for c in report["items"]),
                        "sample_discoveries": sum(bool(c.get("sample") and not c.get("cached_detail") and (c.get("detail") or {}).get("signals")) for c in report["items"]),
                        "http_requests": len(report["requests"]), "http_failures": sum(r.get("status") != 200 or bool(r.get("error")) for r in report["requests"]),
                        "statuses": dict(Counter(c["status"] for c in report["items"]))}


def write_report(report, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    # Preserve scoped text in JSON for reproducibility; avoid redundant HTML.
    output = json.loads(json.dumps(report))
    for c in output["items"]:
        if "detail" in c:
            c["detail"].pop("body_html", None)
    path.with_suffix(".json").write_text(json.dumps(output, ensure_ascii=False, indent=2)+"\n")
    lines = ["# 국내 행사 발견 dry-run", "", f"Date: {report['date']}; mode: {report['mode']}", "", f"HTTP requests: {report['counts']['http_requests']}; failures: {report['counts']['http_failures']}; elapsed: {report['elapsed_seconds']} seconds", "", "```json", json.dumps(report["counts"], ensure_ascii=False, indent=2), "```", "", "발견 신호는 승인이 아닙니다. 기본 실행은 DB·LLM·브라우저·알림을 호출하지 않습니다.", "", "| 행사 | 상태 | 행사 날짜 | 신호 필드 | 사유 |", "|---|---|---|---|---|"]
    for c in report["items"]:
        if c["signals"] or c.get("sample") or c["status"] == "failed":
            title = c["title"].replace("|", "／")
            reasons = c['reasons'] + c.get('detail', {}).get('review_flags', [])
            lines.append(f"| [{title}]({c['url']}) | {c['status']} | {c['date']['start'] or 'unknown'} | {', '.join(sorted({h['field'] for h in c['signals']}))} | {', '.join(reasons)} |")
    path.with_suffix(".md").write_text("\n".join(lines)+"\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="default: HTTP and local files only")
    mode.add_argument("--precise", action="store_true", help="explicit: DB duplicate reads, existing LLM/gate and raw_articles inserts; no drafts or notifications")
    parser.add_argument("--state", type=Path, default=ROOT/"correspondent/logs/discovery-state.json")
    parser.add_argument("--reviews", type=Path, default=ROOT/"correspondent/official-reviews.json")
    parser.add_argument("--output", type=Path, default=ROOT/"correspondent/logs/discovery-latest")
    parser.add_argument("--max-details", type=int, default=10)
    parser.add_argument("--max-samples", type=int, default=5)
    parser.add_argument("--max-precise", type=int, default=3)
    parser.add_argument("--concurrency", type=int, default=2)
    parser.add_argument("--seconds", type=float, default=300)
    parser.add_argument("--recheck-hours", type=float, default=24)
    parser.add_argument("--near-recheck-hours", type=float, default=6)
    args = parser.parse_args()
    if min(args.max_details, args.max_samples, args.max_precise) < 0 or not 1 <= args.concurrency <= 2 or not math.isfinite(args.seconds) or args.seconds <= 0:
        parser.error("nonnegative limits, concurrency 1..2, positive seconds required")
    if any(not math.isfinite(v) or v <= 0 for v in (args.recheck_hours, args.near_recheck_hours)):
        parser.error("recheck hours must be positive and finite")
    budget = Budget(args.max_details, args.max_samples, args.max_precise, args.concurrency, args.seconds,
                    near_recheck_hours=args.near_recheck_hours, recheck_hours=args.recheck_hours)
    with locked_state(args.state) as state:
        today = datetime.now(ZoneInfo("Asia/Seoul")).date()
        reviews = json.loads(args.reviews.read_text()) if args.reviews.exists() else []
        report = asyncio.run(discover(state, budget, today, reviews=reviews))
        try:
            if args.precise:
                from discovery_precise import process_pending
                asyncio.run(process_pending(report, state, budget.precise))
                summarize(report)
        except Exception as error:
            report["precision_error"] = type(error).__name__
            print(json.dumps({"precision_error": type(error).__name__, "reason": "Check required environment, exclusive local lock and database connectivity; partial report preserved."}))
        finally:
            write_report(report, args.output)
    print(json.dumps({"counts": report["counts"], "elapsed_seconds": report["elapsed_seconds"], "report": str(args.output.with_suffix('.json'))}, ensure_ascii=False))
    if report.get("precision_error"):
        raise SystemExit(1)


if __name__ == "__main__":
    main()
