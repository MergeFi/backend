import { UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { JwtStrategy } from './jwt.strategy';
import { UsersService } from '../../users/users.service';

describe('JwtStrategy with deactivated accounts (#995)', () => {
  let strategy: JwtStrategy;
  let usersService: { findOneRaw: jest.Mock };

  beforeEach(async () => {
    usersService = { findOneRaw: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        JwtStrategy,
        { provide: UsersService, useValue: usersService },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue({ secret: 's' }) } },
      ],
    }).compile();
    strategy = module.get(JwtStrategy);
  });

  it('refuses a token for a deactivated account', async () => {
    usersService.findOneRaw.mockResolvedValue({
      id: 'user-1',
      tokenVersion: 0,
      deactivatedAt: new Date(),
    });
    await expect(strategy.validate({ sub: 'user-1', username: 'alice', ver: 0 })).rejects.toThrow(
      new UnauthorizedException('Account is deactivated'),
    );
  });

  it('accepts a token for an active account with a matching version', async () => {
    usersService.findOneRaw.mockResolvedValue({ id: 'user-1', tokenVersion: 1, deactivatedAt: null });
    await expect(strategy.validate({ sub: 'user-1', username: 'alice', ver: 1 })).resolves.toEqual({
      userId: 'user-1',
      username: 'alice',
    });
  });

  it('looks the user up on every call, with no cached confirmation', async () => {
    usersService.findOneRaw.mockResolvedValue({ id: 'user-1', tokenVersion: 0, deactivatedAt: null });
    await strategy.validate({ sub: 'user-1', username: 'alice', ver: 0 });
    usersService.findOneRaw.mockResolvedValue({ id: 'user-1', tokenVersion: 0, deactivatedAt: new Date() });
    await expect(strategy.validate({ sub: 'user-1', username: 'alice', ver: 0 })).rejects.toThrow(
      'Account is deactivated',
    );
    expect(usersService.findOneRaw).toHaveBeenCalledTimes(2);
  });
});
