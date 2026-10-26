#requires -Version 7.0
param(
    [ValidateSet('Bootstrap','Verify')]
    [string]$Step = 'Verify'
)

$ErrorActionPreference = 'Stop'
$profile = 'auction-lab'
$accountId = '955075461109'
$region = 'ap-southeast-1'
$iamRegion = 'us-east-1'
$budgetName = 'S003-Dev-Monthly-USD30'
$providerArn = "arn:aws:iam::$accountId`:oidc-provider/gitlab.com"
$roleName = 'auction-lab-ecr-publisher'
$roleArn = "arn:aws:iam::$accountId`:role/$roleName"
$policyName = 'AuctionLabEcrPublish'
$providerPath = Join-Path $PSScriptRoot 'gitlab-oidc-provider.json'
$trustPath = Join-Path $PSScriptRoot 'gitlab-publisher-trust.json'
$permissionsPath = Join-Path $PSScriptRoot 'gitlab-publisher-permissions.json'
$localEvidenceRoot = Join-Path (Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path '.local-infra/task3'
$null = New-Item -ItemType Directory -Force -Path $localEvidenceRoot
$inventoryPath = Join-Path $localEvidenceRoot 'lab-oidc-inventory.json'
$readbackPath = Join-Path $localEvidenceRoot 'task3-oidc-readback.json'
$journalPath = Join-Path $localEvidenceRoot 'task3-oidc-execution-journal.jsonl'
$env:AWS_PAGER = ''

function Invoke-LabOidcAws {
    param(
        [Parameter(Mandatory)][string[]]$Arguments,
        [object]$InputObject,
        [string]$RegionOverride = $iamRegion
    )
    $requestFile = $null
    try {
        $callArgs = @($Arguments) + @('--profile',$profile,'--region',$RegionOverride,'--output','json','--no-cli-pager')
        if ($null -ne $InputObject) {
            $requestFile = [IO.Path]::GetTempFileName()
            [IO.File]::WriteAllText($requestFile,($InputObject | ConvertTo-Json -Depth 40),[Text.UTF8Encoding]::new($false))
            $callArgs += @('--cli-input-json',"file://$requestFile")
        }
        $raw = & aws @callArgs 2>&1
        if ($LASTEXITCODE -ne 0) { throw (($raw | Out-String).Trim()) }
        $result = if ($raw) { ($raw -join "`n") | ConvertFrom-Json -AsHashtable } else { $null }
        $record = @{At=[DateTime]::UtcNow.ToString('o');Arguments=$Arguments;Region=$RegionOverride;Input=$InputObject;Response=$result}
        [IO.File]::AppendAllText($journalPath,(($record | ConvertTo-Json -Depth 40 -Compress)+[Environment]::NewLine),[Text.UTF8Encoding]::new($false))
        return $result
    } finally {
        if ($requestFile) { Remove-Item -LiteralPath $requestFile }
    }
}

function Get-LabPublisherRole {
    try { return Invoke-LabOidcAws -Arguments @('iam','get-role','--role-name',$roleName) }
    catch {
        if ($_.Exception.Message -match 'NoSuchEntity') { return $null }
        throw
    }
}

function Save-LabOidcInventory {
    [IO.File]::WriteAllText($inventoryPath,($inventory | ConvertTo-Json -Depth 40),[Text.UTF8Encoding]::new($false))
}

function ConvertTo-TagMap([object[]]$Tags) {
    $map = @{}
    foreach ($tag in @($Tags)) { $map[$tag.Key] = $tag.Value }
    return $map
}

function Assert-LabTags([object[]]$Tags,[string]$ExpectedName) {
    $map = ConvertTo-TagMap $Tags
    if ($map.Name -ne $ExpectedName -or $map.Project -ne 'auction' -or $map.Environment -ne 'lab' -or $map.ManagedBy -ne 'aws-cli' -or $map.Owner -ne 's003-owner-console') {
        throw "Tag mismatch for $ExpectedName"
    }
}

$providerInput = Get-Content -Raw -Encoding utf8 $providerPath | ConvertFrom-Json -AsHashtable
$trust = Get-Content -Raw -Encoding utf8 $trustPath | ConvertFrom-Json -AsHashtable
$permissions = Get-Content -Raw -Encoding utf8 $permissionsPath | ConvertFrom-Json -AsHashtable
$identity = Invoke-LabOidcAws -RegionOverride $region -Arguments @('sts','get-caller-identity')
if ($identity.Account -ne $accountId -or $identity.Arn -match ':root$') { throw 'Unexpected account/root identity' }
$freePlan = Invoke-LabOidcAws -Arguments @('freetier','get-account-plan-state')
if ($freePlan.accountId -ne $accountId -or $freePlan.accountPlanType -ne 'FREE' -or $freePlan.accountPlanStatus -ne 'ACTIVE') { throw 'Active Free plan required' }
$budgetResponse = Invoke-LabOidcAws -Arguments @('budgets','describe-budget','--account-id',$accountId,'--budget-name',$budgetName)
$budget = $budgetResponse.Budget
if ($budget.BudgetLimit.Unit -ne 'USD' -or [decimal]$budget.BudgetLimit.Amount -ne 30 -or $budget.CostTypes.IncludeCredit -ne $false -or $budget.CostTypes.IncludeRefund -ne $false) { throw 'Expected pre-credit 30 USD budget' }
if ($null -eq $budget.CalculatedSpend.ActualSpend.Amount -or [decimal]$budget.CalculatedSpend.ActualSpend.Amount -ge 30) { throw 'Monthly spend unavailable or budget exhausted' }

$providers = Invoke-LabOidcAws -Arguments @('iam','list-open-id-connect-providers')
$targetProviders = @($providers.OpenIDConnectProviderList | Where-Object Arn -eq $providerArn)
$existingRole = Get-LabPublisherRole

if ($Step -eq 'Bootstrap') {
    if (Test-Path -LiteralPath $inventoryPath) { throw 'OIDC inventory exists; use Verify or recover from journal instead of creating again' }
    if ($targetProviders.Count -gt 0) { throw 'A target OIDC provider already exists; inspect it instead of overwriting shared identity configuration' }
    if ($null -ne $existingRole) { throw 'A target publisher role already exists; inspect it instead of overwriting trust or permissions' }

    $inventory = @{
        AccountId=$accountId;Profile=$profile;IdentityArn=$identity.Arn;RecordedAt=[DateTime]::UtcNow.ToString('o')
        Status='provisioning';ProviderArn=$null;PublisherRoleArn=$null;InlinePolicy=$null
        ApprovedScope='GitLab protected main OIDC identity and ECR publisher only; no ECS deploy or image push'
        FreePlanState=$freePlan;BudgetName=$budgetName;ActualMonthlySpendUsd=$budget.CalculatedSpend.ActualSpend.Amount
    }
    Save-LabOidcInventory

    $createdProvider = Invoke-LabOidcAws -Arguments @('iam','create-open-id-connect-provider') -InputObject $providerInput
    if ($createdProvider.OpenIDConnectProviderArn -ne $providerArn) { throw 'Unexpected provider ARN returned by AWS' }
    $inventory.ProviderArn = $createdProvider.OpenIDConnectProviderArn
    Save-LabOidcInventory

    $roleInput = @{
        RoleName=$roleName
        AssumeRolePolicyDocument=($trust | ConvertTo-Json -Depth 40 -Compress)
        Description='GitLab protected main publisher for Auction lab ECR repositories'
        MaxSessionDuration=3600
        Tags=@(
            @{Key='Name';Value=$roleName},@{Key='Project';Value='auction'},@{Key='Environment';Value='lab'},
            @{Key='ManagedBy';Value='aws-cli'},@{Key='Owner';Value='s003-owner-console'}
        )
    }
    $createdRole = Invoke-LabOidcAws -Arguments @('iam','create-role') -InputObject $roleInput
    if ($createdRole.Role.Arn -ne $roleArn) { throw 'Unexpected publisher role ARN returned by AWS' }
    $inventory.PublisherRoleArn = $createdRole.Role.Arn
    Save-LabOidcInventory

    $null = Invoke-LabOidcAws -Arguments @('iam','put-role-policy') -InputObject @{
        RoleName=$roleName;PolicyName=$policyName;PolicyDocument=($permissions | ConvertTo-Json -Depth 40 -Compress)
    }
    $inventory.InlinePolicy = $policyName
    Save-LabOidcInventory
}

if (-not (Test-Path -LiteralPath $inventoryPath)) { throw 'OIDC inventory missing; use Bootstrap after confirming the account is clean' }
$inventory = Get-Content -Raw -Encoding utf8 $inventoryPath | ConvertFrom-Json -AsHashtable
if ($inventory.AccountId -ne $accountId -or $inventory.ProviderArn -ne $providerArn -or $inventory.PublisherRoleArn -ne $roleArn -or $inventory.InlinePolicy -ne $policyName) { throw 'Inventory indicates an incomplete bootstrap; recover from journal' }

$provider = Invoke-LabOidcAws -Arguments @('iam','get-open-id-connect-provider','--open-id-connect-provider-arn',$providerArn)
if ($provider.Url -notin @('gitlab.com','https://gitlab.com') -or @($provider.ClientIDList).Count -ne 1 -or $provider.ClientIDList[0] -ne 'sts.amazonaws.com') { throw 'OIDC provider URL/audience mismatch' }
Assert-LabTags -Tags $provider.Tags -ExpectedName 'auction-lab-gitlab-oidc'

$roleResponse = Invoke-LabOidcAws -Arguments @('iam','get-role','--role-name',$roleName)
$role = $roleResponse.Role
if ($role.Arn -ne $roleArn -or [int]$role.MaxSessionDuration -ne 3600 -or $null -ne $role.PermissionsBoundary) { throw 'Publisher role identity/session/boundary mismatch' }
Assert-LabTags -Tags $role.Tags -ExpectedName $roleName
$trustActual = $role.AssumeRolePolicyDocument.Statement[0]
$trustConditions = $trustActual.Condition.StringEquals
if ($trustActual.Principal.Federated -ne $providerArn -or $trustActual.Action -ne 'sts:AssumeRoleWithWebIdentity' -or
    $trustConditions['gitlab.com:aud'] -ne 'sts.amazonaws.com' -or
    $trustConditions['gitlab.com:sub'] -ne 'project_path:AkaDNT/Auction:ref_type:branch:ref:main' -or
    $trustConditions['gitlab.com:project_id'] -ne '81463959' -or
    $trustConditions['gitlab.com:namespace_id'] -ne '117155107' -or
    $trustConditions['gitlab.com:ref_protected'] -ne 'true') { throw 'Publisher trust read-back mismatch' }

$inline = Invoke-LabOidcAws -Arguments @('iam','list-role-policies','--role-name',$roleName)
if (@($inline.PolicyNames).Count -ne 1 -or $inline.PolicyNames[0] -ne $policyName) { throw 'Unexpected inline role policies' }
$attached = Invoke-LabOidcAws -Arguments @('iam','list-attached-role-policies','--role-name',$roleName)
if (@($attached.AttachedPolicies).Count -ne 0) { throw 'Unexpected attached role policies' }
$policyResponse = Invoke-LabOidcAws -Arguments @('iam','get-role-policy','--role-name',$roleName,'--policy-name',$policyName)
$policyActual = $policyResponse.PolicyDocument
$publish = @($policyActual.Statement | Where-Object Sid -eq 'PublishReadAndScanOnlyThreeLabRepositories')
$login = @($policyActual.Statement | Where-Object Sid -eq 'GetSingaporeEcrLoginToken')
$expectedRepos = @('api','worker','web') | ForEach-Object { "arn:aws:ecr:${region}:${accountId}:repository/auction-lab/$_" } | Sort-Object
if ($publish.Count -ne 1 -or $login.Count -ne 1 -or $login[0].Action -ne 'ecr:GetAuthorizationToken' -or $login[0].Resource -ne '*' -or
    (Compare-Object @($publish[0].Resource | Sort-Object) $expectedRepos) -or
    @($policyActual.Statement.Action | ForEach-Object { $_ }) -match '^(iam|ecs):') { throw 'Publisher permission read-back mismatch' }

$evidence = @{Identity=$identity;FreePlan=$freePlan;Budget=$budgetResponse;Provider=$provider;Role=$role;InlinePolicies=$inline.PolicyNames;AttachedPolicies=$attached.AttachedPolicies;PublisherPolicy=$policyActual}
[IO.File]::WriteAllText($readbackPath,($evidence | ConvertTo-Json -Depth 40),[Text.UTF8Encoding]::new($false))
$inventory.Status = 'aws-oidc-publisher-verified'
$inventory.VerifiedAt = [DateTime]::UtcNow.ToString('o')
$inventory.Evidence = 'task3-oidc-readback.json'
Save-LabOidcInventory
Write-Output 'PASS GitLab OIDC provider and auction-lab-ecr-publisher role verified'
$inventory | ConvertTo-Json -Depth 30
