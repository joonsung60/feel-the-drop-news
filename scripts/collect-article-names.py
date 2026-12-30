"""Read one public source headline per line. Store candidate mentions only."""
import json
import re
import sys
from pathlib import Path

root = Path(__file__).resolve().parents[1]
known = set()
for row in json.loads((root / 'lib/article-names.json').read_text()).values():
    known.update(x.casefold() for x in [row['en'],row['ko'],*row['names']] if x)
for row in json.loads((root / 'lib/edm-entities-v2.json').read_text())['entities']:
    known.update(x.casefold() for x in row['aliases_en'])
path = Path.home()/'.local/state/ftd/article-name-candidates.json'
path.parent.mkdir(parents=True, exist_ok=True)
data = json.loads(path.read_text()) if path.exists() else {}
for line in sys.stdin:
    line = re.sub(r'\S*(?:@|https?://)\S*','',line)
    for name in re.findall(r"\b[A-Z][\w’'-]{2,}(?: [A-Z][\w’'-]+){0,2}\b|[一-鿿ァ-ヿ]{2,20}",line):
        if name.casefold() not in known:
            data.setdefault(name.casefold(), name)
tmp = path.with_suffix('.tmp')
tmp.write_text(json.dumps(data,ensure_ascii=False,indent=2))
tmp.replace(path)
print(path,len(data))
