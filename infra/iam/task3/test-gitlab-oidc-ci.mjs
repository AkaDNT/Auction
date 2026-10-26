import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';

const root = path.resolve(import.meta.dirname, '..', '..', '..');
const ciPath = path.join(root, '.gitlab', 'ci', 'aws-oidc-check.yml');
assert.ok(fs.existsSync(ciPath), 'missing GitLab OIDC CI configuration');

const source = fs.readFileSync(ciPath, 'utf8');
const ci = yaml.load(source);
const base = ci['.aws_oidc_check_base'];
const main = ci.aws_oidc_identity_main;
const reject = ci.aws_oidc_reject_other_branch;

assert.deepEqual(ci.stages, ['verify']);
assert.deepEqual(ci.workflow.rules, [
  { if: '$CI_PROJECT_ID == "81463959" && $CI_PIPELINE_SOURCE == "web"' },
  { when: 'never' },
]);
assert.equal(base.id_tokens.GITLAB_OIDC_TOKEN.aud, 'sts.amazonaws.com');
assert.equal(base.variables.GIT_STRATEGY, 'none');
assert.equal(base.variables.AWS_EC2_METADATA_DISABLED, 'true');
assert.equal(base.resource_group, 'auction-lab');
assert.equal(base.interruptible, false);

assert.deepEqual(main.rules, [
  { if: '$CI_COMMIT_BRANCH == "main" && $CI_COMMIT_REF_PROTECTED == "true"', when: 'manual', allow_failure: false },
  { when: 'never' },
]);
assert.deepEqual(reject.rules, [
  { if: '$CI_COMMIT_BRANCH && $CI_COMMIT_BRANCH != "main"', when: 'manual', allow_failure: false },
  { when: 'never' },
]);

assert.match(source, /AWS_WEB_IDENTITY_TOKEN_FILE/);
assert.match(source, /arn:aws:iam::955075461109:role\/auction-lab-ecr-publisher/);
assert.match(source, /AWS_STS_REGIONAL_ENDPOINTS=regional/);
assert.match(source, /CI_DEBUG_TRACE/);
assert.match(source, /umask 077/);
assert.doesNotMatch(source, /CI_JOB_JWT/);
assert.doesNotMatch(source, /echo\s+["']?\$GITLAB_OIDC_TOKEN/);
assert.doesNotMatch(source, /set\s+-[^\n]*x/);

console.log('PASS GitLab OIDC CI contract');
