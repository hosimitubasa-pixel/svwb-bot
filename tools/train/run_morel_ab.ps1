# 莫埃尔 returnHandToDeck 修正的 A/B。
#
# 变量只有一个：data/cards/sv-cards.json 里 10811130 的 effects。
#   修前 = 只 draw:1        ⇒ 打出后手牌净 0（白抽一张）
#   修后 = returnHand:1+draw:1 ⇒ 打出后手牌净 −1（换一张）
# 所以这个修正**削弱** deck 130（3 张莫埃尔不再净赚手牌）。
# 本 A/B 的目的是量化代价，不是验证提升。
#
# 同一 session、同 seed 集、同 arm、同 k ⇒ 唯一变量是数据文件，跨运行对比可信。
$ErrorActionPreference = 'Stop'
Set-Location 'E:\dswork\cardbot'
New-Item -ItemType Directory -Force -Path logs/train | Out-Null

$seeds = (20260201..20260212) -join ','
$common = @('--deck-index','130','--arms','r12mix','--seeds',$seeds,
            '--games','6','--k','36','--phi-model','auto','--opp','heur')

Copy-Item data/cards/sv-cards.json data/cards/sv-cards.json.new -Force

try {
  Write-Host '=== [1/2] 修后：returnHandToDeck 生效 ==='
  node tools/train/bench.mjs @common 2>&1 | Out-File -FilePath logs/train/morel_ab_after.txt -Encoding utf8
  Get-Content logs/train/morel_ab_after.txt -Encoding utf8 |
    Select-String -Pattern '各臂胜率|^\s*r12mix|配对|差 ' | Select-Object -First 15
  Write-Host ''

  Copy-Item data/cards/sv-cards.json.bak data/cards/sv-cards.json -Force
  Write-Host '=== [2/2] 修前：只抽不返回 ==='
  node tools/train/bench.mjs @common 2>&1 | Out-File -FilePath logs/train/morel_ab_before.txt -Encoding utf8
  Get-Content logs/train/morel_ab_before.txt -Encoding utf8 |
    Select-String -Pattern '各臂胜率|^\s*r12mix|配对|差 ' | Select-Object -First 15
}
finally {
  Copy-Item data/cards/sv-cards.json.new data/cards/sv-cards.json -Force
  Write-Host ''
  Write-Host '=== 已恢复修改版 sv-cards.json ==='
  node -e "const fs=require('node:fs');const d=JSON.parse(fs.readFileSync('data/cards/sv-cards.json','utf8'));const a=Array.isArray(d)?d:Object.values(d);console.log('restore check 10811130 =',JSON.stringify(a.find(x=>String(x.id)==='10811130').effects));"
}
