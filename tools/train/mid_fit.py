from mid_film import *
for arm in ['plain','film']:
    cmd=[sys.executable,'-X','utf8','-u','tools/train/tmp_fit_pw_mlp.py','--src',str(HOME/'data'),
         '--out',str(HOME/(arm+'.json')),'--layers','128,128,64','--act','silu','--residual','--dropout','0.1','--cosine',
         '--epochs','65','--lr','.002','--wd','.0002','--loss','hybrid','--hybrid-pw-w','.6','--reg-scale','100',
         '--reg-hp','.02','--seed','17','--feature-mask','auto','--deck-name','中速梦·徒姬亡者']
    if arm=='film':cmd.append('--film')
    with (HOME/(arm+'.log')).open('w') as log:
        subprocess.run(cmd,env=dict(os.environ,OMP_NUM_THREADS='4',MKL_NUM_THREADS='4',TORCH_NUM_THREADS='4'),stdout=log,check=True)
    print(arm,read(HOME/(arm+'.json'))['train']['holdAcc'],flush=True)
