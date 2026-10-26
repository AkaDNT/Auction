#requires -Version 7.0
param(
    [ValidateSet('InspectBudget','UpdateBudget','Network','Verify')]
    [string]$Step = 'InspectBudget'
)

$ErrorActionPreference = 'Stop'
$profile = 'auction-lab'
$region = 'ap-southeast-1'
$billingRegion = 'us-east-1'
$accountId = '955075461109'
$budgetName = 'S003-Dev-Monthly-USD30'
$ownerTag = 's003-owner-console'
$prefix = 'auction-lab'
$environmentName = 'lab'
$vpcCidr = '10.42.0.0/16'
$azA = 'ap-southeast-1a'
$azB = 'ap-southeast-1b'
$labMode = 'A'
$accessMode = 'closed'
$enableAlb = $false
$enableManagedRedis = $true
$env:AWS_PAGER = ''
$localEvidenceRoot = Join-Path (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path '.local-infra/task1'
$null = New-Item -ItemType Directory -Force -Path $localEvidenceRoot
$inventoryPath = Join-Path $localEvidenceRoot 'lab-network-inventory.json'
$journalPath = Join-Path $localEvidenceRoot 'task1-execution-journal.jsonl'
$planPath = Join-Path $PSScriptRoot '../../.local-docs/plans/2026-10-24-task-1-account-networking.md'

function Invoke-AuctionAws {
    param([Parameter(Mandatory)][string[]]$Arguments, [object]$InputObject, [string]$RegionOverride = $region)
    $requestFile = $null
    try {
        $callArgs = @($Arguments) + @('--profile',$profile,'--region',$RegionOverride,'--output','json','--no-cli-pager')
        if ($null -ne $InputObject) {
            $requestFile = [IO.Path]::GetTempFileName()
            [IO.File]::WriteAllText($requestFile, ($InputObject | ConvertTo-Json -Depth 40), [Text.UTF8Encoding]::new($false))
            $callArgs += @('--cli-input-json', "file://$requestFile")
        }
        $response = & aws @callArgs
        if ($LASTEXITCODE -ne 0) { throw "AWS CLI failed: $($Arguments -join ' ')" }
        $parsed = if ($response) { ($response -join "`n") | ConvertFrom-Json -AsHashtable } else { $null }
        $record = @{At=[DateTime]::UtcNow.ToString('o');Arguments=$Arguments;Region=$RegionOverride;Input=$InputObject;Response=$parsed}
        [IO.File]::AppendAllText($journalPath, (($record | ConvertTo-Json -Depth 40 -Compress) + [Environment]::NewLine), [Text.UTF8Encoding]::new($false))
        return $parsed
    } finally {
        if ($requestFile) { Remove-Item -LiteralPath $requestFile }
    }
}

$identity = Invoke-AuctionAws -Arguments @('sts','get-caller-identity')
if ($identity.Account -ne $accountId -or $identity.Arn -match ':root$') { throw 'Unexpected AWS identity' }
$planState = Invoke-AuctionAws -RegionOverride $billingRegion -Arguments @('freetier','get-account-plan-state')
if ($planState.accountId -ne $accountId -or $planState.accountPlanType -ne 'FREE' -or $planState.accountPlanStatus -ne 'ACTIVE') { throw 'Active Free plan required' }
if ($planState.accountPlanRemainingCredits.unit -ne 'USD' -or $planState.accountPlanRemainingCredits.amount -le 0) { throw 'Positive USD credit balance required' }
if ([DateTimeOffset]::Parse($planState.accountPlanExpirationDate) -le [DateTimeOffset]::UtcNow) { throw 'Free plan expired' }

if ($Step -in @('InspectBudget','UpdateBudget')) {
    $budgetResponse = Invoke-AuctionAws -RegionOverride $billingRegion -Arguments @('budgets','describe-budget','--account-id',$accountId,'--budget-name',$budgetName)
    $budget = $budgetResponse.Budget
    if ($budget.BudgetType -ne 'COST' -or $budget.TimeUnit -ne 'MONTHLY' -or $budget.BudgetLimit.Unit -ne 'USD' -or [decimal]$budget.BudgetLimit.Amount -ne 30) { throw 'Unexpected existing budget configuration' }
    if ($Step -eq 'UpdateBudget') {
        # Preserve the budget identity, limit and period; notifications/subscribers are separate APIs.
        # Metrics/FilterExpression must not be mixed with CostTypes/CostFilters.
        $newBudget = @{
            BudgetName=$budget.BudgetName;BudgetLimit=$budget.BudgetLimit
            TimeUnit=$budget.TimeUnit;BudgetType=$budget.BudgetType;TimePeriod=$budget.TimePeriod
            CostTypes=@{IncludeCredit=$false;IncludeRefund=$false;UseBlended=$false;UseAmortized=$false}
        }
        [IO.File]::WriteAllText((Join-Path $localEvidenceRoot 'task1-budget-before.json'), ($budgetResponse | ConvertTo-Json -Depth 30), [Text.UTF8Encoding]::new($false))
        $null = Invoke-AuctionAws -RegionOverride $billingRegion -Arguments @('budgets','update-budget') -InputObject @{AccountId=$accountId;NewBudget=$newBudget}
        $budgetResponse = Invoke-AuctionAws -RegionOverride $billingRegion -Arguments @('budgets','describe-budget','--account-id',$accountId,'--budget-name',$budgetName)
        [IO.File]::WriteAllText((Join-Path $localEvidenceRoot 'task1-budget-after.json'), ($budgetResponse | ConvertTo-Json -Depth 30), [Text.UTF8Encoding]::new($false))
    }
    $notifications = Invoke-AuctionAws -RegionOverride $billingRegion -Arguments @('budgets','describe-notifications-for-budget','--account-id',$accountId,'--budget-name',$budgetName)
    $subscriberChecks = @()
    foreach ($notification in $notifications.Notifications) {
        $requestNotification = @{}
        foreach ($key in @('NotificationType','ComparisonOperator','Threshold','ThresholdType')) { $requestNotification[$key] = $notification[$key] }
        $subscribers = Invoke-AuctionAws -RegionOverride $billingRegion -Arguments @('budgets','describe-subscribers-for-notification') -InputObject @{
            AccountId=$accountId;BudgetName=$budgetName;Notification=$requestNotification
        }
        if (@($subscribers.Subscribers).Count -eq 0) { throw 'Budget notification has no subscribers' }
        $subscriberChecks += @{Type=$notification.NotificationType;Threshold=$notification.Threshold;ThresholdType=$notification.ThresholdType;SubscriberCount=@($subscribers.Subscribers).Count}
    }
    @{Budget=$budgetResponse.Budget;Notifications=$subscriberChecks} | ConvertTo-Json -Depth 30
    exit
}

if ($Step -eq 'Network') {
    if (Test-Path -LiteralPath $inventoryPath) { throw 'Inventory already exists; verify it instead of rerunning create blocks' }
    $vpcs = Invoke-AuctionAws -Arguments @('ec2','describe-vpcs')
    if (@($vpcs.Vpcs | Where-Object { $_.CidrBlock -eq $vpcCidr -or @($_.Tags | Where-Object { $_.Key -eq 'Project' -and $_.Value -eq 'auction' }).Count -gt 0 }).Count -gt 0) {
        throw 'Existing matching VPC found; recover IDs from journal and describe before continuing'
    }
    $doc = Get-Content -Raw -Encoding utf8 $planPath
    $firstBlock = [regex]::Match($doc, '(?ms)^```powershell\r?\n(.*?)^```').Groups[1].Value
    $tokens=$null; $parseErrors=$null
    $ast=[System.Management.Automation.Language.Parser]::ParseInput($firstBlock,[ref]$tokens,[ref]$parseErrors)
    if ($parseErrors.Count) { throw 'Runbook parse error' }
    $tagFunction=$ast.FindAll({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-AuctionTags'},$true)
    if ($tagFunction.Count -ne 1) { throw 'Missing unique runbook tag helper' }
    . ([scriptblock]::Create($tagFunction[0].Extent.Text))
    foreach ($section in @('C','D','E')) {
        $block=[regex]::Match($doc, ('(?ms)^### 9'+$section+'\..*?^```powershell\r?\n(.*?)^```'))
        if (-not $block.Success) { throw "Missing runbook section $section" }
        . ([scriptblock]::Create($block.Groups[1].Value))
        Write-Output "Completed network block 9$section; resource responses saved to journal"
    }
    $inventory = @{
        AccountId=$accountId;IdentityArn=$identity.Arn;Region=$region;BillingRegion=$billingRegion
        Profile=$profile;Prefix=$prefix;Environment='lab';EnvironmentType='ephemeral-lab';Owner=$ownerTag
        VpcId=$vpcId;VpcCidr=$vpcCidr;InternetGatewayId=$igwId
        AvailabilityZones=@($azA,$azB);SubnetZoneIds=$subnetZoneIds;SubnetIds=$subnets
        RouteTableIds=$routes;RouteAssociationIds=$associations;SecurityGroupIds=$groups
        NatMode='none';EcsNetworkingMode='public-subnet';AssignPublicIp='ENABLED'
        LabMode=$labMode;AccessMode=$accessMode;AlbEnabled=$false;RedisDeploymentMode='managed'
        BudgetName=$budgetName;BudgetUsd='30';BudgetEvidence='task1-budget-after.json'
        FreePlanVerifiedAt=[DateTime]::UtcNow.ToString('o');FreePlanState=$planState
        EstimatedSessionCostUsd=$null;ApprovedSessionEnd=$null;WorkloadResourcesCreated=$false
        CleanupStatus='network-only; workload not created';RuntimeVerification='pending'
        ConfigurationVerification='pending';RecordedAt=[DateTime]::UtcNow.ToString('o')
    }
    [IO.File]::WriteAllText($inventoryPath, ($inventory | ConvertTo-Json -Depth 30), [Text.UTF8Encoding]::new($false))
    Write-Output "Saved inventory: $inventoryPath"
    exit
}

if (-not (Test-Path -LiteralPath $inventoryPath)) { throw 'No inventory to verify' }
$inventory = Get-Content -Raw -Encoding utf8 $inventoryPath | ConvertFrom-Json -AsHashtable
if ($inventory.AccountId -ne $accountId -or $inventory.Region -ne $region) { throw 'Inventory scope mismatch' }
$vpcId=$inventory.VpcId
$checks=@{}
foreach ($entry in @(
    @{Key='Vpc';Arguments=@('ec2','describe-vpcs','--vpc-ids',$vpcId)},
    @{Key='Subnets';Arguments=@('ec2','describe-subnets','--filters',"Name=vpc-id,Values=$vpcId")},
    @{Key='Routes';Arguments=@('ec2','describe-route-tables','--filters',"Name=vpc-id,Values=$vpcId")},
    @{Key='Groups';Arguments=@('ec2','describe-security-groups','--filters',"Name=vpc-id,Values=$vpcId")},
    @{Key='Igw';Arguments=@('ec2','describe-internet-gateways','--filters',"Name=attachment.vpc-id,Values=$vpcId")},
    @{Key='Nacl';Arguments=@('ec2','describe-network-acls','--filters',"Name=vpc-id,Values=$vpcId")},
    @{Key='Nat';Arguments=@('ec2','describe-nat-gateways','--filter',"Name=vpc-id,Values=$vpcId")},
    @{Key='Endpoints';Arguments=@('ec2','describe-vpc-endpoints','--filters',"Name=vpc-id,Values=$vpcId")},
    @{Key='Addresses';Arguments=@('ec2','describe-addresses','--filters','Name=tag:Project,Values=auction','Name=tag:Environment,Values=lab')},
    @{Key='Eni';Arguments=@('ec2','describe-network-interfaces','--filters',"Name=vpc-id,Values=$vpcId")},
    @{Key='DnsSupport';Arguments=@('ec2','describe-vpc-attribute','--vpc-id',$vpcId,'--attribute','enableDnsSupport')},
    @{Key='DnsHostnames';Arguments=@('ec2','describe-vpc-attribute','--vpc-id',$vpcId,'--attribute','enableDnsHostnames')}
)) { $checks[$entry.Key]=Invoke-AuctionAws -Arguments $entry.Arguments }
[IO.File]::WriteAllText((Join-Path $localEvidenceRoot 'task1-network-readback.json'), ($checks | ConvertTo-Json -Depth 40), [Text.UTF8Encoding]::new($false))
if ($checks.Vpc.Vpcs.Count -ne 1 -or $checks.Vpc.Vpcs[0].CidrBlock -ne $vpcCidr -or $checks.Vpc.Vpcs[0].State -ne 'available') { throw 'VPC read-back mismatch' }
if (-not $checks.DnsSupport.EnableDnsSupport.Value -or -not $checks.DnsHostnames.EnableDnsHostnames.Value) { throw 'VPC DNS disabled' }
if (@($checks.Subnets.Subnets).Count -ne 4) { throw 'Expected exactly four subnets' }
$expectedCidrs=@{'public-a'='10.42.0.0/24';'public-b'='10.42.1.0/24';'data-a'='10.42.20.0/24';'data-b'='10.42.21.0/24'}
foreach ($key in $expectedCidrs.Keys) {
    $subnet=@($checks.Subnets.Subnets | Where-Object { $_.SubnetId -eq $inventory.SubnetIds[$key] })
    $expectedAz=if ($key.EndsWith('-a')) {$azA} else {$azB}
    if ($subnet.Count -ne 1 -or $subnet[0].CidrBlock -ne $expectedCidrs[$key] -or $subnet[0].MapPublicIpOnLaunch -or $subnet[0].AvailabilityZone -ne $expectedAz) { throw "Subnet mismatch: $key" }
}
if (@($checks.Routes.RouteTables).Count -ne 3) { throw 'Expected two custom route tables plus the VPC main table' }
foreach ($key in @('public','data')) {
    $table=@($checks.Routes.RouteTables | Where-Object { $_.RouteTableId -eq $inventory.RouteTableIds[$key] })
    if ($table.Count -ne 1) { throw "Missing route table: $key" }
    $defaultRoutes=@($table[0].Routes | Where-Object { $_.DestinationCidrBlock -eq '0.0.0.0/0' })
    if ($key -eq 'public') {
        if ($defaultRoutes.Count -ne 1 -or $defaultRoutes[0].GatewayId -ne $inventory.InternetGatewayId -or $defaultRoutes[0].State -ne 'active') { throw 'Public default route mismatch' }
    } elseif ($defaultRoutes.Count -ne 0) { throw 'Data subnets have internet default route' }
    foreach ($subnetKey in @("$key-a","$key-b")) {
        $matches=@($table[0].Associations | Where-Object { $_.SubnetId -eq $inventory.SubnetIds[$subnetKey] -and $_.RouteTableAssociationId -eq $inventory.RouteAssociationIds[$subnetKey] })
        if ($matches.Count -ne 1 -or $matches[0].AssociationState.State -ne 'associated') { throw "Association mismatch: $subnetKey" }
    }
}
$main=@($checks.Routes.RouteTables | Where-Object { @($_.Associations | Where-Object { $_.Main }).Count -gt 0 })
if ($main.Count -ne 1 -or @($main[0].Routes | Where-Object { $_.GatewayId -ne 'local' }).Count -gt 0) { throw 'Main table must remain local-only' }
if ($checks.Igw.InternetGateways.Count -ne 1 -or $checks.Igw.InternetGateways[0].InternetGatewayId -ne $inventory.InternetGatewayId -or @($checks.Igw.InternetGateways[0].Attachments | Where-Object { $_.VpcId -eq $vpcId -and $_.State -eq 'available' }).Count -ne 1) { throw 'IGW attachment mismatch' }
foreach ($entry in @(@{Key='Nat';List='NatGateways'},@{Key='Endpoints';List='VpcEndpoints'},@{Key='Addresses';List='Addresses'},@{Key='Eni';List='NetworkInterfaces'})) {
    if (@($checks[$entry.Key][$entry.List]).Count -ne 0) { throw "Unexpected resources: $($entry.Key)" }
}
function Get-CanonicalRules {
    param([object[]]$Permissions)
    foreach ($permission in $Permissions) {
        if ($permission.IpProtocol -ne 'tcp' -or $permission.FromPort -ne $permission.ToPort) { throw 'Unexpected network protocol or port range' }
        if (@($permission.Ipv6Ranges).Count -gt 0 -or @($permission.PrefixListIds).Count -gt 0) { throw 'Unexpected IPv6 or prefix-list rule' }
        foreach ($range in $permission.IpRanges) { "$($permission.FromPort)|cidr|$($range.CidrIp)" }
        foreach ($peer in $permission.UserIdGroupPairs) { "$($permission.FromPort)|sg|$($peer.GroupId)" }
    }
}
if ($inventory.SecurityGroupIds.Count -ne 6) { throw 'Expected six custom SGs in Mode A/closed' }
foreach ($key in $inventory.SecurityGroupIds.Keys) {
    $group=@($checks.Groups.SecurityGroups | Where-Object { $_.GroupId -eq $inventory.SecurityGroupIds[$key] })
    if ($group.Count -ne 1 -or $group[0].GroupName -ne "$prefix-sg-$key") { throw "SG mismatch: $key" }
    $expectedIngress=@(); $expectedEgress=@()
    if ($key -in @('web','api','worker','migrate')) { $expectedEgress+='443|cidr|0.0.0.0/0' }
    if ($key -in @('api','worker','migrate')) { $expectedEgress+="5432|sg|$($inventory.SecurityGroupIds.db)" }
    if ($key -in @('api','worker')) { $expectedEgress+="6379|sg|$($inventory.SecurityGroupIds.redis)" }
    if ($key -eq 'db') { foreach ($peer in @('api','worker','migrate')) { $expectedIngress+="5432|sg|$($inventory.SecurityGroupIds[$peer])" } }
    if ($key -eq 'redis') { foreach ($peer in @('api','worker')) { $expectedIngress+="6379|sg|$($inventory.SecurityGroupIds[$peer])" } }
    $actualIngress=@(Get-CanonicalRules -Permissions $group[0].IpPermissions | Sort-Object)
    $actualEgress=@(Get-CanonicalRules -Permissions $group[0].IpPermissionsEgress | Sort-Object)
    if (($actualIngress -join ',') -ne (($expectedIngress | Sort-Object) -join ',') -or ($actualEgress -join ',') -ne (($expectedEgress | Sort-Object) -join ',')) { throw "SG rules mismatch: $key" }
    $tags=@{}; foreach ($tag in $group[0].Tags) { $tags[$tag.Key]=$tag.Value }
    if ($tags.Project -ne 'auction' -or $tags.Environment -ne 'lab' -or $tags.ManagedBy -ne 'aws-cli' -or $tags.Owner -ne $ownerTag) { throw "SG tags mismatch: $key" }
}
$inventory.ConfigurationVerification='passed'
$inventory.ConfigurationVerifiedAt=[DateTime]::UtcNow.ToString('o')
$inventory.NetworkEvidence='task1-network-readback.json'
[IO.File]::WriteAllText($inventoryPath, ($inventory | ConvertTo-Json -Depth 30), [Text.UTF8Encoding]::new($false))
Write-Output 'PASS VPC/DNS, four subnet CIDRs/AZs/public-IP flags, public/data/main routes and associations, IGW, exact SG rules/tags, no NAT/EIP/endpoints/task ENIs'
@{VpcId=$vpcId;SubnetCount=@($checks.Subnets.Subnets).Count;RouteTableCount=@($checks.Routes.RouteTables).Count;SecurityGroupCount=@($checks.Groups.SecurityGroups).Count;NatCount=@($checks.Nat.NatGateways).Count;EndpointCount=@($checks.Endpoints.VpcEndpoints).Count;ElasticIpCount=@($checks.Addresses.Addresses).Count;EniCount=@($checks.Eni.NetworkInterfaces).Count;DnsSupport=$checks.DnsSupport.EnableDnsSupport.Value;DnsHostnames=$checks.DnsHostnames.EnableDnsHostnames.Value} | ConvertTo-Json
