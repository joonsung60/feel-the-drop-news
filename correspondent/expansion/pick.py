from discover import read,save,dt,SIGNAL,re,host,rotate
import json
from scout import STATE

def pick():
    excluded={host(b['url']) for b in read('beats.json').values()}
    consumed={(i['source']['url'],i['source']['title']) for p in STATE.glob('*-delivery.json') for i in json.loads(p.read_text())}
    selected=[]
    today=dt.date.today()
    for x in read('candidates.json').values():
        if not x.get('body') or x['reference'] or (x['url'],x['title']) in consumed or host(x['url']) in excluded:continue
        name=x['headline'] or x['title']
        t=name+' '+x['body'][:1400]
        if len(x['body'])<500 or not SIGNAL.search(t):continue
        origin=next(iter(x['origins'].values()))
        score=5*bool(SIGNAL.search(name))+3*bool(SIGNAL.search(x['body'][:900]))+2*bool(origin['country']=='KR')
        if x['published_at']:
            try:score+=max(-6,6-(today-dt.date.fromisoformat(x['published_at'][:10])).days/7)
            except ValueError:pass
        score+=min(2,max(0,(x['first']-dt.datetime.now().timestamp()+86400)/43200))
        if str(today.year+1) in name:score+=4
        if re.search('event has ended|copyright|sign in|ログイン',t[:250],re.I):score-=6
        selected.append(dict(x,score=score,route=origin['path'],country=origin['country']))
    selected.sort(key=lambda x:-x['score'])
    save('ranked.json',selected)
    picked=[]
    for x in rotate(selected,lambda x:x['route']):
        if any(y['country']==x['country'] or host(y['url'])==host(x['url']) for y in picked):continue
        picked.append(x)
        if len(picked)==10:break
    save('selected.json',picked)
    print([(x['route'],x['headline'][:80]) for x in picked])
if __name__=='__main__':pick()
