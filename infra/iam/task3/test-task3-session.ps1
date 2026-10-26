#requires -Version 7.0
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$scriptPath = Join-Path $root 'task3-oidc-session.ps1'
if (-not (Test-Path -LiteralPath $scriptPath)) { throw 'RED: task3-oidc-session.ps1 is missing' }

$tokens = $null
$parseErrors = $null
$null = [System.Management.Automation.Language.Parser]::ParseFile($scriptPath,[ref]$tokens,[ref]$parseErrors)
if ($parseErrors.Count -gt 0) { throw ($parseErrors | Out-String) }
$source = Get-Content -Raw -Encoding utf8 -LiteralPath $scriptPath
foreach ($required in @(
    "ValidateSet('Bootstrap','Verify')",
    'task3-oidc-execution-journal.jsonl',
    'lab-oidc-inventory.json',
    'OIDC inventory exists; use Verify',
    'A target OIDC provider already exists',
    'A target publisher role already exists',
    'MaxSessionDuration=3600',
    'AuctionLabEcrPublish',
    'list-attached-role-policies',
    'ref_protected'
)) {
    if (-not $source.Contains($required)) { throw "Missing safeguard/evidence marker: $required" }
}

$trust = Get-Content -Raw -Encoding utf8 (Join-Path $root 'gitlab-publisher-trust.json') | ConvertFrom-Json -AsHashtable
$conditions = $trust.Statement[0].Condition.StringEquals
$expected = @{
    'gitlab.com:aud'='sts.amazonaws.com'
    'gitlab.com:sub'='project_path:AkaDNT/Auction:ref_type:branch:ref:main'
    'gitlab.com:project_id'='81463959'
    'gitlab.com:namespace_id'='117155107'
    'gitlab.com:ref_protected'='true'
}
foreach ($key in $expected.Keys) { if ($conditions[$key] -ne $expected[$key]) { throw "Trust mismatch: $key" } }

$permissions = Get-Content -Raw -Encoding utf8 (Join-Path $root 'gitlab-publisher-permissions.json') | ConvertFrom-Json -AsHashtable
$resources = @($permissions.Statement | Where-Object Sid -eq 'PublishReadAndScanOnlyThreeLabRepositories').Resource | Sort-Object
$expectedResources = @('api','web','worker') | ForEach-Object { "arn:aws:ecr:ap-southeast-1:955075461109:repository/auction-lab/$_" } | Sort-Object
if (Compare-Object $resources $expectedResources) { throw 'Publisher repository scope mismatch' }
if (@($permissions.Statement.Action | ForEach-Object { $_ }) -match '^(iam|ecs):') { throw 'Publisher policy contains IAM/ECS actions' }

'PASS task3 offline contract'
