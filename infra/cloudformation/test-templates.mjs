import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';

const root = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(.:\/)/, '$1'));
const load = (name) => {
  const file = path.join(root, name);
  assert.ok(fs.existsSync(file), `missing template: ${name}`);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(!text.includes('955075461109'), `${name} hardcodes the lab account`);
  assert.ok(!/(^|\s)[&*][A-Za-z]/m.test(text), `${name} uses YAML anchors/aliases unsupported by the portability contract`);
  return { text, doc: yaml.load(text) };
};

const network = load('network.yaml').doc;
const registry = load('registry.yaml').doc;
const identity = load('identity.yaml').doc;

for (const [name, doc] of Object.entries({ network, registry, identity })) {
  assert.equal(doc.Outputs, undefined, `${name} import template cannot add Outputs during IMPORT`);
}

assert.equal(network.AWSTemplateFormatVersion, '2010-09-09');
assert.equal(Object.keys(network.Resources).length, 29);
assert.equal(network.Resources.LabVpc.Properties.CidrBlock, '10.42.0.0/16');
assert.equal(network.Resources.LabVpc.Properties.EnableDnsSupport, true);
assert.equal(network.Resources.LabVpc.Properties.EnableDnsHostnames, true);
assert.ok(!Object.values(network.Resources).some((r) => ['AWS::EC2::NatGateway','AWS::EC2::EIP'].includes(r.Type)));
const subnets = Object.values(network.Resources).filter((r) => r.Type === 'AWS::EC2::Subnet');
assert.equal(subnets.length, 4);
assert.ok(subnets.every((r) => r.Properties.MapPublicIpOnLaunch === false));
assert.deepEqual(subnets.map((r) => r.Properties.CidrBlock).sort(), ['10.42.0.0/24','10.42.1.0/24','10.42.20.0/24','10.42.21.0/24']);
assert.equal(Object.values(network.Resources).filter((r) => r.Type === 'AWS::EC2::SecurityGroup').length, 6);
assert.equal(Object.values(network.Resources).filter((r) => r.Type === 'AWS::EC2::SecurityGroupEgress').length, 9);

const repos = Object.values(registry.Resources);
assert.equal(repos.length, 3);
assert.deepEqual(repos.map((r) => r.Properties.RepositoryName).sort(), ['auction-lab/api','auction-lab/web','auction-lab/worker']);
for (const repo of repos) {
  assert.equal(repo.Type, 'AWS::ECR::Repository');
  assert.equal(repo.Properties.ImageTagMutability, 'IMMUTABLE');
  assert.equal(repo.Properties.EncryptionConfiguration.EncryptionType, 'AES256');
  assert.equal(repo.Properties.ImageScanningConfiguration.ScanOnPush, false);
  assert.equal(repo.Properties.EmptyOnDelete, false);
  assert.equal(typeof repo.Properties.LifecyclePolicy.LifecyclePolicyText, 'string');
  const lifecycle = JSON.parse(repo.Properties.LifecyclePolicy.LifecyclePolicyText);
  assert.equal(lifecycle.rules[0].selection.countNumber, 14);
  assert.equal(repo.DeletionPolicy, 'Retain');
  assert.equal(repo.UpdateReplacePolicy, 'Retain');
}

assert.deepEqual(Object.keys(identity.Resources).sort(), ['GitLabOidcProvider','GitLabPublisherRole']);
const provider = identity.Resources.GitLabOidcProvider;
assert.equal(provider.Type, 'AWS::IAM::OIDCProvider');
assert.deepEqual(provider.Properties.ClientIdList, ['sts.amazonaws.com']);
assert.equal(provider.Properties.Url, 'https://gitlab.com');
const role = identity.Resources.GitLabPublisherRole;
assert.equal(role.Properties.RoleName, 'auction-lab-ecr-publisher');
assert.equal(role.Properties.MaxSessionDuration, 3600);
const conditions = role.Properties.AssumeRolePolicyDocument.Statement[0].Condition.StringEquals;
assert.equal(conditions['gitlab.com:sub']['Fn::Sub'], 'project_path:${GitLabProjectPath}:ref_type:branch:ref:${GitLabProtectedBranch}');
assert.equal(identity.Parameters.GitLabProjectPath.Default, 'AkaDNT/Auction');
assert.equal(identity.Parameters.GitLabProtectedBranch.Default, 'main');
assert.deepEqual(conditions['gitlab.com:project_id'], { Ref: 'GitLabProjectId' });
assert.deepEqual(conditions['gitlab.com:namespace_id'], { Ref: 'GitLabNamespaceId' });
assert.equal(identity.Parameters.GitLabProjectId.Default, '81463959');
assert.equal(identity.Parameters.GitLabNamespaceId.Default, '117155107');
assert.equal(conditions['gitlab.com:ref_protected'], 'true');
assert.equal(conditions['gitlab.com:aud'], 'sts.amazonaws.com');
const publish = role.Properties.Policies[0].PolicyDocument.Statement.find((s) => s.Sid === 'PublishReadAndScanOnlyThreeLabRepositories');
assert.equal(publish.Resource.length, 3);
assert.ok(publish.Resource.every((arn) => arn['Fn::Sub']?.includes('${AWS::AccountId}')));

for (const doc of [network, registry, identity]) {
  for (const resource of Object.values(doc.Resources)) {
    assert.equal(resource.DeletionPolicy, 'Retain');
    assert.equal(resource.UpdateReplacePolicy, 'Retain');
  }
}

console.log('PASS CloudFormation template contract');

const importScriptPath = path.join(root, 'import-stacks.ps1');
const importPolicyPath = path.join(root, 'AuctionLabCloudFormationImport.json');
assert.ok(fs.existsSync(importScriptPath), 'missing guarded import script');
assert.ok(fs.existsSync(importPolicyPath), 'missing temporary import policy');
const importScript = fs.readFileSync(importScriptPath, 'utf8');
for (const marker of [
  "ValidateSet('Inspect','CreateChangeSet','ExecuteApprovedChangeSet','DeleteFailedImportStack')",
  "[string]$Step = 'Inspect'",
  'get-template-summary',
  "--change-set-type','IMPORT'",
  'describe-change-set',
  'ApprovedChangeSetArn',
  '.local-infra',
]) assert.ok(importScript.includes(marker), `missing import guard: ${marker}`);
assert.ok(importScript.includes("if ($Step -eq 'ExecuteApprovedChangeSet')"), 'execution path is not separately gated');
assert.ok(importScript.includes("if (-not $ApprovedChangeSetArn)"), 'execution path does not require an approved ARN');
assert.ok(importScript.includes("'execute-change-set'"), 'approved execution operation is missing');
assert.ok(importScript.includes("if ($Step -eq 'DeleteFailedImportStack')"), 'failed import cleanup is not separately gated');
assert.ok(importScript.includes("-ne 'ROLLBACK_COMPLETE'"), 'failed import cleanup lacks status guard');

const importPolicy = JSON.parse(fs.readFileSync(importPolicyPath, 'utf8'));
const actions = importPolicy.Statement.flatMap((s) => Array.isArray(s.Action) ? s.Action : [s.Action]);
for (const action of ['cloudformation:GetTemplateSummary','cloudformation:ValidateTemplate','cloudformation:CreateChangeSet','cloudformation:DescribeChangeSet','cloudformation:ExecuteChangeSet','cloudformation:UpdateTerminationProtection','cloudformation:DetectStackDrift','cloudformation:DetectStackResourceDrift']) {
  assert.ok(actions.includes(action), `missing import permission: ${action}`);
}
const driftStatusStatements = importPolicy.Statement.filter((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]).includes('cloudformation:DescribeStackDriftDetectionStatus'));
assert.ok(driftStatusStatements.some((s) => s.Resource === '*'), 'DescribeStackDriftDetectionStatus requires Resource *');
const oidcListStatements = importPolicy.Statement.filter((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]).includes('iam:ListOpenIDConnectProviders'));
assert.ok(oidcListStatements.some((s) => s.Resource === '*'), 'ListOpenIDConnectProviders requires Resource *');
for (const action of ['iam:GetOpenIDConnectProvider','iam:GetRole','iam:GetRolePolicy','iam:ListRolePolicies','iam:ListAttachedRolePolicies']) {
  assert.ok(actions.includes(action), `missing identity import read permission: ${action}`);
}
const ecrImportHandler = importPolicy.Statement.find((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]).includes('ecr:GetRepositoryPolicy'));
assert.ok(ecrImportHandler, 'missing ECR import reconciliation permissions');
assert.deepEqual((Array.isArray(ecrImportHandler.Action) ? ecrImportHandler.Action : [ecrImportHandler.Action]).sort(), [
  'ecr:DescribeRepositories',
  'ecr:GetLifecyclePolicy',
  'ecr:GetRepositoryPolicy',
  'ecr:ListTagsForResource',
  'ecr:PutImageScanningConfiguration',
  'ecr:PutImageTagMutability',
  'ecr:PutLifecyclePolicy',
  'ecr:TagResource',
  'ecr:UntagResource',
].sort());
assert.deepEqual(ecrImportHandler.Resource.sort(), [
  'arn:aws:ecr:ap-southeast-1:955075461109:repository/auction-lab/api',
  'arn:aws:ecr:ap-southeast-1:955075461109:repository/auction-lab/web',
  'arn:aws:ecr:ap-southeast-1:955075461109:repository/auction-lab/worker',
].sort());
assert.ok(!actions.some((a) => /CreateStack|UpdateStack|iam:PassRole/.test(a)), 'temporary import policy contains broad lifecycle/pass-role action');
const deleteStatements = importPolicy.Statement.filter((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]).includes('cloudformation:DeleteStack'));
assert.equal(deleteStatements.length, 1);
assert.deepEqual(deleteStatements[0].Resource, 'arn:aws:cloudformation:ap-southeast-1:955075461109:stack/auction-lab-registry/*');
const createImport = importPolicy.Statement.find((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]).includes('cloudformation:CreateChangeSet'));
assert.deepEqual(createImport.Condition['ForAllValues:StringEquals']['cloudformation:ImportResourceTypes'].sort(), [
  'AWS::EC2::InternetGateway','AWS::EC2::Route','AWS::EC2::RouteTable','AWS::EC2::SecurityGroup',
  'AWS::EC2::SecurityGroupEgress','AWS::EC2::Subnet','AWS::EC2::SubnetRouteTableAssociation',
  'AWS::EC2::VPC','AWS::EC2::VPCGatewayAttachment','AWS::ECR::Repository','AWS::IAM::OIDCProvider','AWS::IAM::Role',
].sort());
console.log('PASS CloudFormation import tooling contract');
