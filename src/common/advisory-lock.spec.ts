import { DataSource, QueryRunner } from 'typeorm';
import { runWithAdvisoryLock } from './advisory-lock';

describe('runWithAdvisoryLock (#958)', () => {
  it('passes the locked QueryRunner into work()', async () => {
    const runner = {
      connect: jest.fn().mockResolvedValue(undefined),
      query: jest
        .fn()
        .mockResolvedValueOnce([{ acquired: true }])
        .mockResolvedValueOnce([{ released: true }]),
      release: jest.fn().mockResolvedValue(undefined),
      manager: { delete: jest.fn() },
    } as unknown as QueryRunner;

    const dataSource = {
      createQueryRunner: jest.fn().mockReturnValue(runner),
    } as unknown as DataSource;

    const receivedRunners: QueryRunner[] = [];
    const outcome = await runWithAdvisoryLock(dataSource, 42, async (lockedRunner) => {
      receivedRunners.push(lockedRunner);
      return 'ok';
    });

    expect(outcome).toEqual({ acquired: true, result: 'ok' });
    expect(receivedRunners).toEqual([runner]);
  });
});
