"""Explicit opt-in bridge to the unchanged correspondent harvest and gate."""
import asyncio
from copy import deepcopy
import time
from datetime import datetime, timedelta
import os
import uuid
from zoneinfo import ZoneInfo

from discovery import ROOT, locked_state, save_state, retry_ready

LEDGER = ROOT / "correspondent/logs/discovery-precision-ledger.json"


class ExistingBackend:
    def __init__(self):
        # Import only on explicit --precise; default HTTP discovery cannot reach
        # dotenv, the production database, Crawl4AI or Ollama through this bridge.
        import crawler
        from dotenv import load_dotenv
        load_dotenv(ROOT / ".env.local")
        for key in ("NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "OLLAMA_CRAWLER_MODEL"):
            if not os.getenv(key):
                raise ValueError(f"Missing required environment variable: {key}")
        self.c = crawler
        self.db = crawler.SupabaseRest(os.environ["NEXT_PUBLIC_SUPABASE_URL"], os.environ["SUPABASE_SERVICE_ROLE_KEY"])
        self.config = crawler.load_config(ROOT / "correspondent/config.json")
        self.entities = crawler.load_entities(ROOT / "lib/edm-entities-v2.json")
        self.ingestion_id = str(uuid.uuid4())

    async def exists(self, url, card=None):
        if await asyncio.to_thread(self.db.raw_article_exists, url):
            return True
        units = (card or {}).get("detail", {}).get("precision_units") or []
        if not units:
            return False
        # Each stored program has its own stable URL. Partial prior inserts must
        # not hide the remaining programs, and full duplicates cost no LLM call.
        remaining = []
        for unit in units:
            if not await asyncio.to_thread(self.db.raw_article_exists, url + "#ftd-program-" + unit["key"]):
                remaining.append(unit)
        card["active_precision_units"] = remaining
        return not remaining

    async def harvest(self, card, write):
        c = self.c

        class Observer(c.PipelineObserver):
            def __init__(self):
                super().__init__("discovery-precise", ROOT / "logs")
                self.events = []

            def event(self, stage, **kwargs):
                self.events.append({"stage": stage, **kwargs})
                super().event(stage, **kwargs)

        observer = Observer()
        ollama = c.OllamaClient(os.getenv("OLLAMA_BASE_URL", "http://localhost:11434"), os.environ["OLLAMA_CRAWLER_MODEL"], int(self.config["ollama_timeout_seconds"]), observer)
        detail = card["detail"]
        units = (card.get("active_precision_units", detail.get("precision_units")) if write else detail.get("precision_units")) or []
        model_input = "\n\n".join("## " + unit["key"] + "\n" + unit["text"] for unit in units) if units else card["title"] + "\n\n" + detail["body"]
        if units:
            model_input = "## Page context\n" + card["title"] + "\n\n" + model_input
        model_input = c.trim_markdown(model_input, self.config["content_stop_markers"], int(self.config["markdown_max_chars"]))
        summary = c.BeatSummary()
        started = time.monotonic()
        try:
            items = await asyncio.to_thread(ollama.harvest, model_input)
        except Exception as error:
            return {"status": "failed", "failure_stage": "model", "retryable": transient_error(error),
                    "error": type(error).__name__, "seconds": round(time.monotonic()-started, 3),
                    "model_input": model_input, "llm_raw_path": ollama.last_raw_path}
        extracted_items = deepcopy(items)
        bindings = c.bind_source_texts_for_items(model_input, items) if units else []
        stored = []
        pending_inserts = []
        program_results = []
        backend_db = self.db

        class Database:
            def insert_raw_article(inner, payload):
                if not write:
                    return False
                try:
                    inserted = backend_db.insert_raw_article(payload)
                    if inserted: stored.append({"url": payload["url"], "ingestion_run_id": payload["ingestion_run_id"]})
                    return inserted
                except Exception as error:
                    pending_inserts.append({"payload": payload, "retryable": transient_error(error)})
                    raise

        if units:
            for program in detail.get("programs", []):
                if program["missing"]:
                    observer.event("verification_candidate", reason="program_evidence_incomplete",
                                   detail={"reasons": program["missing"], "program_key": program["key"]})
        if not units and len(items) > 1:
            observer.event("verification_candidate", reason="program_boundaries_missing",
                           detail={"reasons": ["program_boundaries_missing"]})
            items = []
        seen_units = set()
        if isinstance(getattr(ollama, "last_dropped_items", None), int) and ollama.last_dropped_items:
            observer.event("verification_candidate", reason="invalid_model_items", detail={"reasons": ["invalid_model_items"]})
        for index, item in enumerate(items):
            unit = None
            if units:
                binding = bindings[index]
                unit = next((unit for unit in units if "## " + unit["key"] + "\n" + unit["text"] == binding.text), None)
                if not binding.confident or unit is None:
                    observer.event("verification_candidate", reason="program_binding_ambiguous",
                                   detail={"reasons": ["program_binding_ambiguous"], "headline": item.get("headline_en")})
                    program_results.append({"status": "needs_verification", "reason": "program_binding_ambiguous"})
                    continue
                seen_units.add(unit["key"])
            # One actual model call above; replay each item through the unchanged
            # crawler using ONLY its bound program text and no page-wide dates.
            class Replay:
                last_raw_path = ollama.last_raw_path
                def harvest(inner, markdown):
                    return [deepcopy(item)]
            worker = c.CorrespondentCrawler(Database(), Replay(), None, self.entities, self.config, False, observer, self.ingestion_id)
            source_url = card["url"] + "#ftd-program-" + unit["key"] if unit else card["url"]
            body = unit["text"] if unit else model_input
            page = c.RenderedPage(source_url, source_url, body, (), "plain", "" if unit else detail["body_html"])
            before = (summary.inserted, summary.errors, summary.gated_out)
            event_start = len(observer.events)
            await worker.harvest_page(c.Beat("Discovery " + card["source"], card["url"], "index"), page, summary)
            program_results.append({"key": unit["key"] if unit else None, "source_field": unit["field"] if unit else "body",
                                    "stored_raw": summary.inserted > before[0], "source_url": source_url,
                                    "gate": [e for e in observer.events[event_start:] if e["stage"] in {"gate_decision", "verification_candidate", "gated_out"}]})
        for unit in units:
            if unit["key"] not in seen_units:
                observer.event("verification_candidate", reason="program_not_resolved",
                               detail={"reasons": ["program_not_resolved"], "program_key": unit["key"]})
        if not items and not units and not any(e["stage"] == "verification_candidate" for e in observer.events):
            observer.event("gated_out", reason="not_news", detail={"reasons": ["not_news"]})
        gates = [e for e in observer.events if e["stage"] in {"gate_decision", "verification_candidate", "gated_out"}]
        if summary.errors:
            status = "failed"
        elif not write:
            status = "needs_verification"
        elif any(e["stage"] == "verification_candidate" for e in gates):
            status = "needs_verification"
        elif summary.inserted:
            status = "stored_raw"
        elif summary.dup:
            status = "duplicate"
        else:
            status = "gate_rejected"
        return {"status": status, "seconds": round(time.monotonic()-started, 3),
                "model": os.environ["OLLAMA_CRAWLER_MODEL"],
                "model_input": model_input,
                "program_results": program_results, "stored": stored,
                "model_items": extracted_items,
                "pending_inserts": pending_inserts,
                "failure_stage": "insert" if pending_inserts else None,
                "retryable": bool(pending_inserts) and all(x["retryable"] for x in pending_inserts),
                "llm_raw_path": ollama.last_raw_path,
                "structured": [e.get("detail") for e in observer.events if e["stage"] == "harvested"],
                "errors": [e.get("detail") for e in observer.events if e["stage"] == "error"],
                "stored_raw": bool(summary.inserted),
                "gate": [{"stage": e["stage"], "reason": e.get("reason"), "detail": e.get("detail")} for e in gates], "ingestion_run_id": self.ingestion_id}


async def process_pending(report, state, limit, backend=None, ledger_path=LEDGER):
    report["mode"] = "precise"
    report["precision_calls"] = 0
    def eligible(card):
        old = state["items"].get(card["url"], {})
        if old.get("last_error"):
            return False
        return card["status"] == "precision_pending" or (card["status"] == "failed" and retry_ready(old, card.get("detail", {}).get("hash")))
    if not any(eligible(c) for c in report["items"]):
        return
    # Fixed ledger is independent of --state/--output. Reservation is flushed
    # BEFORE a model call, so crashes and repeated invocations consume the cap.
    with locked_state(ledger_path) as ledger:
        today = datetime.now(ZoneInfo("Asia/Seoul")).date().isoformat()
        day = ledger.setdefault("days", {}).setdefault(today, {"limit": limit, "calls": []})
        day["limit"] = min(day["limit"], limit)
        backend = backend or ExistingBackend()
        for card in report["items"]:
            if not eligible(card):
                continue
            old = state["items"].get(card["url"], {})
            content_hash = card["detail"]["hash"]
            try:
                exists = await backend.exists(card["url"], card)
                report["database_checked"] = True
            except Exception as error:
                card["status"] = "failed"
                card["reasons"].append("database_check_failed:" + type(error).__name__)
                entry = state["items"].setdefault(card["url"], {})
                mark_failure(entry, content_hash, "database", transient_error(error))
                entry.update(result="failed", candidate=deepcopy(card))
                continue
            previous = old.get("attempted_hash", old.get("processed_hash"))
            retry = retry_ready(old, content_hash)
            if previous == content_hash and old.get("precision_result") and not retry:
                card["precision_result"] = deepcopy(old["precision_result"])
                card["status"] = old["precision_result"]["status"]
                card["reasons"] = old.get("precision_reasons", [])
                continue
            if (previous == content_hash and not retry) or (exists and not previous):
                card["status"] = "duplicate"
                card["reasons"].append("stored_url" if exists else "unchanged_processed_body")
                persist_result(state, card, content_hash, {"status": "duplicate", "reason": "stored_url"})
                continue
            if retry and old.get("precision_failure", {}).get("stage") == "insert":
                result = deepcopy(old["precision_result"])
                pending = []
                for insertion in result.get("pending_inserts", []):
                    try:
                        inserted = await asyncio.to_thread(backend.db.insert_raw_article, insertion["payload"])
                        if inserted:
                            result.setdefault("stored", []).append({"url": insertion["payload"]["url"], "ingestion_run_id": insertion["payload"]["ingestion_run_id"]})
                    except Exception as error:
                        pending.append({**insertion, "retryable": transient_error(error)})
                result.update(pending_inserts=pending, retryable=bool(pending) and all(x["retryable"] for x in pending))
                result["status"] = "failed" if pending else "needs_verification" if any(g["stage"] == "verification_candidate" for g in result.get("gate", [])) else "stored_raw" if result.get("stored") else "duplicate"
                result["stored_raw"] = bool(result.get("stored"))
                if not pending:
                    result["previous_errors"] = result.pop("errors", [])
                    result["errors"] = []
                    result["retry_completed_without_model"] = True
                card.update(status=result["status"], precision_result=result)
                persist_result(state, card, content_hash, result)
                continue
            attempts = old.get("model_attempts", {})
            if retry and attempts.get("hash") == content_hash and attempts.get("count", 0) >= 2:
                card["status"] = "failed"
                card["reasons"].append("model_retry_exhausted")
                old["precision_failure"]["retryable"] = False
                continue
            if len(day["calls"]) >= day["limit"]:
                card["reasons"].append("precision_daily_budget")
                continue
            day["calls"].append({"url": card["url"], "hash": content_hash, "status": "reserved"})
            save_state(ledger_path, ledger)
            report["precision_calls"] += 1
            state["items"].setdefault(card["url"], {})["model_attempts"] = {
                "hash": content_hash, "count": (attempts.get("count", 0) if attempts.get("hash") == content_hash else 0)+1}
            try:
                result = await backend.harvest(card, write=not exists)
            except Exception as error:
                result = {"status": "failed", "error": type(error).__name__, "failure_stage": "model", "retryable": transient_error(error)}
            day["calls"][-1]["status"] = result["status"]
            save_state(ledger_path, ledger)
            card["status"] = result["status"]
            card["precision_result"] = result
            if exists:
                card["reasons"].append("changed_stored_source_requires_review_no_overwrite")
            persist_result(state, card, content_hash, result)


def persist_result(state, card, content_hash, result):
    """A model attempt and its outcome are distinct from DB duplicate identity."""
    gate_reasons = []
    for gate in result.get("gate", []):
        gate_reasons.extend((gate.get("detail") or {}).get("reasons") or [gate.get("reason")])
    card["reasons"] = list(dict.fromkeys(card.get("reasons", []) + [reason for reason in gate_reasons if reason]))
    old = state["items"].setdefault(card["url"], {})
    if result["status"] == "failed":
        mark_failure(old, content_hash, result.get("failure_stage", "unknown"), result.get("retryable", False))
    else:
        old.pop("precision_failure", None)
        old.pop("retry_after", None)
    old.update(attempted_hash=content_hash, precision_result=deepcopy(result),
               precision_reasons=list(card.get("reasons", [])), result=result["status"])
    if result["status"] != "failed":
        old["processed_hash"] = content_hash
    if old.get("candidate"):
        old["candidate"].update(status=result["status"], precision_result=deepcopy(result),
                                reasons=list(card.get("reasons", [])))


def transient_error(error):
    import requests
    if isinstance(error, (requests.Timeout, requests.ConnectionError, asyncio.TimeoutError)):
        return True
    # Existing SupabaseRest preserves insert errors as RuntimeError.
    if isinstance(error, RuntimeError):
        import re
        if re.match(r"raw_articles insert HTTP (?:408|429|500|502|503|504):", str(error)):
            return True
    response = getattr(error, "response", None)
    return response is not None and response.status_code in {408, 429, 500, 502, 503, 504}


def mark_failure(entry, content_hash, stage, retryable):
    previous = entry.get("precision_failure") or {}
    attempts = previous.get("attempts", 0) if previous.get("hash") == content_hash and previous.get("stage") == stage else 0
    entry["precision_failure"] = {"hash": content_hash, "stage": stage, "retryable": retryable, "attempts": attempts+1}
    entry["retry_after"] = (datetime.now(ZoneInfo("Asia/Seoul"))+timedelta(minutes=30)).isoformat()
