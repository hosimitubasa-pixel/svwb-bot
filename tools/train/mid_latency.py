from mid_film import *
r=roster(1000)
r.update(tasks=[dict(oppIndex=i,seat=['first','second'][i%2],gameIdx=i,seed=134080000+i) for i in range(len(keys))])
save(HOME/'latency-req.json',r)
cmd=[str(EXE.parent/'examples/film_latency.exe'),str(HOME/'eval-config.json'),str(HOME/'latency-req.json')]
rows=json.loads(subprocess.check_output(cmd,cwd=BASE,env=dict(os.environ,RAYON_NUM_THREADS='1')))
save(HOME/'latency.json',rows)
t=np.array([x[2] for x in rows])/1e6
print(len(rows),t.mean(0),np.median(t,axis=0),np.percentile(t,95,axis=0))
