import unittest, tempfile
from pathlib import Path
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo
from unittest.mock import AsyncMock, patch
from discovery import Budget, discover, event_dates, parse_detail, parse_listing, select_details
from discovery_precise import process_pending
from test_discovery import FIX, FakeHttp, state, TODAY

class ReviewRegressions(unittest.IsolatedAsyncioTestCase):
    def test_short_range(self):
        for s in ['2026. 9. 18. ~ 20.', '2026년 9월 18일 ~ 20일', '2026.9.18.(금) ~ 9.20.(일)']:
            with self.subTest(s=s):
                self.assertEqual(event_dates(s,date(2026,9,19))['end'],'2026-09-20')
                self.assertEqual(event_dates(s,date(2026,9,19))['class'],'upcoming_or_ongoing')
                self.assertEqual(event_dates(s,date(2026,9,21))['class'],'ended')
    def test_rollover_invalid_unknown(self):
        self.assertEqual(event_dates('2026.12.31 ~ 1.2',TODAY)['end'],'2027-01-02')
        self.assertEqual(event_dates('2026.9.18 ~ 99.',TODAY)['class'],'unknown')
        self.assertEqual(event_dates('9.18 ~ 20.',TODAY)['class'],'unknown')
    def test_spaced_labels(self):
        h="<section id='bo_v_info'><strong class='if_date'>작성일 2024-09-02</strong></section><div id='bo_v_con'>ㅇ 일 자 : 2024. 11. 9.(토) ㅇ 장 소 : 해변</div>"
        d=parse_detail('busan',h,TODAY)
        self.assertEqual(d['date']['start'],'2024-11-09');self.assertEqual(d['date']['class'],'ended')
        self.assertEqual(d['published_at'],'2024-09-02')
        self.assertEqual(parse_detail('busan',h.replace('일 자','행사 기간').replace('2024. 11. 9.','2026.9.18 ~ 20.'),TODAY)['date']['end'],'2026-09-20')
    def test_strong_fairness(self):
        cards,_=parse_listing('seoul',''.join(f"<a class='card-inner' href='festivalView.do?festacode={i}'><p class='title'>DJ 행사 {i}</p><p class='date'>2026-09-{18+i:02}</p></a>" for i in range(6)),TODAY);st=state()
        first=select_details(cards,st,Budget(details=2,samples=0),TODAY)
        for c,_ in first:st['items'][c['url']]={'listing_hash':c['listing_hash'],'checked_at':datetime.now(ZoneInfo('Asia/Seoul')).isoformat()}
        second=select_details(cards,st,Budget(details=2,samples=0),TODAY)
        self.assertFalse({c['url'] for c,_ in first}&{c['url'] for c,_ in second})
        for i,c in enumerate(cards):st['items'][c['url']]={'listing_hash':c['listing_hash'],'checked_at':(datetime.now(ZoneInfo('Asia/Seoul'))-timedelta(days=1+i)).isoformat()}
        self.assertEqual(select_details(cards,st,Budget(details=1,samples=0),TODAY)[0][0]['url'],cards[-1]['url'])
    def test_hotel_scope(self):
        h="<div class='media'><li><a href='?mode=view&idx=1'><h4>에이블현대호텔앤리조트</h4><p class='title'>여름 프로그램</p></a></li><li><a href='?mode=view&idx=2'><h4>현대그룹</h4><p class='title'>신입사원 수료식</p></a></li></div>"
        cards,_=parse_listing('hyundai',h,TODAY)
        self.assertEqual([c['url'] for c,_ in select_details(cards,state(),Budget(),TODAY)],[cards[0]['url']])
    async def test_backfill_after_three_db_duplicates(self):
        class ManyHttp(FakeHttp):
            async def get(self,url,kind,sample=False):
                if kind=='list' and 'seoul' in url:return {'html':''.join(f"<a class='card-inner' href='festivalView.do?festacode={i}'><p class='title'>DJ 행사 {i}</p><p class='date'>2026-09-19</p><p class='location'>문화공원</p></a>" for i in range(5))}
                return await super().get(url,kind,sample)
        st=state();r=await discover(st,Budget(details=8,samples=0,precise=1),TODAY,ManyHttp())
        self.assertGreaterEqual(sum(c['status']=='precision_pending' for c in r['items']),5)
        b=type('B',(),{'exists':AsyncMock(side_effect=[True,True,True,False,False]),'harvest':AsyncMock(return_value={'status':'stored_raw'})})()
        with tempfile.TemporaryDirectory() as t:await process_pending(r,st,1,b,Path(t)/'ledger.json')
        self.assertEqual(b.harvest.await_count,1);self.assertEqual(r['precision_calls'],1);self.assertGreaterEqual(b.exists.await_count,4)
    async def test_unresolved_result_preserved(self):
        st=state();r=await discover(st,Budget(),TODAY,FakeHttp())
        b=type('B',(),{'exists':AsyncMock(return_value=False),'harvest':AsyncMock(return_value={'status':'needs_verification','gate':[{'reason':'missing_public_access'}]})})()
        with tempfile.TemporaryDirectory() as t:
            l=Path(t)/'ledger.json';await process_pending(r,st,3,b,l);first_calls=b.harvest.await_count
            r=await discover(st,Budget(),TODAY,FakeHttp());c=next(c for c in r['items'] if '537' in c['url'])
            self.assertEqual(c['status'],'needs_verification');self.assertEqual(c['precision_result']['gate'][0]['reason'],'missing_public_access')
            await process_pending(r,st,3,b,l);self.assertEqual(b.harvest.await_count,first_calls)
    async def test_detail_discovery_persists(self):
        st=state()
        with patch.dict(FIX,{'busan_detail':"<div id='bo_v_con'>일시 : 2026.9.19 DJ 프로그램</div>"}):
            r=await discover(st,Budget(),TODAY,FakeHttp());c=next(c for c in r['items'] if c['source']=='busan' and c.get('detail'))
            r=await discover(st,Budget(samples=0),TODAY,FakeHttp());d=next(d for d in r['items'] if d['url']==c['url'])
            self.assertEqual(d['status'],'precision_pending');self.assertTrue(d['detail']['body'])
    async def test_failure_preserved(self):
        st=state();r=await discover(st,Budget(),TODAY,FakeHttp())
        b=type('B',(),{'exists':AsyncMock(return_value=False),'harvest':AsyncMock(return_value={'status':'failed','error':'model_timeout'})})()
        with tempfile.TemporaryDirectory() as t:await process_pending(r,st,1,b,Path(t)/'ledger.json')
        r=await discover(st,Budget(),TODAY,FakeHttp());c=next(c for c in r['items'] if '537' in c['url'])
        self.assertEqual(c['status'],'failed');self.assertEqual(c['precision_result']['error'],'model_timeout')


class AdditionalStateBoundaries(unittest.IsolatedAsyncioTestCase):
    async def test_known_detail_candidate_rechecked_without_sample_budget(self):
        st=state()
        with patch.dict(FIX,{'busan_detail':"<div id='bo_v_con'>일시 : 2026.9.19 DJ 프로그램</div>"}):
            r=await discover(st,Budget(),TODAY,FakeHttp())
            c=next(c for c in r['items'] if c['source']=='busan' and c.get('detail'))
            st['items'][c['url']]['checked_at']='2026-09-01T00:00:00+09:00'
            h=FakeHttp();r=await discover(st,Budget(samples=0),TODAY,h)
            self.assertTrue(any(q['url']==c['url'] and not q['sample'] for q in h.requests))

    def test_near_interval_and_listing_change(self):
        from discovery import detail_due
        cards,_=parse_listing('seoul',FIX['seoul_list'],TODAY);c=cards[0]
        old={'listing_hash':c['listing_hash'],'fetched_listing_hash':c['listing_hash'],'candidate':c,'checked_at':(datetime.now(ZoneInfo('Asia/Seoul'))-timedelta(hours=7)).isoformat()}
        self.assertTrue(detail_due(c,old,Budget(),TODAY))
        old['checked_at']=datetime.now(ZoneInfo('Asia/Seoul')).isoformat()
        self.assertFalse(detail_due(c,old,Budget(),TODAY))
        c['listing_hash']='changed-schedule'
        self.assertTrue(detail_due(c,old,Budget(),TODAY))


    async def test_new_listing_conflict_does_not_inherit_prior_approval(self):
        st=state();r=await discover(st,Budget(),TODAY,FakeHttp())
        b=type('B',(),{'exists':AsyncMock(return_value=False),'harvest':AsyncMock(return_value={'status':'stored_raw','gate':[{'reason':'accepted'}]})})()
        with tempfile.TemporaryDirectory() as t:await process_pending(r,st,1,b,Path(t)/'ledger.json')
        with patch.dict(FIX, {'seoul_list':FIX['seoul_list'].replace('2026-09-19','2026-09-21')}):
            r=await discover(st,Budget(),TODAY,FakeHttp())
        c=next(c for c in r['items'] if '537' in c['url'])
        self.assertEqual(c['status'],'needs_verification')
        self.assertIn('date_conflict',c['reasons'])

    async def test_database_failure_survives_cached_discovery(self):
        st=state();r=await discover(st,Budget(),TODAY,FakeHttp())
        b=type('B',(),{'exists':AsyncMock(side_effect=RuntimeError()),'harvest':AsyncMock()})()
        with tempfile.TemporaryDirectory() as t:await process_pending(r,st,1,b,Path(t)/'ledger.json')
        again=await discover(st,Budget(),TODAY,FakeHttp())
        c=next(c for c in again['items'] if '537' in c['url'])
        self.assertEqual(c['status'],'failed')
        self.assertTrue(any('database_check_failed' in x for x in c['reasons']))
        b.harvest.assert_not_called()

if __name__=='__main__':unittest.main()
