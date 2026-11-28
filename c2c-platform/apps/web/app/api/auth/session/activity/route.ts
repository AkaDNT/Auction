import 'server-only';
import type { NextRequest } from 'next/server';
import { forwardSessionActivity } from '../../../../../server/auth/record-session-activity';
export const runtime='nodejs';
export async function POST(request:NextRequest){return forwardSessionActivity(request,'USER_ACTION');}
