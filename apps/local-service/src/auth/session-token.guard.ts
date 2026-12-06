
import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

import { IS_PUBLIC_KEY } from './public.decorator';

export const SESSION_TOKEN_ENV = 'TUKAKA_SESSION_TOKEN';

/**
 * Ensures only the application itself can reach the local service.
 *
 * Electron generates a random token on every launch, starts the service with
 * it and passes the same token to the UI through the preload script. The UI
 * sends every request with an `Authorization: Bearer <token>` header.
 *
 * Without a configured token (development only) authentication is disabled.
 */
@Injectable()
export class SessionTokenGuard implements CanActivate {
  private readonly logger = new Logger(SessionTokenGuard.name);

  private readonly expectedToken: Buffer | null;

  constructor(private readonly reflector: Reflector) {
    const token = process.env[SESSION_TOKEN_ENV]?.trim();

    if (token) {
      this.expectedToken = Buffer.from(token, 'utf8');
      return;
    }

    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        `${SESSION_TOKEN_ENV} must be set when running in production.`,
      );
    }

    this.expectedToken = null;
    this.logger.warn(
      `${SESSION_TOKEN_ENV} is not set; request authentication is DISABLED (development only).`,
    );
  }

  canActivate(context: ExecutionContext): boolean {
    if (!this.expectedToken) {
      return true;
    }

    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (isPublic) {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();
    const header = request.headers.authorization ?? '';
    const [scheme, token] = header.split(' ');

    if (scheme !== 'Bearer' || !token) {
      throw new UnauthorizedException('Missing session token.');
    }

    const provided = Buffer.from(token, 'utf8');

    if (
      provided.length !== this.expectedToken.length ||
      !timingSafeEqual(provided, this.expectedToken)
    ) {
      throw new UnauthorizedException('Invalid session token.');
    }

    return true;
  }
}
