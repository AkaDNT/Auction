export type SessionCookiePolicy = {
  name: string; httpOnly: true; secure: boolean; sameSite: 'lax'; path: '/'; expires: Date;
};
export function sessionCookiePolicy(mode: 'local' | 'production', absoluteExpiry: Date): SessionCookiePolicy {
  if ((mode !== 'local' && mode !== 'production') || !Number.isFinite(absoluteExpiry.getTime())) {
    throw new Error('Session cookie configuration is invalid.');
  }
  return { name: mode === 'production' ? '__Host-auction-session' : 'auction-session-local',
    httpOnly: true, secure: mode === 'production', sameSite: 'lax', path: '/',
    expires: new Date(absoluteExpiry.getTime()) };
}
