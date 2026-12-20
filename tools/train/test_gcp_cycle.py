"""Run with python tools/train/test_gcp_cycle.py from the repository root."""
import json, os, sys, tempfile, unittest
from pathlib import Path
from unittest.mock import patch
from gcp_eval import promote, summarize, save, read

class Tests(unittest.TestCase):
    def test_threshold(self):
        self.assertFalse(promote(810,827,1700))
        self.assertTrue(promote(810,828,1700))
        self.assertFalse(promote(810,800,1700))

    def test_seats(self):
        rows=[dict(aIdx=a,seat=seat,winner=w) for seat,pair in
              [('first',['me','draw']),('second',['opponent','me'])]
              for a,w in enumerate(pair)]
        self.assertEqual(summarize(rows),dict(games=2,old=1,new=1,first=0,second=1,
                                               oldFirst=1,oldSecond=0,swing=2))

    def test_cycle(self):
        root=Path.cwd()
        sys.path.insert(0,str(Path(__file__).resolve().parent/'console'))
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            self.addCleanup(os.chdir,root)
            try:
                os.chdir(tmp)
                core=Path('native/cardbot-core')
                core.mkdir(parents=True)
                (core/'Cargo.lock').touch()
                save(Path('config.json'),{'models':{'test':'old'}})
                save(Path('request.json'),dict(myDeck=dict(name='test'),myDecider=dict(modelKey='test'),
                    tasks=[dict(gameIdx=i,seed=i,oppName='other') for i in range(100)]))
                with patch.dict(os.environ,CARDBOT_BIN=str(Path('config.json').resolve())):
                    import server
                old=server.sessions[server.default]
                save(old.home/'matrix.json',dict(complete=True,rows=[],deployed=True))
                save(Path('runs/live.json'),{'models':{'test':'new'}})
                c=dict(old.state['config'],uri='gs://deck-test/base/round-1/old',rounds=2)
                with patch('threading.Thread.start') as launch:
                    old.start('pipeline',c)
                    launch.assert_called_once()
                new=server.sessions[server.default]
                self.assertTrue(new.status()['matrix']['previous'])
                self.assertEqual(new.cycle,2)
                self.assertNotEqual(old.snapshot,new.snapshot)
                self.assertEqual(read(new.home/'frozen.json')['models']['test'],'new')
                self.assertEqual(server.current_file(server.default),new.request)
                self.assertTrue(new.state['config']['uri'].startswith('gs://deck-test/base/round-2/'))
                self.assertFalse({t['seed'] for t in read(old.request)['tasks']}&
                                 {t['seed'] for t in read(new.request)['tasks']})
            finally:
                os.chdir(root)

if __name__=='__main__':
    unittest.main()
