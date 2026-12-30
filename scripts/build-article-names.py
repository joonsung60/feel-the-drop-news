"""Build writing-only hints. Never update ranking data."""
import json
import os
from collections import defaultdict
from pathlib import Path

root = Path(__file__).resolve().parents[1]
# The generated dictionary is tracked. Private source material is only needed for a rebuild.
folder = Path(os.environ.get('FTD_NAMING_INPUT_DIR', root / 'research/naming-20261225'))
if not folder.is_dir():
    raise SystemExit('Set FTD_NAMING_INPUT_DIR to the private naming source directory for rebuilds.')
def read(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))

base = read(root / 'lib/edm-entities-v2.json')['entities']
updates = read(folder / 'entity_updates.json')
new = read(folder / 'new_entities.json')
extra = new['core_type_candidates'] + new['extension_type_candidates']
places = read(folder / 'geographic_names.json')['places']
aliases = defaultdict(list)
for row in read(folder / 'multilingual_aliases.json')['aliases']:
    if row['mapping_status'] == 'attested':
        aliases[row['entity_id']].append(row['local_name'])

# Indirect/foreign usage or competing readings. Keep original Latin spelling.
hold = {'ARTBAT','Nicole Moudaber','LP Giobbi',"Barry Can't Swim",'Messiahwaits',
        'Giom','NERVO','Satoshi Tomiie','HUGEL'}
proposals = {x['id']: x for x in updates if x['research_status']=='established'
             and x['en'] not in hold}
out = {}
for x in base + extra + places:
    key = x['id']
    assert key not in out
    p = proposals.get(key)
    if p:
        assert (x['en'],x['type']) == (p['en'],p['type'])
    geo = 'candidate_ko' in x and 'country' in x and 'type' not in x
    fixed = x.get('ko_status',x.get('research_status')) == 'established'
    ko = x['ko'] if fixed else p['proposed_ko'] if p else None
    status = x.get('english_status','base')
    if (geo and not ko) or status == 'input_name_only':
        continue
    names = list(dict.fromkeys([x['en'], *x.get('aliases_en',[]), *aliases[key],
                               *(x['local_names'] if geo else [])]))
    # Existing entity surfaces must still pass the live disambiguation policy.
    if x in base:
        names = aliases[key]
    out[key] = dict(en=x['en'],ko=ko,names=names,
                    mode='place' if geo else 'observed' if status=='observed_latin' else 'name')
print(len(out),sum(bool(v['ko']) for v in out.values()),len(proposals),len(set(aliases)-set(out)))
(root/'lib/article-names.json').write_text(json.dumps(out,ensure_ascii=False,indent=2)+'\n',encoding='utf8')
