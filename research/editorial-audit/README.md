# Editorial quality review

Run manually from the repo root. Keep the private audit bundle, source corpus, traffic, editorial decisions, and database backups outside public version control. The operator's private workspace contains quality/snapshot.csv, quality/ledger.csv, quality/plan.json, the regression manifest and logs/editorial-quality/corpus.json. Never put credentials in output directories.

Use the existing .env.local with Supabase service access and Cloudflare Web Analytics read access. Python requires requests and python-dotenv. Supply UTC boundaries, exclusive end and a new private output folder.

```sh
p=research/editorial-audit
python3 -B "$p/audit.py" "$START_UTC" "$END_UTC" "$PRIVATE_OUT" "$PREVIOUS_ARTICLES" "$PREVIOUS_LEDGER"
worker/node_modules/.bin/tsx "$p/quality/replay.ts" > "$PRIVATE_OUT/current.json"
```

Use the last articles.csv and the editor-maintained open.csv. Match by UUID. Check windows.csv, retry.csv, absent.csv and changes.csv before reviewing review.csv. Record evidence for facts, distinguish source loss from contradictions, and set 상태 to 해결 only after every issue on that row is closed. Review human and bot attribution separately. Never sum measurements from different analytics products.

Use the frozen private corpus for paired model tests. Hold source order, prompt and sampling settings constant, blind the model labels and score both error recurrence and preservation of control claims. Record omissions, retries and refusals separately. Replay tests the validator on fixed stories only. verify.py checks the original private audit fixture. prepare.ts is a read-only preview that rejects stale plans. Never reapply historical corrections on a new snapshot.

Stage logging is opt-in via EDITORIAL_TRACE=1. Restrict local access to logs/editorial-stages and disable after diagnosis.
