import tempfile, unittest
from pathlib import Path
from unittest.mock import patch
from gcp_league import COMMON, choose, diagnose
from gcp_eval import save
from gcp_rank import fixtures,score

class Tests(unittest.TestCase):
    def test_seats_and_roles(self):
        games=fixtures(100,0,1,3000)
        for pos in (0,1):
            self.assertEqual(sum(t['aIdx']==pos for t in games),50)
            self.assertEqual(sum(t['aIdx']==pos and t['seat']=='first' for t in games),25)
        rows=score(['a','b'],[dict(t,winner='me' if t['seat']=='first' else 'opponent') for t in games])
        self.assertEqual([r['wins'] for r in rows],[50,50])
        self.assertEqual([r['second'] for r in rows],[0,0])
        self.assertEqual(len(set(t['seed'] for t in games)),100)

    def test_skip(self):
        board=[dict(key=k) for k in 'abc']
        st=dict(history=[],skipped={})
        with patch('gcp_league.diagnose',return_value=dict(problems=[])) as diag:
            for k in ['a','b','a']:
                st['history'].append(dict(key=k,home=str(len(st['history']))))
                self.assertEqual(choose(st,board),'a')
            diag.assert_not_called()
            st['history'].append(dict(key='a',home='4'))
            self.assertEqual(choose(st,board),'b')
            self.assertEqual(diag.call_count,2)
            self.assertEqual(choose(st,board),'b')
            self.assertEqual(st['skipped'],{'a':4})

    def test_keep(self):
        board=[dict(key=k) for k in 'ab']
        for reason in ['缺特征','未收敛','提升中']:
            st=dict(history=[dict(key='a',home=str(i)) for i in range(2)],skipped={})
            with patch('gcp_league.diagnose',side_effect=[dict(problems=[]),dict(problems=[reason])]):
                self.assertEqual(choose(st,board),'a')
                self.assertFalse(st['skipped'])

    def test_diagnosis(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)
            (p/'models').mkdir()
            save(p/'stats.json',{'total':{'games':17000,'errors':0}})
            save(p/'matrix.json',dict(complete=True,candidate='model.json',deployed=False,
                rows=[dict(name=str(i),new=40,games=100) for i in range(17)],
                total=dict(games=1700,new=680,old=690)))
            names=sorted(COMMON)+[str(n) for n in range(93-len(COMMON))]
            train=dict(validationLoss=[1.0]*85,epochs=85,oppositePairs=5000,heldOutPairs=6000,
                       identicalOppositePairs=0,games=17000,holdAcc=0.7,bestEpoch=50)
            def check(key):
                save(p/'models/model.json',dict(names=names,dropped=[],train=train))
                return diagnose(key,p)['problems']
            self.assertFalse(check('neutral'))
            self.assertTrue(check('rampage'))
            self.assertTrue(check('sephie'))
            train['validationLoss'][-1]=0.97
            self.assertTrue(check('neutral'))
            train['validationLoss'][-1]=1
            train['identicalOppositePairs']=75
            self.assertTrue(check('neutral'))

if __name__=='__main__':
    unittest.main()
