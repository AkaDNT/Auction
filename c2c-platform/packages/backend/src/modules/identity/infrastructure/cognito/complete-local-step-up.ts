import type { ConsumeStepUpAttempt } from '../database/consume-step-up-attempt';
import type { TokenCipher } from '../../application/ports/token-cipher';
import type { CognitoRefreshClient } from './cognito-refresh-client';
import type { CognitoTokenVerifier } from './cognito-token-verifier';
import type { ActivatePrivilegedSession } from '../database/activate-privileged-session';
import { createHash } from 'node:crypto';
import { InvalidLoginAttemptError } from '../../application/errors/login-attempt.errors';
import type { ReadActiveSession } from '../database/read-active-session';

export class CompleteLocalStepUp {
  constructor(private readonly attempts: ConsumeStepUpAttempt, private readonly cipher: TokenCipher,
    private readonly provider: CognitoRefreshClient, private readonly verifier: CognitoTokenVerifier,
    private readonly activation: ActivatePrivilegedSession, private readonly redirectUri: string,
    private readonly sessions: ReadActiveSession) {}
  async execute(state: string, binding: string, credential: string, code: string): Promise<{ credential: string; csrfToken: string; absoluteExpiresAt: string }> {
    if (!code || code.length > 8192) throw new InvalidLoginAttemptError();
    const attempt = await this.attempts.execute(state,binding,credential);
    if (!attempt) throw new InvalidLoginAttemptError();
    const bytes = await this.cipher.decrypt(attempt,{purpose:'login-attempt',attemptId:attempt.attemptId,
      bindingHash:createHash('sha256').update(binding).digest('hex')});
    let payload: unknown;
    try { payload=JSON.parse(bytes.toString('utf8')); } catch { throw new InvalidLoginAttemptError(); }
    if (!payload || typeof payload!=='object' || Array.isArray(payload)) throw new InvalidLoginAttemptError();
    const data=payload as Record<string,unknown>;
    if(data.schemaVersion!==1 || typeof data.nonce!=='string' || typeof data.verifier!=='string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(data.nonce) || !/^[A-Za-z0-9_-]{43}$/.test(data.verifier)) throw new InvalidLoginAttemptError();
    const response=await this.provider.exchangeCode(code,data.verifier,this.redirectUri);
    const evidence=await this.verifier.verifyLocalStepUpPair(response.idToken,response.accessToken,data.nonce);
    const claims=JSON.parse(Buffer.from(response.accessToken.split('.')[1],'base64url').toString('utf8')) as {exp:number};
    const identity=evidence.identity;
    const tokens=Buffer.from(JSON.stringify({schemaVersion:1,provider:identity.provider,subject:identity.subject,
      ...(identity.providerUsername===undefined?{}:{providerUsername:identity.providerUsername}),...response}));
    const activated = await this.activation.execute({attemptId:attempt.attemptId,originalSessionId:attempt.sessionId,userId:attempt.userId,
      identity,authenticationTimeSeconds:evidence.authenticationTimeSeconds,tokens,
      accessExpiresAt:new Date(claims.exp*1000),refreshExpiresAt:new Date(Date.now()+7*86400000)});
    const session = await this.sessions.execute(activated.credential);
    return { ...activated, absoluteExpiresAt: session.absoluteExpiresAt.toISOString() };
  }
}
