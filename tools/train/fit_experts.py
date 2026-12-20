"""Fit independent residuals with the selected FiLM checkpoint frozen."""
import torch, json
import torch.nn.functional as F
from torch import nn

def fit(model,path,h,pred,p,y,a,b,hold,temp,args,raw_x=None,masked=()):
    hold=torch.from_numpy(hold)
    a,b=torch.as_tensor(a,dtype=torch.long),torch.as_tensor(b,dtype=torch.long)
    use_raw = (getattr(args, 'expert_input', 'hidden') == 'raw') and (raw_x is not None)
    feat = raw_x if use_raw else h
    log={}
    for family in (8,5,9,4,11,1,0,2):
        gate=((p[:,family]-.6)/.3).clamp(0,1)
        eligible=gate>0
        tr,va=eligible & ~hold,eligible & hold
        if not tr.any() or not va.any():
            log[family]=dict(train=int(tr.sum()),hold=int(va.sum()),skipped='no_confident_cases')
            continue
        def slice_mask(mask):
            idx=torch.nonzero(mask,as_tuple=False).flatten()
            remap=torch.full((feat.size(0),),-1,dtype=torch.long)
            remap[idx]=torch.arange(idx.numel(),dtype=torch.long)
            pm=mask[a] & mask[b]
            return idx,remap[a[pm]],remap[b[pm]]
        tr_idx,tr_a,tr_b=slice_mask(tr)
        va_idx,va_a,va_b=slice_mask(va)
        h_tr,pred_tr,g_tr,y_tr=feat[tr_idx],pred[tr_idx],gate[tr_idx],y[tr_idx]
        h_va,pred_va,g_va,y_va=feat[va_idx],pred[va_idx],gate[va_idx],y[va_idx]
        torch.manual_seed(args.seed+family)
        head=nn.Sequential(nn.Linear(feat.size(1),32),nn.SiLU(),nn.Linear(32,1,bias=False))
        if use_raw and masked:
            with torch.no_grad():
                head[0].weight[:, list(masked)] = 0
        nn.init.zeros_(head[2].weight)
        opt=torch.optim.AdamW(head.parameters(),lr=.008 if use_raw else .012,weight_decay=.02 if use_raw else .01)
        def loss(hm,pm,gm,ym,am,bm):
            v=pm+gm*head(hm).flatten()
            mse=F.mse_loss(v,ym)/args.reg_scale**2
            if am.numel()==0:
                return mse
            return mse+args.hybrid_pw_w*F.softplus((v[bm]-v[am])/temp).mean()
        with torch.no_grad():
            base=float(loss(h_va,pred_va,g_va,y_va,va_a,va_b))
        best=base
        best_ep=0
        export=None
        for epoch in range(1,81 if use_raw else 51):
            opt.zero_grad()
            loss(h_tr,pred_tr,g_tr,y_tr,tr_a,tr_b).backward()
            if use_raw and masked:
                with torch.no_grad():
                    head[0].weight.grad[:, list(masked)] = 0
            opt.step()
            with torch.no_grad():
                val=float(loss(h_va,pred_va,g_va,y_va,va_a,va_b))
                if val<best:
                    best=val
                    best_ep=epoch
                    export=dict(family=family,w=head[0].weight.tolist(),b=head[0].bias.tolist(),
                                out=head[2].weight.flatten().tolist())
                    if use_raw:
                        export['raw']=True
        if export is not None:
            model['film']['experts'].append(export)
        log[family]=dict(train=int(tr.sum()),hold=int(va.sum()),
                         trainPairs=int(tr_a.numel()),holdPairs=int(va_a.numel()),
                         before=base,after=best,bestEpoch=best_ep,kept=export is not None,
                         input=('raw' if use_raw else 'hidden'))
    model['expertValidation']=log
    out_suffix = '.raw.experts.json' if use_raw else '.experts.json'
    path.with_suffix(out_suffix).write_text(json.dumps(model,ensure_ascii=False),encoding='utf8')
    print(log,flush=True)
