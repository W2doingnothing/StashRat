import random
import tempfile
import unittest
from pathlib import Path

from local_video.store import Store
from local_video.watch_history import draw, scope_key


class WatchTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)/'test.sqlite'
        self.store = Store(self.path)
        self.addCleanup(lambda: self.store.close())
        self.scope = scope_key(['a','b'])

    def test_reservations_restarts_and_viewer_isolation(self):
        h = self.store.watch
        pool = {'a':5,'b':None,'hidden':0}
        batch = draw(h,'a',self.scope,pool,5)
        self.assertEqual(set(batch),{'a','b'})
        self.assertFalse(draw(h,'a',self.scope,pool,5,reserved=batch))
        self.assertFalse(h.snapshot('a',self.scope)[0])
        h.observe('a','a',False,self.scope)
        h.observe('a','a',True,self.scope)
        self.store.close()
        self.store = Store(self.path)
        h = self.store.watch
        self.assertEqual(draw(h,'a',self.scope,pool,5),['b'])
        self.assertTrue(h.snapshot('a',self.scope)[0]['a'][1])
        self.assertFalse(h.snapshot('b',self.scope)[0])
        h.observe('a','b',False,self.scope)
        self.assertEqual(draw(h,'a',self.scope,pool,5),['a'])
        h.clear('a')
        self.assertEqual(h.snapshot('a',self.scope),({},set(),None))

    def test_weights_and_recent_skip(self):
        h = self.store.watch
        pool = {'new':None,'seen':None,'skip':None,'high':5,'recent':1,'recent2':1}
        for key in ('seen','skip','recent','recent2'):
            h.observe('v',key,False)
        h.observe('v','seen',True)
        rng = random.Random(27)
        samples = [draw(h,'v','s',pool,1,recent=('recent','recent2','old'),rng=rng)[0] for _ in range(1200)]
        self.assertGreater(samples.count('new'),samples.count('high')*1.5)
        self.assertGreater(samples.count('new'),samples.count('skip')*1.8)
        self.assertNotIn('recent',samples)

    def test_round_and_unrated_sweep(self):
        for rated in (True,False):
            h = self.store.watch
            pool = {str(i):None for i in range(125)}
            if rated:
                pool['0'] = 4
            n = 100 if rated else 125
            seen = []
            while len(seen)<n:
                batch = draw(h,'v',str(rated),pool,5)
                self.assertTrue(batch)
                for key in batch:
                    h.observe('v',key,False,str(rated))
                seen.extend(batch)
            self.assertEqual(len(set(seen)),n)
            self.assertNotIn(draw(h,'v',str(rated),pool,1)[0],seen[-50:])
