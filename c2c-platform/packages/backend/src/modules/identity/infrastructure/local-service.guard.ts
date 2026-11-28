import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { LocalServiceAuth } from './local-service-auth';

@Injectable()
export class LocalServiceGuard implements CanActivate {
  constructor(private readonly auth: LocalServiceAuth) {}
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<{ headers: Record<string, unknown> }>();
    try {
      this.auth.assertAuthorized(request.headers['x-internal-service-credential']);
    } catch {
      throw new UnauthorizedException('Service authentication failed.');
    }
    return true;
  }
}
