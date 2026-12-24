"""Read-only review heuristics. Only editorial decisions can confirm an error."""
import re
from datetime import date

QUALITY = {'미연결', '연결 없음', '차단 또는 공백', '짧은 자료'}
PLACES = {
    'de': ('독일|베를린', 'Germany|Berlin|Deutschland|ベルリン'),
    'jp': ('일본|도쿄|오사카', 'Japan|Tokyo|Osaka|日本|東京|大阪'),
    'th': ('태국|방콕', 'Thailand|Bangkok|バンコク'),
    'nl': ('네덜란드|암스테르담', 'Netherlands|Amsterdam|オランダ'),
    'nz': ('뉴질랜드|오클랜드', 'New Zealand|Auckland'),
    'ar': ('아르헨티나', 'Argentina|アルゼンチン'),
    'kr': ('한국|서울', 'Korea|Seoul|韓国|ソウル'),
    'us': ('미국|뉴욕|마이애미|라스베이거스', 'USA|United States|New York|Miami|Las Vegas'),
    'gb': ('영국|런던', 'United Kingdom|London|英国'),
    'es': ('이비자|이비사|스페인', 'Ibiza|Spain|España'),
    'ca': ('캐나다|토론토', 'Canada|Toronto'),
    'gr': ('그리스|아테네', 'Greece|Athens'),
}


def prose(text):
    return re.sub(r'https?://\S+|\*\s*이 기사는.*', '', text)


def issues(story, source):
    if not source.strip():
        return []
    result = []
    if re.search('来日|訪日', source) and re.search(r'(?<!안)내한(?:\s*공연|을|이|했|한)|방한 공연', story):
        result.append('일본 방문과 내한 구별')
    if re.search(r'\bCevin\s+Fisher\b', source, re.I) and '피셔' in story and not re.search('세빈|케빈|Cevin', story, re.I):
        result.append('Cevin Fisher 성 단독 매칭')
    for host, event in re.findall(r'([A-Za-z0-9]+)が主催する(?:フェス|イベント)「([^」]+)」', source):
        claim = re.search(r'([^.\n]{1,45})[이가] 주최(?:한|하는) (?:페스티벌|행사) [‘“\'"]' + re.escape(event), story)
        if claim and host.lower() not in claim[1].lower() and not (host == 'Zedd' and '제드' in claim[1]):
            result.append('주최자 대조 ' + host)
    for artist, work in re.findall(r'(?m)^([A-Z][\w -]{2,34}) to release (?:debut )?album [‘\']([^’\']+)', source):
        if work in story and artist.lower() not in story.lower():
            result.append('앨범·화자 대조 ' + artist + ' / ' + work)
    return result


def semantic(row, sources):
    story = prose(row['title'] + '\n' + (row['content'] or ''))
    tags = row['tags'] or []
    result = []
    pop = r'K[- ]?pop\b|K팝|케이팝|레드벨벳|하츠투하츠|스트레이 키즈|블랙핑크|르세라핌|BTS\b|aespa|뉴진스'
    if 'kpop' in tags and not re.search(pop, story, re.I):
        result.append('kpop 연결 근거 검토')
    if 'kpop' not in tags and re.search(pop, row['title'], re.I) and re.search('리믹스|하우스|테크노|EDM', story, re.I):
        result.append('kpop 누락 검토')
    for code, (ko, en) in PLACES.items():
        tagged = 'country-' + code in tags
        seen = [s for s in sources if re.search(en, s, re.I)]
        if not tagged and seen and re.search(
            '(?:' + ko + r')(?:(?:에서|을|를|에|의)?\s*[^.\n]{0,28}(?:열린|개최|녹음|활동|이주|투어|실황|기반|공연|처음|선보)| 전자음악)', story):
            result.append('장소 누락 검토 ' + code)
        if tagged and seen and not re.search(ko, story):
            if len(seen) < len(sources) or all(re.search('data-image-caption|EDITOR.S PICK', s) for s in seen):
                result.append('지원 원문 주제 대조 ' + code)
        if tagged and re.search('(?:' + ko + r') 올림픽.{0,14}년 전', story):
            result.append('시점 비교용 장소 ' + code)
    return result


def date_flags(story, source):
    text = source.lower().replace('–', '-').replace('—', '-')
    for m, d in sorted(set(re.findall(r'(\d{1,2})월\s*(\d{1,2})일', story))):
        if not 1 <= int(m) <= 12:
            continue
        month = 'jan feb mar apr may jun jul aug sep oct nov dec'.split()[int(m)-1] + r'[a-z]*'
        number = r'\d{1,2}(?:st|nd|rd|th)?'
        span = number + r'(?:\s*(?:-|and|to|through to)\s*' + number + ')?'
        hits = re.findall(r'\b(?:' + month + r'\s+' + span + '|' + span + r'\s+' + month + r')\b', text)
        hits = [h for h in hits if not re.search(r'latest magazine\s+' + re.escape(h), text)]
        if not hits or any(int(d) in map(int, re.findall(r'\d+', h)) for h in hits):
            continue
        if re.search(fr'{int(m)}月0?{int(d)}日', text):
            continue
        yield m + '/' + d + ' ' + str(hits[:3])


def weekday_flags(story, year):
    for y, m, d, day in re.findall(r'(?:(\d{4})년\s*)?(\d+)월\s*(\d+)일\s*\(([월화수목금토일])\)', story):
        try:
            if '월화수목금토일'[date(int(y or year), int(m), int(d)).weekday()] != day:
                yield '요일'
        except ValueError:
            yield '일자'


def classify(flags, hints, rules):
    if set(flags) - QUALITY:
        return '사실 의심'
    if hints or rules:
        return '분류 검토'
    if flags:
        return '자료 부족'
    return '신호 없음'
