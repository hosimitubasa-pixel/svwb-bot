import json,glob,gzip,collections
name='人灭三恶·兰佩吉'
def games():
 for v in ['elite18-261217','elite18-93-261218']:
  for p in glob.glob(f'logs/traces/{v}/rank-0/*.gz'):
   b=json.load(gzip.open(p))
   if b['oppId']=='rampage' or b['me']=='人灭鱼':yield b,'opponent' if b['oppId']=='rampage' else 'me'
def audit(b,s,opportunities=None):
 flags={'all'}
 fused=[]
 played=0
 for d in b['decisions']:
  if d['side']!=s:continue
  if played>=2 and d['turn']>second_turn:flags.add('nextAfterSecond')
  x=d['before']
  hand=[h[0] for h in x['hand']]
  idx=[i for i,k in enumerate(hand) if k==name]
  if len(idx)<len(fused):return flags|{'unknown discard'}
  fused.extend([False]*(len(idx)-len(fused)))
  if idx:flags.add('draw')
  if len(idx)+played>=2:flags.add('two')
  if x['actor']['maxPp']>=9:flags.add('9pp')
  legal=[a for a in d['legal'] if a.get('cardId')==name]
  play=[a for a in legal if a['type']=='PLAY_CARD']
  canfuse=[idx.index(a['handIndex']) for a in legal if a['type']=='FUSION']
  if play:
   flags.add('legal')
   if any(fused[idx.index(a['handIndex'])] for a in play) or canfuse:
    flags.add('can'+str(played+1))
    if opportunities is not None and played==1:
     opportunities.add(d['turn'])
  a=d['chosen']
  if a.get('cardId')=='尽小花·伊鞠' and a.get('targetHandIndex') in idx:
   flags.add('discard')
   fused.pop(idx.index(a['targetHandIndex']))
  if a.get('cardId')!=name:continue
  j=idx.index(a['handIndex'])
  if a['type']=='FUSION':
   if fused[j] and any(not fused[k] for k in canfuse):flags.add('redundant')
   fused[j]=True
   flags.add('fusion')
  if a['type']=='PLAY_CARD':
   flags.add('play')
   if fused.pop(j):
    played+=1
    if played==2:
     second_turn=d['turn']
     if d['after']['foe']['hp']<=0:flags.add('instant')
    flags.add('halve'+str(played))
    if d['after']['foe']['hp']>20//(2**played):flags.add('bad')
   else:flags.add('unfused')
 return flags
if __name__=='__main__':
 stats=collections.Counter()
 for b,s in games():
  f=audit(b,s)
  for k in ['1','2']:
   if 'can'+k in f and 'halve'+k not in f:f.add('miss'+k)
  for k in f:
   stats[k]+=1
   if b['winner']==s:stats[k+' won']+=1
 for k,n in sorted(stats.items()):
  if not k.endswith(' won'):print(k,n,stats[k+' won'])

