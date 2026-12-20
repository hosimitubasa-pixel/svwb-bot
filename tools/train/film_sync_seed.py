"""Mirror verified FiLM pairs to GCS without overwriting existing objects."""
import hashlib, json, zipfile, time
from pathlib import Path
from google.cloud import storage
from google.api_core.exceptions import Forbidden, PreconditionFailed
from film_cloud import schedule

snapshot=Path('snapshot').read_text().strip()
assert snapshot=='78a009248b0e3f5e790e'
prefix='film-mid-v1/'+snapshot
tasks=schedule()

def sync():
    bucket=storage.Client(project='hajimi-bot').bucket('cardbot-store-488731797705')
    def put(path,key):
        data=path.read_bytes()
        digest=hashlib.sha256(data).hexdigest()
        blob=bucket.blob(prefix+'/'+key)
        if not blob.exists():
            blob.metadata={'sha256':digest}
            try:
                blob.upload_from_filename(str(path),if_generation_match=0,checksum='auto')
            except PreconditionFailed:
                pass
        if blob.download_as_bytes()!=data:
            raise ValueError('GCS mismatch: '+key)
    for i in range(0,2900,100):
        z=Path(f'part{i}.zip')
        with zipfile.ZipFile(z) as f:
            assert json.loads(f.read('record'))['tasks']==tasks[i:i+100]
        put(Path(f'logs/traces/film-mid-v1/{i}.json.gz'),f'traces/{i}.json.gz')
        put(z,f'train/{i}.zip')
        print('verified',i+100,flush=True)
    print('complete',prefix,flush=True)

if __name__=='__main__':
    sync()
