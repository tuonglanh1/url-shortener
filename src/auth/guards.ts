import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';

export interface AuthUser {
  id: string;
}

export type AuthenticatedRequest = Request & { user?: AuthUser };

function bearerToken(req: Request): string | null {
  const [scheme, token] = (req.headers.authorization ?? '').split(' ');
  return scheme === 'Bearer' && token ? token : null;
}

async function verifyUser(jwt: JwtService, token: string): Promise<AuthUser | null> {
  try {
    const payload = await jwt.verifyAsync<{ sub?: string }>(token);
    return payload.sub ? { id: payload.sub } : null;
  } catch {
    return null;
  }
}

@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(private readonly jwt: JwtService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = bearerToken(req);
    const user = token ? await verifyUser(this.jwt, token) : null;
    if (!user) throw new UnauthorizedException();
    req.user = user;
    return true;
  }
}

/** Attaches `req.user` when a valid token is present; never rejects. Used by the public resolve endpoint. */
@Injectable()
export class OptionalJwtAuthGuard implements CanActivate {
  constructor(private readonly jwt: JwtService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = bearerToken(req);
    const user = token ? await verifyUser(this.jwt, token) : null;
    if (user) req.user = user;
    return true;
  }
}
