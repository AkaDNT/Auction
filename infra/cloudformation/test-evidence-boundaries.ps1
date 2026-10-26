#requires -Version 7.0
$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$localRoot = Join-Path $repoRoot '.local-infra'

$generatedNames = @(
    'task1-execution-journal.jsonl','lab-network-inventory.json','task1-budget-before.json',
    'task1-budget-after.json','task1-network-readback.json','task2-ecr-execution-journal.jsonl',
    'lab-ecr-inventory.json','task2-ecr-readback.json','task3-oidc-execution-journal.jsonl',
    'lab-oidc-inventory.json','task3-oidc-readback.json'
)
foreach ($name in $generatedNames) {
    if (Get-ChildItem -LiteralPath (Join-Path $repoRoot 'infra') -Recurse -File -Filter $name) {
        throw "Generated evidence remains under source infra: $name"
    }
}

foreach ($path in @('infra/ecs/task1-session.ps1','infra/ecs/task2-ecr-session.ps1','infra/iam/task3/task3-oidc-session.ps1')) {
    $source = Get-Content -Raw -Encoding utf8 (Join-Path $repoRoot $path)
    if (-not $source.Contains('.local-infra')) { throw "Session script does not target .local-infra: $path" }
}

$ignored = & git -C $repoRoot check-ignore '.local-infra/probe.txt'
if ($LASTEXITCODE -ne 0) { throw '.local-infra is not ignored by Git' }
'PASS local evidence boundary'
