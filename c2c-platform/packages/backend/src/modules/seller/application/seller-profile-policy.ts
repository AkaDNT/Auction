type ProfileState = { status: string; current_profile_version: string };

export function nextSubmissionVersion(
  profile: ProfileState,
  created: boolean,
  expectedVersion: string | null,
): string | null {
  if (profile.status === 'SUSPENDED') return null;
  if (created) return expectedVersion === null ? '1' : null;
  if (expectedVersion !== profile.current_profile_version) return null;
  return (BigInt(profile.current_profile_version) + 1n).toString();
}

export function canReviewSellerProfile(
  reviewerId: string,
  subjectId: string,
  permissions: readonly string[],
): boolean {
  return reviewerId !== subjectId && permissions.includes('seller.review');
}

export function isPendingReviewVersion(profile: ProfileState, expectedVersion: string): boolean {
  return profile.status === 'PENDING_REVIEW' && profile.current_profile_version === expectedVersion;
}
