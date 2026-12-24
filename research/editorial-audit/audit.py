from monthly import classify, semantic, issues, prose, date_flags, weekday_flags
import requests, os, json, re
from dotenv import dotenv_values
if __name__ != '__main__':
    raise ImportError('Run as a standalone audit')
e = dotenv_values('.env.local')
for var in ['SUPABASE_SERVICE_ROLE_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'CF_ACCOUNT_ID', 'CF_WEB_ANALYTICS_SITE_TAG', 'CF_API_TOKEN']:
    if not e.get(var):
        raise SystemExit('Missing ' + var)
failures = []

def db(t, **q):
    k = e['SUPABASE_SERVICE_ROLE_KEY']
    r = requests.get(e['NEXT_PUBLIC_SUPABASE_URL'] + '/rest/v1/' + t, headers={'apikey': k, 'Authorization': 'Bearer ' + k, 'Prefer': 'count=exact'}, params=q, timeout=40)
    if not r.ok:
        raise ValueError(r.status_code, r.text[:150])
    a = r.json()
    offset = q.get('offset', 0)
    if offset + len(a) < int(r.headers['Content-Range'].split('/')[-1]) and 'limit' not in q:
        if not a:
            raise ValueError('empty page')
        return a + db(t, **{**q, 'offset': offset + len(a)})
    return a
import collections, concurrent.futures

def save(n, a):
    json.dump(a, open(D + n, 'w'))

def load(n):
    return json.load(open(D + n))

def articles():
    return db('articles', published='is.true', select='id,title,slug,category,genre,tags,content,content_blocks,cluster_id,published_at,updated_at,source_platform', order='published_at.asc,id.asc')

def chunks(t, key, ids, fields):

    def get(i):
        try:
            return db(t, select=fields, **{key: 'in.(' + ','.join(ids[i:i + 65]) + ')'})
        except Exception:
            failures.extend(([t, v] for v in ids[i:i + 65]))
            return []
    with concurrent.futures.ThreadPoolExecutor(4) as pool:
        return sum(pool.map(get, range(0, len(ids), 65)), [])

def collect():
    a = articles()
    save('a', a)
    print(len(a), collections.Counter((x['category'] for x in a)), collections.Counter((x['source_platform'] for x in a)).most_common(10))
    c = chunks('cluster_articles', 'cluster_id', list(set((x['cluster_id'] for x in a if x['cluster_id']))), 'cluster_id,raw_article_id')
    save('c', c)
    b = chunks('raw_articles', 'id', list(set((x['raw_article_id'] for x in c))), 'id,title,url,content')
    save('b', b)
    print(len(c), len(b))

def cf(start, end, dims='requestPath refererHost requestHost'):
    query = 'query PageViews($accountTag: string!, $siteTag: string!, $since: Time!, $until: Time!) {\n viewer { accounts(filter:{accountTag:$accountTag}) {\n rumPageloadEventsAdaptiveGroups(filter:{siteTag:$siteTag,datetime_geq:$since,datetime_lt:$until},limit:10000,orderBy:[count_DESC]) {count dimensions { ' + dims + ' } } } } }'
    r = requests.post('https://api.cloudflare.com/client/v4/graphql', headers={'Authorization': 'Bearer ' + e['CF_API_TOKEN']}, json={'query': query, 'variables': dict(accountTag=e['CF_ACCOUNT_ID'], siteTag=e['CF_WEB_ANALYTICS_SITE_TAG'], since=start, until=end)}, timeout=60).json()
    if r.get('errors'):
        raise ValueError(r['errors'][0]['message'])
    rows = r['data']['viewer']['accounts'][0]['rumPageloadEventsAdaptiveGroups']
    assert len(rows) < 10000
    return rows
from datetime import datetime, timedelta, timezone

def history(start, end):
    rows = []
    while start < end:
        stop = min(start + timedelta(days=28), end)
        fmt = lambda t: t.strftime('%Y-%m-%dT%H:%M:%SZ')
        try:
            r = cf(fmt(start), fmt(stop))
        except Exception as err:
            print(fmt(start), type(err).__name__)
            r = None
        rows.append([fmt(start), fmt(stop), r])
        start = stop
    save('hist', rows)
import csv, sys, hashlib
from pathlib import Path
from urllib.parse import unquote
if __name__ == '__main__':
    start, end, folder = sys.argv[1:4]
    out = Path(folder)
    out.mkdir(parents=True, exist_ok=False)
    import tempfile
    scratch = tempfile.TemporaryDirectory(prefix='ftd-editorial-')
    D = scratch.name + '/'
    assert datetime.fromisoformat(start) < datetime.fromisoformat(end)
    collect()
    history(datetime.fromisoformat(start), datetime.fromisoformat(end))
a = load('a')
b = {x['id']: x for x in load('b')}
c = collections.defaultdict(list)
for l in load('c'):
    if l['raw_article_id'] in b:
        c[l['cluster_id']].append(b[l['raw_article_id']])
import unicodedata

def normal(s):
    return re.sub('[^a-z0-9]', '', unicodedata.normalize('NFKD', s.lower()))
names = json.load(open('lib/display-names.json'))
aliases = {}
for item in json.load(open('lib/edm-entities-v2.json'))['entities']:
    if item['type'] == 'artist' and item.get('ko_status') == 'established' and item.get('ko'):
        names[item['en']] = item['ko']
        aliases[item['en']] = item.get('aliases_en') or []

def missing(x):
    o = normal(orig(x))
    return [k for k, v in names.items() if len(v) >= 3 and v in body(x) and (not any((normal(n) in o for n in [k] + aliases.get(k, []))))] if o else []

def body(x):
    return prose(x['title'] + '\n' + (x['content'] or ''))

def orig(x):
    return '\n'.join((y['title'] + '\n' + (y['content'] or '') for y in src(x)))

def flags(x):
    s = body(x)
    o = orig(x).replace(',', '')
    f = []
    if not src(x):
        return ['연결 없음']
    if len(o) < 500:
        f.append('짧은 자료')
    for n in set(re.findall('(?<!\\d)(?:19|20)\\d\\d(?=년)', s)):
        if n not in o:
            f.append(n)
    for n in re.findall('(\\d[\\d,]*)\\s*(?:명|개국|%|시간|만 명|달러)', s):
        if n.replace(',', '') not in o:
            f.append('수치 ' + n)
    f.extend(weekday_flags(s, x['published_at'][:4]))
    return sorted(set(f))

def key(x):
    return x['slug'] or x['id']

def usable(y):
    return bool((y['content'] or '').strip()) and (not re.search('gateway time-out|you have been blocked|attention required!|just a moment|enable javascript and cookies|access denied|verify you are human', y['content'], re.I))

def src(x):
    return [y for y in c[x['cluster_id']] if usable(y)]
codes = set(re.findall('\\b[a-z]{2}\\b', open('lib/countries.ts').read().split(').split')[0].split('new Set')[1]))
tax = json.load(open('lib/taxonomy.json'))

def meta(x):
    g = x['genre']
    cat = x['category']
    tags = x['tags'] or []
    m = []
    for v, n, k in [(cat, '카테고리', 'categories'), (g, '장르', 'releaseGenres')]:
        if not v:
            if cat != '특집' or n != '장르':
                m.append(n + ' 누락')
        elif v not in [z['label' if k == 'categories' else 'slug'] for z in tax[k]]:
            m.append(n + (' 별칭' if any((v.lower() in z['aliases'] for z in tax[k])) else ' 미등록'))
    if cat in ['뉴스', '페스티벌'] and g and (g.lower() in ('house', 'techno')):
        m.append('edm 규칙')
    if len(tags) > 20 or any((len(t) > 40 or not re.fullmatch('[a-z0-9]+(-[a-z0-9]+)*', t) for t in tags)):
        m.append('태그 형식')
    if len(set(tags)) != len(tags):
        m.append('중복')
    if any((t.startswith('country-') and t[8:] not in codes for t in tags)):
        m.append('국가 코드')
    return m

def write(name, headers, rows):
    with (out / (name + '.csv')).open('w', encoding='utf-8-sig', newline='') as f:
        w = csv.writer(f)
        w.writerow(headers.split())
        for row in rows:
            w.writerow(["'" + v if isinstance(v, str) and v.startswith(('=', '+', '-', '@')) else v for v in row])

def run():
    old = {}
    if len(sys.argv) > 4:
        with open(sys.argv[4], encoding='utf-8-sig') as f:
            old = {r['id']: r for r in csv.DictReader(f)}
    hits = collections.defaultdict(collections.Counter)
    events = []
    hist = load('hist')
    for s, t, rows in hist:
        for row in rows or []:
            d = row['dimensions']
            if d['requestHost'] not in ['feel-the-drop.com', 'www.feel-the-drop.com']:
                continue
            match = re.fullmatch('/articles/([^/]+)/?', unquote(d['requestPath']))
            if not match:
                continue
            ref = d['refererHost'] or '미상'
            if ref in ['feel-the-drop.com', 'www.feel-the-drop.com']:
                ref = '내부'
            hits[match[1]][ref] += row['count']
            events.append([s, t, match[1], ref, row['count']])
    write('events', '시작UTC 종료UTC 경로 유입 추정조회', events)
    write('windows', '시작UTC 종료UTC 상태', [(s, t, '실패' if r is None else '조회') for s, t, r in hist])
    records = []
    external = []
    previous = {}
    if len(sys.argv) > 5:
        with open(sys.argv[5], encoding='utf-8-sig') as f:
            previous = {r['id']: r for r in csv.DictReader(f)}
    ledger, comparison, queue = [], [], []
    assert len(set(map(key, a))) == len(a)
    for i, x in enumerate(a):
        url = 'https://feel-the-drop.com/articles/' + key(x) + '/'
        h = hits.get(key(x), {})
        ext = {k: v for k, v in h.items() if k not in ['미상', '내부']}
        if ext:
            external.append([i, x['title'], url, sum(ext.values()), str(ext)])
        refs = c[x['cluster_id']]
        fp = hashlib.sha256(json.dumps(x, sort_keys=True).encode()).hexdigest()
        prev = old.get(x['id'], {})
        f = flags(x) + list(date_flags(body(x), orig(x))) + issues(body(x), orig(x)) + missing(x)
        if len(src(x)) < len(refs):
            f.append('차단 또는 공백')
        if not refs:
            f = ['미연결']
        if '내셔널,' in body(x) or re.search('내년에.{1,24}' + x['published_at'][:4], body(x)):
            f.append('맥락 확인')
        hints = []
        if x['genre'] == 'house' and 'house' not in orig(x).lower() and ('하우스' not in body(x)):
            hints.append('house 근거 확인')
        hints.extend(semantic(x, [y['title'] + '\n' + (y['content'] or '') for y in src(x)]))
        if x['category'] == '릴리즈' and re.search('공연|출간|헤드폰|콘서트|플러그인|라인업|신디사이저|추모서|레고', x['title']):
            hints.append('주제 확인')
        urls = [(z['url'] or '').split('?utm_')[0] for z in refs]
        if not refs:
            urls = re.findall('https?://[^\\s)]+', body(x))
        previous_item = previous.get(x['id'], {})
        verdict = classify(f, hints, meta(x))
        digest = hashlib.sha256(json.dumps(sorted((z['id'], z['title'], z['content'], z['url']) for z in refs)).encode()).hexdigest()
        signals = '; '.join(sorted(set(f + hints + meta(x))))
        delta = ('신규' if not prev else '변경' if prev['hash'] != fp else
                 '자료변경' if prev.get('source_hash', digest) != digest else '동일')
        new_signal = bool(signals) and prev.get('signals') != signals
        prior = previous_item.get('상태')
        status = prior or '미해결'
        note = previous_item.get('편집검토', '')
        if delta != '동일' or new_signal:
            status = '재검토' if prior else '미해결'
        if prior or signals or delta != '동일':
            ledger.append([x['id'], i, x['title'], url, note, signals, status, verdict])
        if delta != '동일' or new_signal or (prior and prior != '해결'):
            queue.append([x['id'], i, x['title'], url, delta, prior, verdict, signals, note])
        comparison.append([x['id'], delta, prev.get('signals', prev.get('사실확인후보', '')), signals,
                           prev.get('외부', ''), sum(ext.values()) or ''])
        records.append([i, x['id'], fp, x['published_at'], x['updated_at'], x['title'], url, x['category'], x['genre'], ' '.join(x['tags'] or []), '; '.join(meta(x)), ' '.join(hints), len(refs), len(src(x)), ' '.join(urls), '; '.join(f), sum(h.values()) or '', sum(ext.values()) or '', h.get('내부', ''), h.get('미상', ''), delta, digest, signals, verdict])
    write('articles', '번호 id hash 발행 수정 제목 URL 분류 장르 태그 규칙검사 후보 연결 사용 출처또는본문링크 사실확인후보 추정조회 외부 내부 미상 증분 source_hash signals 자동판정', records)
    write('external', '번호 제목 URL 외부추정 유입', sorted(external, key=lambda r: -r[3]))
    write('retry', '테이블 id', failures)
    present = {r[1] for r in records}
    absent = []
    for uid, item in previous.items():
        if uid not in present and item['상태'] != '해결':
            absent.append([uid, item.get('제목'), item['상태']])
            ledger.append([uid, '', item.get('제목'), item.get('URL'), item.get('편집검토'), item.get('자동후보'), item['상태'], '현재 비공개 또는 누락'])
    write('review', 'id 번호 제목 URL 증분 이전상태 자동판정 근거 편집검토', queue)
    write('open', 'id 번호 제목 URL 편집검토 자동후보 상태 자동판정', ledger)
    write('changes', 'id 증분 이전신호 현재신호 이전외부 현재외부', comparison)
    write('absent', 'id 제목 상태', absent)
    print('total, usable, warnings, meta, external', len(a), sum((bool(src(x)) for x in a)), sum((bool(r[15]) for r in records)), sum((bool(r[10]) for r in records)), len(external))
    print('unmatched', set(hits) - set(map(key, a)))
    if a != articles():
        raise RuntimeError('Article snapshot changed during audit')
    print('unchanged', True)
run()
scratch.cleanup()
