import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { Request } from 'express';
import { AppConfig } from '../../config/configuration';
import { UsersService } from '../../users/users.service';

export interface JwtPayload {
  sub: string;
  username: string;
  /** The user's tokenVersion when the token was issued (#774). */
  ver?: number;
}

export function cookieExtractor(req: Request): string | null {
  if (!req) return null;
  // If cookie-parser is installed, req.cookies will be populated.
  const cookies = (req as unknown as { cookies?: Record<string, string> })
    .cookies;
  if (cookies && cookies['access_token']) return cookies['access_token'];
  const header = req.headers?.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const [rawKey, ...rest] = part.trim().split('=');
    if (rawKey === 'access_token') {
      try {
        return decodeURIComponent(rest.join('='));
      } catch {
        return null;
      }
    }
  }
  return null;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    configService: ConfigService<AppConfig, true>,
    private readonly usersService: UsersService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        ExtractJwt.fromAuthHeaderAsBearerToken(),
        cookieExtractor,
      ]),
      ignoreExpiration: false,
      secretOrKey: configService.get('jwt', { infer: true }).secret,
    });
  }

  /**
   * Looks the user up on every request. A cached "user exists" result would let a
   * revoked (#774) or deactivated (#995) account keep access until the cache expired.
   */
  async validate(payload: JwtPayload) {
    if (!payload?.sub) throw new UnauthorizedException('Invalid token payload');
    let user: { tokenVersion?: number; deactivatedAt?: Date | null };
    try {
      user = await this.usersService.findOneRaw(payload.sub);
    } catch {
      throw new UnauthorizedException('User no longer exists');
    }
    // Deactivated accounts (#995) are refused even with an otherwise valid token.
    if (user.deactivatedAt) {
      throw new UnauthorizedException('Account is deactivated');
    }
    // A bumped tokenVersion (logout, sign out everywhere) revokes this token (#774).
    if ((payload.ver ?? 0) !== (user.tokenVersion ?? 0)) {
      throw new UnauthorizedException('Token has been revoked');
    }
    return { userId: payload.sub, username: payload.username };
  }
}
