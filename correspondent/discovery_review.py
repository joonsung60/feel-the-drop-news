"""Human review annotations; never rewrite source text or approve model input."""
from copy import deepcopy
from datetime import datetime
import hashlib
import json
from bs4 import BeautifulSoup
from urllib.parse import urlsplit

def html_hash(html):
    return hashlib.sha256(html.encode("utf-8")).hexdigest()

def evidence_hash(html, selector):
    nodes = BeautifulSoup(html, "html.parser").select(selector)
    if len(nodes) != 1:
        return None
    node = nodes[0]
    for unwanted in node.select("script, style"):
        unwanted.decompose()
    evidence = {"text": " ".join(node.get_text(" ", strip=True).split()),
                "images": [{"alt": i.get("alt", ""), "src": i.get("src", "")} for i in node.select("img")]}
    return html_hash(json.dumps(evidence, ensure_ascii=False, sort_keys=True))

def restore_review(card):
    base = card.pop("official_review_base", None)
    card.pop("official_review", None)
    if base:
        card.update(deepcopy(base))

async def verify_reviews(reviews, http):
    results = {}
    for review in reviews:
        failures = []
        valid = bool(review.get("checked_at") and review.get("match_criteria") and review.get("sources"))
        try:
            valid = valid and datetime.fromisoformat(review["checked_at"]).tzinfo is not None
        except (KeyError, TypeError, ValueError):
            valid = False
        for source in review.get("sources", []):
            url = source.get("url", "")
            # Review URLs are explicit operator data; no redirects or arbitrary schemes.
            if urlsplit(url).scheme != "https" or not source.get("sha256"):
                valid = False
                continue
            result = await http.get(url, "detail")
            if "html" not in result:
                valid = False
                failures.append({"url": url, "reason": result.get("error", "missing_html")})
            else:
                actual = evidence_hash(result["html"], source["selector"]) if source.get("selector") else html_hash(result["html"])
                expected = source.get("evidence_sha256") if source.get("selector") else source["sha256"]
                if not actual or actual != expected:
                    valid = False
                    failures.append({"url": url, "reason": "source_evidence_changed"})
        results[review["url"]] = (review, valid, failures)
    return results

def apply_review(card, verified, today):
    if not verified:
        return
    review, valid = verified[:2]
    valid = valid and (card.get("detail") or {}).get("hash") == review.get("candidate_hash")
    card["official_review_base"] = {k: deepcopy(card[k]) for k in ("date", "status", "reasons")}
    card["official_review"] = {**deepcopy(review), "validation": "current" if valid else "requires_recheck",
                              "failures": deepcopy(verified[2]) if len(verified) > 2 else []}
    if not valid:
        # A changed/missing source can never inherit an old ended decision.
        card["status"] = "needs_verification"
        card["reasons"] = list(dict.fromkeys(card["reasons"] + ["official_review_requires_recheck"]))
        return
    if review.get("decision") == "ended":
        from discovery import event_dates
        resolved = event_dates(review.get("event_period", ""), today)
        if resolved["class"] == "ended":
            card["date"] = resolved
            card["status"] = "ended"
            card["reasons"] = list(dict.fromkeys(card["reasons"] + ["official_review_ended"]))
        else:
            card["status"] = "needs_verification"
            card["reasons"].append("official_review_date_not_ended")
    # note_only records evidence priority without changing any gate outcome.
