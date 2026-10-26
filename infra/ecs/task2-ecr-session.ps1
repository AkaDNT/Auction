#requires -Version 7.0
param(
    [ValidateSet('Bootstrap','Verify')]
    [string]$Step = 'Verify'
)

$ErrorActionPreference = 'Stop'
$profile = 'auction-lab'
$region = 'ap-southeast-1'
$billingRegion = 'us-east-1'
$accountId = '955075461109'
$budgetName = 'S003-Dev-Monthly-USD30'
$repoNames = @('auction-lab/api','auction-lab/worker','auction-lab/web')
$localEvidenceRoot = Join-Path (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path '.local-infra/task2'
$null = New-Item -ItemType Directory -Force -Path $localEvidenceRoot
$inventoryPath = Join-Path $localEvidenceRoot 'lab-ecr-inventory.json'
$journalPath = Join-Path $localEvidenceRoot 'task2-ecr-execution-journal.jsonl'
$lifecyclePath = Join-Path $PSScriptRoot 'ecr-lifecycle-untagged.json'
$env:AWS_PAGER = ''

function Invoke-LabEcrAws {
    param([Parameter(Mandatory)][string[]]$Arguments,[object]$InputObject,[string]$RegionOverride=$region)
    $requestFile=$null
    try {
        $callArgs=@($Arguments)+@('--profile',$profile,'--region',$RegionOverride,'--output','json','--no-cli-pager')
        if ($null -ne $InputObject) {
            $requestFile=[IO.Path]::GetTempFileName()
            [IO.File]::WriteAllText($requestFile,($InputObject | ConvertTo-Json -Depth 40),[Text.UTF8Encoding]::new($false))
            $callArgs+=@('--cli-input-json',"file://$requestFile")
        }
        $raw=& aws @callArgs
        if ($LASTEXITCODE -ne 0) { throw "AWS CLI failed: $($Arguments -join ' ')" }
        $result=if ($raw) { ($raw -join "`n") | ConvertFrom-Json -AsHashtable } else { $null }
        $record=@{At=[DateTime]::UtcNow.ToString('o');Arguments=$Arguments;Region=$RegionOverride;Input=$InputObject;Response=$result}
        [IO.File]::AppendAllText($journalPath,(($record | ConvertTo-Json -Depth 40 -Compress)+[Environment]::NewLine),[Text.UTF8Encoding]::new($false))
        return $result
    } finally {
        if ($requestFile) { Remove-Item -LiteralPath $requestFile }
    }
}

function Save-LabEcrInventory {
    [IO.File]::WriteAllText($inventoryPath,($inventory | ConvertTo-Json -Depth 40),[Text.UTF8Encoding]::new($false))
}

$identity=Invoke-LabEcrAws -Arguments @('sts','get-caller-identity')
if ($identity.Account -ne $accountId -or $identity.Arn -match ':root$') { throw 'Unexpected account/root identity' }
$freePlan=Invoke-LabEcrAws -RegionOverride $billingRegion -Arguments @('freetier','get-account-plan-state')
if ($freePlan.accountId -ne $accountId -or $freePlan.accountPlanType -ne 'FREE' -or $freePlan.accountPlanStatus -ne 'ACTIVE') { throw 'Active Free plan required' }
if ($freePlan.accountPlanRemainingCredits.unit -ne 'USD' -or $freePlan.accountPlanRemainingCredits.amount -le 0) { throw 'Positive USD credits required' }
if (-not $freePlan.accountPlanExpirationDate -or [DateTimeOffset]::Parse($freePlan.accountPlanExpirationDate) -le [DateTimeOffset]::UtcNow) { throw 'Free plan expired' }
$budgetResponse=Invoke-LabEcrAws -RegionOverride $billingRegion -Arguments @('budgets','describe-budget','--account-id',$accountId,'--budget-name',$budgetName)
$budget=$budgetResponse.Budget
if ($budget.BudgetLimit.Unit -ne 'USD' -or [decimal]$budget.BudgetLimit.Amount -ne 30 -or $budget.CostTypes.IncludeCredit -ne $false -or $budget.CostTypes.IncludeRefund -ne $false) { throw 'Expected pre-credit 30 USD budget' }
if ($null -eq $budget.CalculatedSpend.ActualSpend.Amount -or [decimal]$budget.CalculatedSpend.ActualSpend.Amount -ge 30) { throw 'Monthly spend unavailable or budget exhausted' }
$scanning=Invoke-LabEcrAws -Arguments @('ecr','get-registry-scanning-configuration')
if ($scanning.scanningConfiguration.scanType -ne 'BASIC' -or @($scanning.scanningConfiguration.rules).Count -ne 0) { throw 'Registry scanning changed; review before proceeding' }
$lifecycleText=Get-Content -Raw -Encoding utf8 $lifecyclePath
$lifecycle=$lifecycleText | ConvertFrom-Json -AsHashtable
if ($lifecycle.rules.Count -ne 1 -or $lifecycle.rules[0].rulePriority -ne 1 -or $lifecycle.rules[0].selection.tagStatus -ne 'untagged' -or $lifecycle.rules[0].selection.countType -ne 'sinceImagePushed' -or $lifecycle.rules[0].selection.countUnit -ne 'days' -or $lifecycle.rules[0].selection.countNumber -ne 14 -or $lifecycle.rules[0].action.type -ne 'expire') { throw 'Unexpected lifecycle; do not change tagged release retention' }

if ($Step -eq 'Bootstrap') {
    if (Test-Path -LiteralPath $inventoryPath) { throw 'ECR inventory exists; use Verify or recover from journal instead of creating again' }
    $existing=Invoke-LabEcrAws -Arguments @('ecr','describe-repositories')
    if (@($existing.repositories | Where-Object { $_.repositoryName -in $repoNames }).Count -gt 0) { throw 'A target repository exists; inspect/recover instead of creating duplicates' }
    $inventory=@{
        AccountId=$accountId;Region=$region;Profile=$profile;IdentityArn=$identity.Arn
        RecordedAt=[DateTime]::UtcNow.ToString('o');Status='provisioning';Repositories=@()
        FreePlanState=$freePlan;BudgetName=$budgetName;ActualMonthlySpendUsd=$budget.CalculatedSpend.ActualSpend.Amount
        ApprovedScope='three empty ECR repositories only; no image push/compute'
        EstimatedImageStorageGbAtBootstrap=0;ScanMode='BASIC/manual';RegistryScanning=$scanning
        TaggedReleaseRetention='pending release manifests and approved cleanup'
    }
    Save-LabEcrInventory
    foreach ($repoName in $repoNames) {
        $create=Invoke-LabEcrAws -Arguments @('ecr','create-repository') -InputObject @{
            registryId=$accountId;repositoryName=$repoName;imageTagMutability='IMMUTABLE'
            encryptionConfiguration=@{encryptionType='AES256'}
            imageScanningConfiguration=@{scanOnPush=$false}
            tags=@(
                @{Key='Name';Value=($repoName -replace '/','-')},
                @{Key='Project';Value='auction'},@{Key='Environment';Value='lab'},
                @{Key='ManagedBy';Value='aws-cli'},@{Key='Owner';Value='s003-owner-console'}
            )
        }
        $inventory.Repositories+=@{Name=$repoName;Arn=$create.repository.repositoryArn;Uri=$create.repository.repositoryUri;LifecycleApplied=$false;Verification='pending'}
        Save-LabEcrInventory
        Write-Output "Created $repoName : $($create.repository.repositoryUri)"
        $images=Invoke-LabEcrAws -Arguments @('ecr','describe-images','--registry-id',$accountId,'--repository-name',$repoName)
        if (@($images.imageDetails).Count -ne 0) { throw 'Unexpected image appeared; do not apply lifecycle automatically' }
        $null=Invoke-LabEcrAws -Arguments @('ecr','put-lifecycle-policy') -InputObject @{registryId=$accountId;repositoryName=$repoName;lifecyclePolicyText=$lifecycleText}
        $inventory.Repositories[-1].LifecycleApplied=$true
        Save-LabEcrInventory
    }
}

if (-not (Test-Path -LiteralPath $inventoryPath)) { throw 'ECR inventory missing' }
$inventory=Get-Content -Raw -Encoding utf8 $inventoryPath | ConvertFrom-Json -AsHashtable
if ($inventory.AccountId -ne $accountId -or $inventory.Region -ne $region -or $inventory.Repositories.Count -ne 3) { throw 'Inventory scope/incomplete bootstrap; recover from journal' }
$evidence=@{Identity=$identity;FreePlan=$freePlan;Budget=$budgetResponse;RegistryScanning=$scanning;Repositories=@()}
foreach ($repoName in $repoNames) {
    $repoResponse=Invoke-LabEcrAws -Arguments @('ecr','describe-repositories','--registry-id',$accountId,'--repository-names',$repoName)
    if (@($repoResponse.repositories).Count -ne 1) { throw "Missing repository: $repoName" }
    $repo=$repoResponse.repositories[0]
    # AWS omits optional exclusion filters for plain IMMUTABLE; @($null).Count is 1.
    if ($repo.repositoryArn -ne "arn:aws:ecr:${region}:${accountId}:repository/$repoName" -or $repo.imageTagMutability -ne 'IMMUTABLE' -or ($null -ne $repo.imageTagMutabilityExclusionFilters -and @($repo.imageTagMutabilityExclusionFilters).Count -gt 0) -or $repo.encryptionConfiguration.encryptionType -ne 'AES256') { throw "Repository configuration mismatch: $repoName" }
    if ($repo.imageScanningConfiguration.scanOnPush -eq $true) { throw 'Unexpected scan-on-push setting' }
    $tagResponse=Invoke-LabEcrAws -Arguments @('ecr','list-tags-for-resource','--resource-arn',$repo.repositoryArn)
    $tagMap=@{};foreach ($tag in $tagResponse.tags) { $tagMap[$tag.Key]=$tag.Value }
    if ($tagMap.Project -ne 'auction' -or $tagMap.Environment -ne 'lab' -or $tagMap.ManagedBy -ne 'aws-cli' -or $tagMap.Owner -ne 's003-owner-console' -or $tagMap.Name -ne ($repoName -replace '/','-')) { throw "Repository tags mismatch: $repoName" }
    $policy=Invoke-LabEcrAws -Arguments @('ecr','get-lifecycle-policy','--registry-id',$accountId,'--repository-name',$repoName)
    $actualPolicy=$policy.lifecyclePolicyText | ConvertFrom-Json -AsHashtable
    if ($actualPolicy.rules.Count -ne 1 -or $actualPolicy.rules[0].rulePriority -ne 1 -or $actualPolicy.rules[0].selection.tagStatus -ne 'untagged' -or $actualPolicy.rules[0].selection.countType -ne 'sinceImagePushed' -or $actualPolicy.rules[0].selection.countUnit -ne 'days' -or $actualPolicy.rules[0].selection.countNumber -ne 14 -or $actualPolicy.rules[0].action.type -ne 'expire') { throw "Lifecycle read-back mismatch: $repoName" }
    $images=Invoke-LabEcrAws -Arguments @('ecr','describe-images','--registry-id',$accountId,'--repository-name',$repoName)
    if (@($images.imageDetails).Count -ne 0) { throw "Expected an empty bootstrap repository: $repoName" }
    $evidence.Repositories+=@{Repository=$repo;Tags=$tagResponse.tags;Lifecycle=$actualPolicy;ImageCount=0}
    $entry=@($inventory.Repositories | Where-Object { $_.Name -eq $repoName })
    if ($entry.Count -ne 1 -or $entry[0].Arn -ne $repo.repositoryArn -or $entry[0].Uri -ne $repo.repositoryUri) { throw 'Inventory ARN/URI mismatch' }
    $entry[0].Verification='passed';$entry[0].ImageCount=0
    Write-Output "PASS $repoName : IMMUTABLE / AES256 / expected tags / untagged-only 14d lifecycle / zero images"
}
$inventory.Status='empty-repositories-verified'
$inventory.VerifiedAt=[DateTime]::UtcNow.ToString('o')
$inventory.Evidence='task2-ecr-readback.json'
[IO.File]::WriteAllText((Join-Path $localEvidenceRoot 'task2-ecr-readback.json'),($evidence | ConvertTo-Json -Depth 40),[Text.UTF8Encoding]::new($false))
Save-LabEcrInventory
$inventory | ConvertTo-Json -Depth 30
