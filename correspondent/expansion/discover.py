"""Rotate news queries and follow the candidate inventory without model calls."""
from scout import (ROOT,rows,read,save,fetch,host,title,clean,due)
import datetime as dt
import re,json,time,os,calendar
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlencode,parse_qs,urlsplit,unquote

import requests

SIGNAL=re.compile(r'\b(?:djs?|edm|rave|techno|trance|house music|dubstep|hardstyle|remix|electronic music|drum and bass|nightclub|tech house|club night|electronica|ravers?|boiler room)\b|전자음악|테크노|디제이|일렉트로닉|디제잉|하우스 뮤직|レイヴ|テクノ|クラブミュージック|電子音楽|電音|电音|電子音樂|nhạc điện tử',re.I)
def rotate(items,key):
    buckets=defaultdict(list)
    for x in items:buckets[key(x)].append(x)
    while buckets:
        for k in list(buckets):
            yield buckets[k].pop(0)
            if not buckets[k]:del buckets[k]
def render(q,d):
    n=d.replace(day=28)+dt.timedelta(days=4)
    m={'year':d.year,'next_year':n.year,'month_2digit':f'{d.month:02}'}
    for p,t in [('',d),('next_',n)]:
        m[p+'month']=t.month
        m[p+'month_en']=calendar.month_name[t.month]
        m[p+'month_th']='มกราคม กุมภาพันธ์ มีนาคม เมษายน พฤษภาคม มิถุนายน กรกฎาคม สิงหาคม กันยายน ตุลาคม พฤศจิกายน ธันวาคม'.split()[t.month-1]
        m[p+'month_id']='Januari Februari Maret April Mei Juni Juli Agustus September Oktober November Desember'.split()[t.month-1]
    return (q.get('query_template') or q['query']).format(**m)
def news(query,lang):
    if lang=='ko' and os.getenv('NAVER_CLIENT_ID') and os.getenv('NAVER_CLIENT_SECRET'):
        r=requests.get('https://openapi.naver.com/v1/search/news.json',params={'query':query,'display':10},headers={'X-Naver-Client-Id':os.environ['NAVER_CLIENT_ID'],'X-Naver-Client-Secret':os.environ['NAVER_CLIENT_SECRET']},timeout=12,allow_redirects=False)
        r.raise_for_status()
        return [dict(url=i.get('originallink') or i['link'],title=i['title'],snippet=i['description'],date=i.get('pubDate')) for i in r.json()['items']]
    u='https://www.bing.com/news/search?'+urlencode(dict(q=query,format='rss'))
    _,doc=fetch(u)
    hits=[]
    for i in doc.select('item'):
        if not i.link or not i.title:continue
        v=i.link.get_text(strip=True) or str(i.link.next_sibling or '').strip()
        v=parse_qs(urlsplit(v).query).get('url',[v])[0]
        if v.startswith('https://'):
            hits.append(dict(url=v,title=title(i.title),snippet=title(i.description) if i.description else '',date=title(i.find('pubDate') or i.pubdate) if i.find('pubDate') or i.pubdate else None))
    return hits
def compact(q):
    # Retain one local place and a music term, dropping date lists.
    query=render(q,dt.date.today())
    terms=query.split()
    signal=next((x for x in terms if SIGNAL.search(x)), 'DJ')
    city=next((x for x in terms if re.search('부산|제주|대구|인천|광주|서울|대전|강릉|울산|수원|전주',x)),terms[0])
    if q['country']=='KR':return ' '.join(dict.fromkeys([city,signal,'공연']))
    market={'TW':'Taiwan','JP':'Japan','VN':'Vietnam','HK-CN':'Hong Kong','TH':'Thailand','ID':'Indonesia','SG-MY-PH':'Singapore'}.get(q['country'],q['country'])
    return ' '.join([signal if signal.isascii() else 'EDM',market,'festival' if 'festival' in query.lower() else 'music'])

def search():
    qs=json.loads((ROOT/'search_queries.json').read_text())
    state=read('queries.json')
    eligible=[q for q in qs if q['recommended_frequency']!='disabled_low_yield' and due(q,state.get(q['query_id'],{}))]
    eligible.sort(key=lambda q:state.get(q['query_id'],{}).get('ts',0))
    order=rotate(rotate(eligible,lambda q:(q['language'],q['topic'])),lambda q:q['country'])
    shortened=set()
    for q in list(order)[:32]:
        k=q['query_id']
        query=render(q,dt.date.today())
        provider='naver' if q['language']=='ko' and os.getenv('NAVER_CLIENT_ID') and os.getenv('NAVER_CLIENT_SECRET') else 'bing-news'
        z=dict(query=query,provider=provider,ts=time.time(),country=q['country'],kind=q['topic'],name=k)
        try:
            hits=news(query,q['language'])
            if not hits and provider=='bing-news' and compact(q) not in shortened:
                z['short_query']=compact(q)
                shortened.add(z['short_query'])
                hits=news(z['short_query'],q['language'])
            z['hits']=hits
            z['links']={clean(i['url']):i['title'] for i in hits}
        except Exception as e:z['error']=str(e)[:100]
        state[k]=z
        save('queries.json',state)
        print(k,len(z.get('links',{})),z.get('error',''),flush=True)
def key(u):
    p=urlsplit(unquote(u))
    return host(u)+p.path.rstrip('/')+('?'+p.query if p.query else '')
def inventory():
    old=read('candidates.json')
    ref={key(clean(v)) for r in rows('discovered_stories.csv') for v in re.findall(r'https?://[^ |;,]+',r['original_url']+' '+r['secondary_urls'])}
    for path,file in [('search','queries.json'),('fixed','fixed.json')]:
        for k,z in read(file).items():
            for u,t in z.get('links',{}).items():
                v=key(u)
                row=old.setdefault(v,dict(url=u,title=t,first=z['ts'],origins={}))
                row['origins'][k]=dict(path=path,country=z['country'],topic=z['kind'],source=z['name'],seen=z['ts'])
                row['reference']=v in ref
                if z['ts']>row['first'] and row['title']!=t and k==next(iter(row['origins'])):
                    row['title']=t
                    row['changed']=z['ts']
                    row.pop('checked',None)
                    row.pop('body',None)
    save('candidates.json',old)
    return old
def priority(x):
    t=x['title']
    return (5*bool(SIGNAL.search(t))+2*bool(re.search('202[67]|festival|lineup|페스티벌|공연|イベント|音楽',t,re.I))
            +bool(re.search(r'/(event|news|article|album|release|party|show|post|gig)|\d{4}',x['url']))+min(len(t),90)/90)
def extract(u):
    url,s=fetch(u)
    for n in s.select('nav,footer,header,script,style,noscript,aside,form,svg,iframe'):n.decompose()
    def meta(k):
        n=s.find('meta',property=k)
        return n.get('content') if n else None
    root=s.find('article') or s.find('main') or s.body or s
    if len(title(root))<100 and s.body:root=s.body
    body=' '.join(dict.fromkeys(root.stripped_strings))[:24000]
    name=meta('og:title') or (title(s.h1) if s.h1 else title(s.title) if s.title else '')
    if len(body)<100 or re.search('verify you are human|just a moment|access denied|captcha challenge',name,re.I):raise ValueError('no readable body')
    date=meta('article:published_time')
    if date and not re.match(r'^20\d\d-\d\d-\d\d',date):date=None
    return dict(final=url,headline=name,body=body,published_at=date)
def details(limit):
    data=inventory()
    todo=[v for v,x in data.items() if not x.get('body') and time.time()-x.get('checked',0)>604800]
    todo.sort(key=lambda v:(-priority(data[v]),-data[v]['first']))
    def group(v):return next(iter(data[v]['origins'].values()))
    todo=rotate(todo,lambda v:host(data[v]['url']))
    todo=list(rotate(todo,lambda v:group(v)['country']))
    korea=[v for v in todo if group(v)['country']=='KR'][:limit//4]
    todo=korea+[v for v in todo if v not in korea]
    todo=list(rotate(todo,lambda v:group(v)['path']))
    selected=[];counts=defaultdict(int)
    for v in todo:
        h=host(data[v]['url'])
        if counts[h]>=5:continue
        counts[h]+=1
        selected.append(v)
        if len(selected)>=limit:break
    def work(v):
        try:return v,extract(data[v]['url'])
        except Exception as e:return v,{'error':str(e)[:100]}
    with ThreadPoolExecutor(8) as pool:
        for i,(v,res) in enumerate(pool.map(work,selected)):
            data[v].pop('error',None)
            data[v].update(res,checked=time.time())
            if i%15==0:save('candidates.json',data)
    save('candidates.json',data)
    print(len(data),len(selected),sum('body' in x for x in data.values()))
if __name__=='__main__':
    search()
    details(160)
