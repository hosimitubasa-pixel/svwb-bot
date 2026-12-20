# GCP 高性能 CPU 采样操作手册

本轮使用 18 强拉拉证据土，17,000 局，保持 93 维、原场面评分、4 分叉、TopK 4、己方 6000 和对方 3000 节点预算。Windows 生成请求，Linux 用 Rust CLI 采样。云端 Python 只分批、校验和压缩。训练、盲测、复验和模型部署继续在本地执行。

## 1. 准备

在控制台创建或选择已关联结算账号的项目。安装 [Google Cloud CLI](https://cloud.google.com/sdk/docs/install)。在 [配额页面](https://console.cloud.google.com/iam-admin/quotas) 检查 us-central1 的 CPUS_PER_VM_FAMILY，过滤 C4D，单机至少 48 vCPU，双机 96，另查项目总配额和 Hyperdisk。先按需租一台。下列示例假定 default VPC 可用、有外网和 SSH 权限，SSH 来源限自己的公网地址。没有默认网络时改用已有受控子网和对应 SSH 方式。不要开启全网 SSH。

在仓库根目录的 PowerShell 中执行，先替换项目 ID。

```powershell
gcloud auth login
gcloud config set project YOUR_PROJECT_ID
gcloud config get-value project
gcloud services enable compute.googleapis.com
$zone='us-central1-a'
$vm='cardbot-sample-a'
gcloud compute machine-types describe c4d-highcpu-48 --zone=$zone
```

本轮包已在 logs/cloud/round-1/worker.tgz。仅在模型和名单仍与该轮开始一致时重新导出。归档含 Rust 源码、卡库、18 个模型与赛程，不含 .git、密钥或历史对局。仅上传到自己有权使用的私有项目。保留原包及 request.json 到合并完成。

```powershell
node tools/train/gcp-export.mjs 1
tar -tf logs/cloud/round-1/worker.tgz
```

## 2. 开机和上传

以下命令开始计费。两小时后自动停止，仍保留磁盘。先做小规模测速，生产长任务建议按实测时间另设上限。可用区无容量时另查 us-central1-b 或 c。

```powershell
gcloud compute instances create $vm --zone=$zone --machine-type=c4d-highcpu-48 --image-family=ubuntu-2404-lts-amd64 --image-project=ubuntu-os-cloud --boot-disk-type=hyperdisk-balanced --boot-disk-size=50GB --network-interface=network=default,nic-type=GVNIC --no-service-account --no-scopes --max-run-duration=2h --instance-termination-action=STOP
gcloud compute scp logs/cloud/round-1/worker.tgz "${vm}:~/worker.tgz" --zone=$zone
gcloud compute ssh $vm --zone=$zone
```

## 3. Linux 编译与测速

在云端 SSH 终端执行。使用官方 rustup 安装脚本，可先检查下载文件。只编译独立 Rust CLI。打包清单适用于 release build，不包含全套集成测试材料。

```bash
mkdir -p ~/cardbot && cd ~/cardbot
tar -xzf ~/worker.tgz
sudo apt-get update
sudo apt-get install -y build-essential curl ca-certificates python3 tmux
curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs -o /tmp/cardbot-rustup.sh
sh /tmp/cardbot-rustup.sh -y --profile minimal
source "$HOME/.cargo/env"
lscpu
RUSTFLAGS='-C target-cpu=native' cargo build --locked --release --manifest-path native/cardbot-core/Cargo.toml --bin cardbot-core
native/cardbot-core/target/release/cardbot-core init_engine config.json
python3 tools/train/gcp-worker.py 0 2 2 smoke 2
for t in 24 36 48; do
  python3 tools/train/gcp-worker.py 0 200 "$t" "bench-$t"
done
```

同一批任务每个线程数运行两批，按总局数除以两批 elapsedMs 之和折算吞吐。若差距小，再换 200 到 400 重测。smoke 与 bench 仅测速，不导入。首批云端建议先回传 smoke 校验，Linux 与 Windows 编译器和 CPU 可能产生微小浮点差异。Windows 本地命令如下。

```powershell
gcloud compute scp --recurse "${vm}:~/cardbot/smoke" logs/cloud/round-1/linux-smoke --zone=$zone
node tools/train/gcp-import.mjs 1 logs/cloud/round-1/linux-smoke
```

## 4. 正式采样

以百局为边界。先在本地已完成一批时暂停本地循环，确认父子进程均已退出后再交接。若继续并跑，给云端分配尾段，避免追上本地。先用以下命令查看本地连续完成量。不要把日志中旧进度直接写死。

```powershell
$root='logs/league/elite18-93-261218'
$start=0
while (Test-Path "$root/round-1/parts/$start.ok.json") { $start+=100 }
$start
```

在云端进入 tmux。以下示范从 10000 到 17000，起点包含、终点不包含。把 10000 改为实际未完成区间起点，把 36 改为实测最优线程数。每一台机器使用相同 worker.tgz 和独立输出目录，按完整 100 局批次分配互不重叠的区间。两台示例分别处理 [10000,13500) 和 [13500,17000)。

```bash
cd ~/cardbot
tmux new -s harvest
python3 tools/train/gcp-worker.py 10000 17000 36 parts-a 2>&1 | tee -a harvest.log
```

按 Ctrl+B 再按 D 离开，重新连接用 tmux attach -t harvest。若到时限停机，先在控制台启动并 SSH 连接，重新执行同一采样命令。相同二进制、卡库、模型及请求下会校验哈希并跳过已完成批次。换机重新编译时用新目录，只分配未完成区间。Spot 可随时被回收，使用 STOP 和持久盘，定期回传，切勿依赖关机前最后上传。第一次建议用按需实例。

## 5. 回传、校验、继续本地训练

在云端等当前批次完成后将结果压成单个文件，避免逐份 scp。正式回传前核对最后一批已写出 .ok.json。

```bash
cd ~/cardbot
tar -cf ~/parts-a.tar parts-a
sha256sum ~/parts-a.tar
```

本地执行，核对哈希与上一步一致后解包。

```powershell
gcloud compute scp "${vm}:~/parts-a.tar" logs/cloud/round-1/parts-a.tar --zone=$zone
Get-FileHash logs/cloud/round-1/parts-a.tar -Algorithm SHA256
tar -xf logs/cloud/round-1/parts-a.tar -C logs/cloud/round-1
node tools/train/gcp-import.mjs 1 logs/cloud/round-1/parts-a
```

检查输出 games 与分配局数一致。若不足，检查缺失的 .ok.json 并补采。检查通过后，确保本地旧循环已停止，再执行以下命令。导入跳过已完成分片，遇到本地残缺批次或明细冲突会停止，保留原始文件。首次联赛结束后不要再导入该轮。多台机器先逐个导入，最后只启动一次循环。

```powershell
node tools/train/gcp-import.mjs 1 logs/cloud/round-1/parts-a import
if ($LASTEXITCODE -ne 0) { throw '导入未成功' }
$env:RAYON_NUM_THREADS='18'
$env:PYTHONIOENCODING='utf-8'
$j=Start-Process -FilePath node -ArgumentList 'tools/train/elite18-cycle.mjs','--focus-lala' -WindowStyle Hidden -PassThru -RedirectStandardOutput "$PWD/$root/resume.log" -RedirectStandardError "$PWD/$root/resume-error.log"
$j.Id | Set-Content "$root/cycle.pid"
```

循环会补齐缺批、合并、运行 check_samples，再训练。云端保存原始 ID，导入时自动把带名称的明细写到 logs/traces/elite18-93-261218/round-1。不要跨轮复用旧模型快照。

## 6. 清理

完成校验并保留本地备份后，只删除为本次采样专门创建的实例。下面的命令会删除其启动盘，先核对项目、实例名、区域和结果文件。

```powershell
gcloud config get-value project
gcloud compute instances describe $vm --zone=$zone --format='value(name,status)'
gcloud compute instances delete $vm --zone=$zone --delete-disks=boot
gcloud compute disks list
```

[官方按需价](https://cloud.google.com/products/compute/pricing/general-purpose?hl=en) · [配额](https://docs.cloud.google.com/compute/resource-usage) · [限时关机](https://docs.cloud.google.com/compute/docs/instances/limit-vm-runtime) · [Spot](https://docs.cloud.google.com/compute/docs/instances/spot)


## 7. 推荐替代流程，直接写入 GCS 并在云端训练

本节替代第 4、5 节中的手工回传。使用第 2 节之前先创建专用私有存储桶和服务账号，并在创建实例时把 --no-service-account --no-scopes 改为 --service-account=$sa --scopes=cloud-platform。账户仅在该桶授予对象创建与读取权限，避免使用长期 JSON 密钥。以下命令按单个专用项目举例，桶名必须全球唯一。

```powershell
$project=gcloud config get-value project
$bucket="gs://$project-cardbot-samples-93"
$sa="cardbot-sample@$project.iam.gserviceaccount.com"
gcloud services enable storage.googleapis.com iam.googleapis.com
gcloud storage buckets create $bucket --location=us-central1 --uniform-bucket-level-access --public-access-prevention
gcloud iam service-accounts create cardbot-sample
gcloud storage buckets add-iam-policy-binding $bucket --member="serviceAccount:$sa" --role=roles/storage.objectCreator
gcloud storage buckets add-iam-policy-binding $bucket --member="serviceAccount:$sa" --role=roles/storage.objectViewer
```

使用新导出的 worker.tgz，先按第 3 节编译测速。不要在测速时设置 CARDBOT_GCS。正式采样前在云端设置，替换 YOUR_BUCKET。每个运行使用单独前缀。首轮建议完整云端跑 0 到 17000，当前本机的 500 局未上传，不能直接从 500 开始给空桶训练。按现有本地进度决定何时停止本机，避免重复计算。多机必须用完全相同的归档，分为 [0,8500) 和 [8500,17000) 等不重叠区间。先确认运行时限够用，必要时分段重启。

```bash
cd ~/cardbot
sudo apt-get install -y python3-venv
python3 -m venv .venv
source .venv/bin/activate
pip install google-cloud-storage numpy
export CARDBOT_GCS=gs://YOUR_BUCKET/elite18/round-1-v1
python3 tools/train/gcp-worker.py 0 17000 36 parts-a
```

每 100 局先写 traces/起点.json.gz，再写 train/起点.zip。后者含训练数据、元信息、对局清单和校验值。已有对象禁止覆盖。上传失败时用相同本地目录重跑，可补传缺失对象；若更换机器重算相同区间遇到对象冲突，先核对原分片，避免删除已有数据。训练需要全部 170 个训练分片，任何缺失、混用不同快照或异常指标都会报错。训练端只拉取 train 目录，各分片解压到内存一次，后续训练轮次复用内存。

可在同一台机器或同区域另一台小规格 CPU 机器训练。另一台需解包相同归档、安装上述 Python 环境并设置相同 CARDBOT_GCS，仅读训练集时只需桶的对象读取权限。执行以下命令可训练一个候选。使用新文件名保存模型，不要复用旧实验名。

```bash
pip install torch --index-url https://download.pytorch.org/whl/cpu
mkdir -p models
OMP_NUM_THREADS=8 MKL_NUM_THREADS=8 python3 tools/train/tmp_fit_pw_mlp.py --src "$CARDBOT_GCS" --gcs-games 17000 --out models/lalaevidence-93.json --layers 128,128,64 --act silu --residual --dropout 0.10 --cosine --epochs 85 --lr 0.002 --wd 2e-4 --loss hybrid --hybrid-pw-w 0.6 --reg-scale 100 --reg-hp 0.02 --seed 17 --feature-mask auto --deck-name 拉拉证据土
python3 -c 'import os; from google.cloud import storage; b,k=os.environ["CARDBOT_GCS"][5:].split("/",1); storage.Client().bucket(b).blob(k+"/models/lalaevidence-93.json").upload_from_filename("models/lalaevidence-93.json",if_generation_match=0)'
```

本地只取回候选，继续独立盲测和复验。该命令不会自动替换现役模型。只上传并训练一个候选的示例不包含完整联赛调度。若希望本地训练，安装 google-cloud-storage，运行 gcloud auth application-default login，然后在仓库根目录使用相同 --src gs://... 和 --gcs-games 参数即可。每次启动训练进程会重新读取云端分片，可能产生出网费。云端 traces 保存原始对战记录，需本地中文名明细时按第 5 节下载原始分片并执行导入。清理 VM 后存储桶和对象仍会计费，训练向量、模型及明细按需要设置保留周期。

[服务账号配置](https://docs.cloud.google.com/compute/docs/access/service-accounts) · [存储和网络价格](https://cloud.google.com/storage/pricing)
