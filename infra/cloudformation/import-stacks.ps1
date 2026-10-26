#requires -Version 7.0
param(
    [ValidateSet('Inspect','CreateChangeSet','ExecuteApprovedChangeSet','DeleteFailedImportStack')]
    [string]$Step = 'Inspect',
    [ValidateSet('Network','Registry','Identity','All')]
    [string]$Stack = 'All',
    [string]$ApprovedChangeSetArn
)

$ErrorActionPreference = 'Stop'
$profile = 'auction-lab'
$region = 'ap-southeast-1'
$accountId = '955075461109'
$budgetName = 'S003-Dev-Monthly-USD30'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$evidenceRoot = Join-Path $repoRoot '.local-infra/cloudformation'
$null = New-Item -ItemType Directory -Force -Path $evidenceRoot
$journalPath = Join-Path $evidenceRoot 'import-execution-journal.jsonl'
$env:AWS_PAGER = ''

$definitions = [ordered]@{
    Network = @{StackName='auction-lab-network';Template=(Join-Path $PSScriptRoot 'network.yaml')}
    Registry = @{StackName='auction-lab-registry';Template=(Join-Path $PSScriptRoot 'registry.yaml')}
    Identity = @{StackName='auction-lab-identity';Template=(Join-Path $PSScriptRoot 'identity.yaml')}
}

function Invoke-LabCloudFormationAws {
    param([Parameter(Mandatory)][string[]]$Arguments,[string]$RegionOverride=$region)
    $raw = & aws @Arguments --profile $profile --region $RegionOverride --output json --no-cli-pager 2>&1
    if ($LASTEXITCODE -ne 0) { throw (($raw | Out-String).Trim()) }
    $result = if ($raw) { ($raw -join "`n") | ConvertFrom-Json -AsHashtable } else { $null }
    $record = @{At=[DateTime]::UtcNow.ToString('o');Arguments=$Arguments;Region=$RegionOverride;Response=$result}
    [IO.File]::AppendAllText($journalPath,(($record | ConvertTo-Json -Depth 50 -Compress)+[Environment]::NewLine),[Text.UTF8Encoding]::new($false))
    return $result
}

function Save-Json([string]$Path,[object]$Value) {
    [IO.File]::WriteAllText($Path,($Value | ConvertTo-Json -Depth 50),[Text.UTF8Encoding]::new($false))
}

function Get-IdentifierFields([hashtable]$Summary,[string]$ResourceType) {
    $matches = @($Summary.ResourceIdentifierSummaries | Where-Object ResourceType -eq $ResourceType)
    if ($matches.Count -ne 1) { throw "No unique identifier schema returned for $ResourceType" }
    return @($matches[0].ResourceIdentifiers | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() })
}

function Select-Identifier([hashtable]$Summary,[string]$ResourceType,[hashtable]$Candidates) {
    $result = @{}
    foreach ($field in (Get-IdentifierFields $Summary $ResourceType)) {
        if (-not $Candidates.ContainsKey($field) -or [string]::IsNullOrWhiteSpace([string]$Candidates[$field])) {
            throw "Cannot map required identifier $field for $ResourceType"
        }
        $result[$field] = [string]$Candidates[$field]
    }
    return $result
}

function New-ImportRecord([string]$LogicalId,[string]$ResourceType,[hashtable]$Candidates,[hashtable]$Summary) {
    return @{ResourceType=$ResourceType;LogicalResourceId=$LogicalId;ResourceIdentifier=(Select-Identifier $Summary $ResourceType $Candidates)}
}

function Find-EgressRuleId([object[]]$Rules,[string]$GroupId,[int]$Port,[string]$Cidr,[string]$DestinationGroupId) {
    $matches = @($Rules | Where-Object {
        $_.IsEgress -eq $true -and $_.GroupId -eq $GroupId -and $_.IpProtocol -eq 'tcp' -and
        [int]$_.FromPort -eq $Port -and [int]$_.ToPort -eq $Port -and
        (($Cidr -and $_.CidrIpv4 -eq $Cidr) -or ($DestinationGroupId -and $_.ReferencedGroupInfo.GroupId -eq $DestinationGroupId))
    })
    if ($matches.Count -ne 1) { throw "Expected one egress rule for $GroupId port $Port" }
    return $matches[0].SecurityGroupRuleId
}

function New-NetworkImport([hashtable]$Summary) {
    $inventory = Get-Content -Raw -Encoding utf8 (Join-Path $repoRoot '.local-infra/task1/lab-network-inventory.json') | ConvertFrom-Json -AsHashtable
    $rulesResponse = Invoke-LabCloudFormationAws -Arguments @('ec2','describe-security-group-rules','--filters',"Name=group-id,Values=$($inventory.SecurityGroupIds.Values -join ',')")
    $rules = @($rulesResponse.SecurityGroupRules)
    $items = [Collections.Generic.List[object]]::new()
    $add = {
        param($logical,$type,$candidates)
        $items.Add((New-ImportRecord $logical $type $candidates $Summary))
    }
    & $add 'LabVpc' 'AWS::EC2::VPC' @{VpcId=$inventory.VpcId;Id=$inventory.VpcId}
    & $add 'InternetGateway' 'AWS::EC2::InternetGateway' @{InternetGatewayId=$inventory.InternetGatewayId;Id=$inventory.InternetGatewayId}
    & $add 'InternetGatewayAttachment' 'AWS::EC2::VPCGatewayAttachment' @{AttachmentType='IGW';VpcId=$inventory.VpcId;InternetGatewayId=$inventory.InternetGatewayId}
    $subnets = @{PublicSubnetA='public-a';PublicSubnetB='public-b';DataSubnetA='data-a';DataSubnetB='data-b'}
    foreach ($entry in $subnets.GetEnumerator()) { & $add $entry.Key 'AWS::EC2::Subnet' @{SubnetId=$inventory.SubnetIds[$entry.Value];Id=$inventory.SubnetIds[$entry.Value]} }
    & $add 'PublicRouteTable' 'AWS::EC2::RouteTable' @{RouteTableId=$inventory.RouteTableIds.public;Id=$inventory.RouteTableIds.public}
    & $add 'DataRouteTable' 'AWS::EC2::RouteTable' @{RouteTableId=$inventory.RouteTableIds.data;Id=$inventory.RouteTableIds.data}
    & $add 'PublicDefaultRoute' 'AWS::EC2::Route' @{RouteTableId=$inventory.RouteTableIds.public;CidrBlock='0.0.0.0/0';DestinationCidrBlock='0.0.0.0/0'}
    $associations = @{
        PublicSubnetARouteAssociation='public-a';PublicSubnetBRouteAssociation='public-b'
        DataSubnetARouteAssociation='data-a';DataSubnetBRouteAssociation='data-b'
    }
    foreach ($entry in $associations.GetEnumerator()) {
        $rt = if ($entry.Value -like 'public-*') {$inventory.RouteTableIds.public} else {$inventory.RouteTableIds.data}
        & $add $entry.Key 'AWS::EC2::SubnetRouteTableAssociation' @{Id=$inventory.RouteAssociationIds[$entry.Value];AssociationId=$inventory.RouteAssociationIds[$entry.Value];RouteTableId=$rt;SubnetId=$inventory.SubnetIds[$entry.Value]}
    }
    $groups = @{WebSecurityGroup='web';ApiSecurityGroup='api';WorkerSecurityGroup='worker';MigrateSecurityGroup='migrate';DbSecurityGroup='db';RedisSecurityGroup='redis'}
    foreach ($entry in $groups.GetEnumerator()) { & $add $entry.Key 'AWS::EC2::SecurityGroup' @{GroupId=$inventory.SecurityGroupIds[$entry.Value];Id=$inventory.SecurityGroupIds[$entry.Value]} }
    $egress = @(
        @('WebHttpsEgress','web',443,'0.0.0.0/0',$null),@('ApiHttpsEgress','api',443,'0.0.0.0/0',$null),
        @('ApiDbEgress','api',5432,$null,'db'),@('ApiRedisEgress','api',6379,$null,'redis'),
        @('WorkerHttpsEgress','worker',443,'0.0.0.0/0',$null),@('WorkerDbEgress','worker',5432,$null,'db'),
        @('WorkerRedisEgress','worker',6379,$null,'redis'),@('MigrateHttpsEgress','migrate',443,'0.0.0.0/0',$null),
        @('MigrateDbEgress','migrate',5432,$null,'db')
    )
    foreach ($rule in $egress) {
        $groupId=$inventory.SecurityGroupIds[$rule[1]];$dest=if($rule[4]){$inventory.SecurityGroupIds[$rule[4]]}else{$null}
        $ruleId=Find-EgressRuleId $rules $groupId $rule[2] $rule[3] $dest
        & $add $rule[0] 'AWS::EC2::SecurityGroupEgress' @{Id=$ruleId;SecurityGroupRuleId=$ruleId;GroupId=$groupId;IpProtocol='tcp';FromPort=$rule[2];ToPort=$rule[2];CidrIp=$rule[3];DestinationSecurityGroupId=$dest}
    }
    return @($items)
}

function New-RegistryImport([hashtable]$Summary) {
    return @(
        New-ImportRecord 'ApiRepository' 'AWS::ECR::Repository' @{RepositoryName='auction-lab/api';Id='auction-lab/api'} $Summary
        New-ImportRecord 'WorkerRepository' 'AWS::ECR::Repository' @{RepositoryName='auction-lab/worker';Id='auction-lab/worker'} $Summary
        New-ImportRecord 'WebRepository' 'AWS::ECR::Repository' @{RepositoryName='auction-lab/web';Id='auction-lab/web'} $Summary
    )
}

function New-IdentityImport([hashtable]$Summary) {
    $providerArn="arn:aws:iam::$accountId`:oidc-provider/gitlab.com"
    return @(
        New-ImportRecord 'GitLabOidcProvider' 'AWS::IAM::OIDCProvider' @{Arn=$providerArn;Id=$providerArn;Url='https://gitlab.com'} $Summary
        New-ImportRecord 'GitLabPublisherRole' 'AWS::IAM::Role' @{RoleName='auction-lab-ecr-publisher';Id='auction-lab-ecr-publisher'} $Summary
    )
}

$identity = Invoke-LabCloudFormationAws -Arguments @('sts','get-caller-identity')
if ($identity.Account -ne $accountId -or $identity.Arn -match ':root$') { throw 'Unexpected account/root identity' }
$freePlan = Invoke-LabCloudFormationAws -Arguments @('freetier','get-account-plan-state') -RegionOverride 'us-east-1'
if ($freePlan.accountPlanType -ne 'FREE' -or $freePlan.accountPlanStatus -ne 'ACTIVE') { throw 'Active Free plan required' }
$budget = (Invoke-LabCloudFormationAws -Arguments @('budgets','describe-budget','--account-id',$accountId,'--budget-name',$budgetName) -RegionOverride 'us-east-1').Budget
if ([decimal]$budget.CalculatedSpend.ActualSpend.Amount -ge 30) { throw 'Budget exhausted' }

if ($Step -eq 'DeleteFailedImportStack') {
    if ($Stack -ne 'Registry') { throw 'Failed import cleanup is limited to the Registry stack' }
    $failedStack=(Invoke-LabCloudFormationAws -Arguments @('cloudformation','describe-stacks','--stack-name',$definitions.Registry.StackName)).Stacks[0]
    if ($failedStack.StackStatus -ne 'ROLLBACK_COMPLETE') { throw 'Registry stack is not in ROLLBACK_COMPLETE' }
    $resources=@((Invoke-LabCloudFormationAws -Arguments @('cloudformation','list-stack-resources','--stack-name',$definitions.Registry.StackName)).StackResourceSummaries)
    if (@($resources | Where-Object ResourceStatus -ne 'IMPORT_ROLLBACK_COMPLETE').Count -gt 0) { throw 'Registry stack contains a resource outside IMPORT_ROLLBACK_COMPLETE' }
    $null=Invoke-LabCloudFormationAws -Arguments @('cloudformation','delete-stack','--stack-name',$definitions.Registry.StackName)
    $null=Invoke-LabCloudFormationAws -Arguments @('cloudformation','wait','stack-delete-complete','--stack-name',$definitions.Registry.StackName)
    Write-Output 'DELETED failed empty registry stack metadata; ECR repositories retained'
    exit 0
}

$targets = if ($Stack -eq 'All') {@('Network','Registry','Identity')} else {@($Stack)}
foreach ($target in $targets) {
    $definition = $definitions[$target]
    $templateUri = "file://$($definition.Template)"
    $null = Invoke-LabCloudFormationAws -Arguments @('cloudformation','validate-template','--template-body',$templateUri)
    $summary = Invoke-LabCloudFormationAws -Arguments @('cloudformation','get-template-summary','--template-body',$templateUri)
    $summaryPath = Join-Path $evidenceRoot "$($target.ToLower())-template-summary.json"
    Save-Json $summaryPath $summary
    $imports = switch ($target) {
        Network { New-NetworkImport $summary }
        Registry { New-RegistryImport $summary }
        Identity { New-IdentityImport $summary }
    }
    $manifestPath = Join-Path $evidenceRoot "$($target.ToLower())-resources-to-import.json"
    Save-Json $manifestPath $imports
    Write-Output "INSPECTED ${target}: $($imports.Count) resources; manifest $manifestPath"

    if ($Step -eq 'CreateChangeSet') {
        $stamp=[DateTime]::UtcNow.ToString('yyyyMMddHHmmss')
        $changeSetName="auction-lab-import-$($target.ToLower())-$stamp"
        $create=Invoke-LabCloudFormationAws -Arguments @('cloudformation','create-change-set','--stack-name',$definition.StackName,'--change-set-name',$changeSetName,'--change-set-type','IMPORT','--template-body',$templateUri,'--resources-to-import',"file://$manifestPath",'--capabilities','CAPABILITY_NAMED_IAM')
        $null=Invoke-LabCloudFormationAws -Arguments @('cloudformation','wait','change-set-create-complete','--stack-name',$definition.StackName,'--change-set-name',$create.Id)
        $review=Invoke-LabCloudFormationAws -Arguments @('cloudformation','describe-change-set','--stack-name',$definition.StackName,'--change-set-name',$create.Id)
        Save-Json (Join-Path $evidenceRoot "$($target.ToLower())-reviewed-change-set.json") $review
        Write-Output "REVIEW REQUIRED ${target}: $($create.Id)"
    }
}

if ($Step -eq 'ExecuteApprovedChangeSet') {
    if ($Stack -eq 'All') { throw 'Execute one explicitly selected stack at a time' }
    if (-not $ApprovedChangeSetArn) { throw 'ApprovedChangeSetArn is required after human review' }
    $reviewPath=Join-Path $evidenceRoot "$($Stack.ToLower())-reviewed-change-set.json"
    if (-not (Test-Path -LiteralPath $reviewPath)) { throw 'Reviewed change set evidence is missing' }
    $review=Get-Content -Raw -Encoding utf8 $reviewPath | ConvertFrom-Json -AsHashtable
    if ($review.ChangeSetId -ne $ApprovedChangeSetArn -or $review.Status -ne 'CREATE_COMPLETE' -or $review.ExecutionStatus -ne 'AVAILABLE') { throw 'Approved ARN/status does not match reviewed change set' }
    $null=Invoke-LabCloudFormationAws -Arguments @('cloudformation','execute-change-set','--change-set-name',$ApprovedChangeSetArn,'--stack-name',$definitions[$Stack].StackName)
    $null=Invoke-LabCloudFormationAws -Arguments @('cloudformation','wait','stack-import-complete','--stack-name',$definitions[$Stack].StackName)
    $null=Invoke-LabCloudFormationAws -Arguments @('cloudformation','update-termination-protection','--enable-termination-protection','--stack-name',$definitions[$Stack].StackName)
    $drift=Invoke-LabCloudFormationAws -Arguments @('cloudformation','detect-stack-drift','--stack-name',$definitions[$Stack].StackName)
    Write-Output "IMPORTED $Stack; drift detection $($drift.StackDriftDetectionId)"
}
