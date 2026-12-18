import { UsersService } from './users.service';

describe('UsersService.deactivate (#995)', () => {
  let userRepo: { findOne: jest.Mock; save: jest.Mock };
  let service: UsersService;

  beforeEach(() => {
    const user = { id: 'user-1', username: 'alice', tokenVersion: 2, deactivatedAt: null };
    userRepo = {
      findOne: jest.fn().mockResolvedValue(user),
      save: jest.fn().mockImplementation(async (u) => u),
    };
    service = new UsersService(
      userRepo as never,
      {} as never,
      {} as never,
      {} as never,
    );
  });

  it('sets deactivatedAt on the user', async () => {
    await service.deactivate('user-1');
    const saved = userRepo.save.mock.calls[0][0];
    expect(saved.deactivatedAt).toBeInstanceOf(Date);
  });

  it('bumps tokenVersion so existing JWTs are revoked', async () => {
    await service.deactivate('user-1');
    const saved = userRepo.save.mock.calls[0][0];
    expect(saved.tokenVersion).toBe(3);
  });

  it('keeps the original deactivatedAt when called again', async () => {
    const original = new Date('2026-01-01T00:00:00Z');
    userRepo.findOne.mockResolvedValue({
      id: 'user-1',
      username: 'alice',
      tokenVersion: 0,
      deactivatedAt: original,
    });
    await service.deactivate('user-1');
    const saved = userRepo.save.mock.calls[0][0];
    expect(saved.deactivatedAt).toBe(original);
  });

  it('does not return the email or the raw entity', async () => {
    userRepo.findOne.mockResolvedValue({
      id: 'user-1',
      username: 'alice',
      email: 'alice@example.com',
      tokenVersion: 0,
      deactivatedAt: null,
      roles: [],
      createdAt: new Date(),
    });
    const result = await service.deactivate('user-1');
    expect(result).not.toHaveProperty('email');
    expect(result).toHaveProperty('username', 'alice');
  });
});
