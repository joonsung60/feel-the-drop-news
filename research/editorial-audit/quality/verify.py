"""Offline checks. Run from the repository root using python3 -B."""
import csv
import hashlib
import json
from collections import Counter
from pathlib import Path
import sys
import unittest

Q = Path(__file__).resolve().parent
sys.path.insert(0, str(Q.parent))
from monthly import classify, date_flags, issues, semantic, weekday_flags


def read(name):
    with (Q / name).open(encoding='utf-8-sig') as f:
        return list(csv.DictReader(f))


class Editorial(unittest.TestCase):
    def test_selection(self):
        focus = read('review-124.csv')
        self.assertEqual(len({x['id'] for x in focus}), 124)
        self.assertEqual(Counter(x['판정'] for x in focus), {'정정': 25, '핵심 대조 일치': 67, '미검증': 32})
        plan = json.loads((Q / 'plan.json').read_text())
        active = {x['id'] for x in plan if any(not e.get('hold') for e in x['edits'])}
        self.assertEqual(len(active), 80)
        self.assertTrue(all(x['id'] in active for x in focus if x['판정'] == '정정'))
        self.assertEqual(len({x['id'] for x in plan}), 86)
        self.assertEqual(len(read('archive-comparison.csv')), 799)
        self.assertEqual(len(read('snapshot.csv')), 799)
        self.assertEqual(len({x['id'] for x in read('ledger.csv')}), 409)

    def test_evidence(self):
        self.assertEqual(classify(['짧은 자료'], [], []), '자료 부족')
        self.assertEqual(classify(['미연결'], ['장소'], []), '분류 검토')
        self.assertEqual(classify(['역할'], [], []), '사실 의심')
        self.assertTrue(issues('내한 공연', '来日'))
        self.assertFalse(issues('일본 공연을 안내한다', '訪日'))
        self.assertTrue(issues('피셔', 'Cevin Fisher'))
        self.assertTrue(issues('아민 반 뷰렌이 주최하는 페스티벌 ‘Park’', 'Zeddが主催するフェス「Park」'))
        self.assertTrue(issues('페기 구의 AURA', 'Amelie Lens to release debut album ‘AURA’'))
        self.assertTrue(semantic(dict(title='도쿄에서 공연', content='', tags=[]), ['Tokyo']))
        self.assertEqual(semantic(dict(title='도쿄에서 공연', content='', tags=['country-jp']), ['Tokyo']), [])

    def test_dates(self):
        self.assertFalse(list(date_flags('9월 12일', '11–12 September')))
        self.assertTrue(list(date_flags('9월 14일', 'September 12th')))
        self.assertFalse(list(weekday_flags('2026년 9월 12일(토)', '2026')))
        self.assertTrue(list(weekday_flags('2026년 9월 14일(토)', '2026')))

    def test_replay(self):
        manifest = json.loads((Q / 'regression.json').read_text())
        replay = json.loads((Q / 'comparison.json').read_text())
        self.assertEqual([x['index'] for x in manifest], [x['index'] for x in replay])
        self.assertEqual(Counter(x['kind'] for x in replay), {'error': 51, 'control': 20})
        for x in replay:
            if x['kind'] == 'control':
                self.assertEqual(x['before']['issues'], x['after']['issues'])
            if x['index'] in [189, 412, 658, 676, 697, 704, 720]:
                self.assertTrue(x['after']['issues'])
                self.assertFalse(x['corrected']['issues'])
            if x['index'] == 727:
                self.assertEqual(x['before']['toronto'], ['country-ca'])
                self.assertFalse(x['after']['toronto'])

    def test_private_corpus(self):
        digest, path = (Q / 'corpus.sha256').read_text().split()
        data = Path(path).read_bytes()
        self.assertEqual(hashlib.sha256(data).hexdigest(), digest)
        rows = json.loads(data)
        self.assertEqual(sum(bool(x['generated']) for x in rows), 59)
        for x in rows:
            self.assertTrue(x['sources'] and x['published']['content'])
            self.assertEqual([s['id'] for s in x['sources']], x['source_ids'])
            self.assertEqual(bool(x['generated']), x['generationAvailable'])
            if x['kind'] == 'control':
                self.assertIn(x['retain'], x['published']['title'] + x['published']['content'])


if __name__ == '__main__':
    unittest.main()
