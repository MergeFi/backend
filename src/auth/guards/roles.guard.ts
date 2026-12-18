import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectRepository } from '@nestjs/typeorm';
import { Request } from 'express';
import { Repository } from 'typeorm';
import { User } from '../../common/entities';
import { UserRole } from '../../common/enums';
import { ROLES_KEY } from '../decorators/roles.decorator';

interface AuthenticatedRequest extends Request {
  user?: { userId: string };
}

/** How long a user's roles are reused before they are read from the database again. */
export const ROLE_CACHE_TTL_MS = 60_000;
/** Upper bound on cached users; the oldest entry is evicted when full. */
export const ROLE_CACHE_MAX_ENTRIES = 1_000;

interface CachedRoles {
  roles: UserRole[];
  expiresAt: number;
}

/**
 * Requires at least one role declared by @Roles. Roles are read from the database
 * and cached per user id for ROLE_CACHE_TTL_MS, so a role change takes effect within that window.
 */
@Injectable()
export class RolesGuard implements CanActivate {
  private readonly roleCache = new Map<string, CachedRoles>();

  constructor(
    private readonly reflector: Reflector,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredRoles = this.reflector.getAllAndOverride<UserRole[]>(
      ROLES_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!requiredRoles?.length) return true;

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (!request.user?.userId) {
      throw new UnauthorizedException('Authentication is required');
    }

    const roles = await this.loadRoles(request.user.userId);
    if (!roles)
      throw new UnauthorizedException('Authenticated user no longer exists');

    return requiredRoles.some((role) => roles.includes(role));
  }

  /** Returns the user's roles, or null when the user does not exist. Misses are not cached. */
  private async loadRoles(userId: string): Promise<UserRole[] | null> {
    const now = Date.now();
    const cached = this.roleCache.get(userId);
    if (cached && cached.expiresAt > now) return cached.roles;
    this.roleCache.delete(userId);

    const user = await this.userRepo.findOne({
      where: { id: userId },
      select: { id: true, roles: true },
    });
    if (!user) return null;

    if (this.roleCache.size >= ROLE_CACHE_MAX_ENTRIES) {
      const oldest = this.roleCache.keys().next().value;
      if (oldest !== undefined) this.roleCache.delete(oldest);
    }
    this.roleCache.set(userId, {
      roles: user.roles,
      expiresAt: now + ROLE_CACHE_TTL_MS,
    });
    return user.roles;
  }
}
