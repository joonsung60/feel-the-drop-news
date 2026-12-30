"""Public metadata and article discovery. No DB credentials or model required."""
import csv, json, os, re, socket, time, ipaddress, threading
from pathlib import Path
from urllib.parse import urljoin, urlsplit, urlunsplit, parse_qsl, urlencode
from urllib.robotparser import RobotFileParser
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import requests
from bs4 import BeautifulSoup

ROOT = Path(__file__).resolve().parent
STATE = Path(os.environ.get("FTD_SCOUT_DIR", Path.home()/".local/state/ftd-scout"))
def rows(name):
    with (ROOT/name).open(encoding="utf-8-sig") as stream:
        return list(csv.DictReader(stream))
def save(name, data):
    STATE.mkdir(parents=True, exist_ok=True, mode=0o700)
    path = STATE/name
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(data,ensure_ascii=False))
    temp.replace(path)
def read(name):
    return json.loads((STATE/name).read_text()) if (STATE/name).exists() else {}
def clean(u):
    p=urlsplit(u)
    if p.scheme not in ("https","http") or not p.hostname or p.username or p.password or p.port not in (None,80,443):
        raise ValueError("invalid URL")
    q=urlencode([(k,v) for k,v in parse_qsl(p.query) if not k.lower().startswith(("utm_","fbclid","gclid"))])
    return urlunsplit((p.scheme,p.netloc.lower(),p.path or "/",q,""))
def host(u):
    return urlsplit(u).hostname.removeprefix("www.")
locks=defaultdict(threading.Lock)
rules={}
last=defaultdict(float)
agent="FeelTheDropNews"
def request(u):
    p=urlsplit(u)
    for addr in socket.getaddrinfo(p.hostname,p.port or 443,type=socket.SOCK_STREAM):
        if not ipaddress.ip_address(addr[4][0]).is_global:
            raise ValueError("private")
    with requests.get(u,headers={"User-Agent":agent+"/1.0 (+https://feel-the-drop.com/)"},timeout=(5,10),allow_redirects=False,stream=True) as r:
        if r.is_redirect:
            return r.status_code,r.headers["Location"]
        if r.status_code!=200:
            return r.status_code,""
        if not re.search("html|text|xml|json",r.headers.get("Content-Type",""),re.I):
            raise ValueError("non-text")
        data=bytearray()
        for block in r.iter_content(32768):
            data.extend(block)
            if len(data)>4000000: break
        return 200,bytes(data)
def fetch(u):
    for _ in range(5):
        u=clean(u)
        root=urljoin(u,"/")
        h=host(u)
        with locks[h]:
            if root not in rules:
                status,data=request(root+"robots.txt")
                if status in (401,403,429) or status>=500:
                    raise ValueError("robots "+str(status))
                rp=RobotFileParser()
                rp.parse(data.decode(errors="ignore").splitlines() if status==200 else [])
                rules[root]=rp
            if not rules[root].can_fetch(agent,u):
                raise ValueError("robots denied")
            time.sleep(max(0,last[h]+max(1,rules[root].crawl_delay(agent) or 0)-time.time()))
            last[h]=time.time()
            status,data=request(u)
        if 300<=status<400:
            u=urljoin(u,data)
            continue
        if status!=200: raise ValueError("HTTP "+str(status))
        return u,BeautifulSoup(data,"xml" if data.lstrip().startswith(b"<?xml") else "html.parser")
    raise ValueError("redirects")
def title(n):
    return " ".join(n.stripped_strings)[:350]
def listing(url):
    u,s=fetch(url)
    links={}
    for a in s.select("a[href], item, entry"):
        if a.name=="a":
            if a.find_parent(["footer","nav","header"]):continue
            v=a["href"]
            text=title(a) or a.get("title") or (a.img or {}).get("alt","")
        else:
            if not a.link or not a.title:continue
            v=a.link.get("href") or a.link.get_text(strip=True) or str(a.link.next_sibling or "").strip()
            text=title(a.title)
        if not v or not text or len(text.strip())<5 or v.startswith(("#","?")):continue
        try:
            v=clean(urljoin(u,v))
            if host(v)!=host(u) or v.rstrip("/")==u.rstrip("/"):continue
            if re.search(r"\.(pdf|jpg|png|mp3|mp4|zip)$|/(login|register|privacy|terms|contact|about|cart|policy|signup)(/|$)",v,re.I):continue
            links[v]=text[:350]
        except ValueError:pass
    return links
def due(x,old):
    interval={"daily":1,"every_2_days":2,"every_3_days":3,"monthly_trial":30}.get(x["recommended_frequency"],7)
    return (int((time.time()+32400)//86400)-int((old.get("ts",0)+32400)//86400))>=interval
def fixed():
    state=read("fixed.json")
    def inspect(x):
        u=x["monitor_url"]
        z=dict(country=x["country"],name=x["source_name"],url=u,kind=x["source_type"],ts=time.time())
        try:z["links"]=listing(u)
        except Exception as e:z["error"]=str(e)[:110]
        return x["source_id"],z
    work=[]
    for x in rows("sources.csv"):
        x["monitor_url"]=x["monitor_url"] or x["rss_url"]
        if x["monitor_url"] and due(x,state.get(x["source_id"],{})):work.append(x)
    with ThreadPoolExecutor(8) as pool:
        for k,z in pool.map(inspect,work):
            state[k]=z
            save("fixed.json",state)
            print(k,len(z.get("links",{})),z.get("error",""),flush=True)
if __name__=="__main__":fixed()
