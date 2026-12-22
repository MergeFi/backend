import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { EscrowService } from './escrow.service';
import {
  address,
  recipients as recipientsArg,
  scString,
  SorobanClientService,
  SorobanPendingError,
  u64,
} from './soroban-client.service';
import { Escrow, Payment, User } from '../common/entities';
import { AssetType, EscrowStatus, PaymentStatus } from '../common/enums';
import { amountToStroops } from '../common/validators/money.validator';
import { TOTAL_BASIS_POINTS } from './split-math.util';

describe('EscrowService', () => {
  let service: EscrowService;
  let escrowRepo: { create: jest.Mock; save: jest.Mock; findOne: jest.Mock };
  let userRepo: { find: jest.Mock };
  let paymentRepo: {
    create: jest.Mock;
    save: jest.Mock;
    find: jest.Mock;
  };
  let soroban: {
    invoke: jest.Mock;
    getProtocolFeeBps: jest.Mock;
    escrowContractId: string;
    maintenancePoolContractId: string;
    tokenContractId: jest.Mock;
    escrowDeadlineSeconds: number;
    dryRunEnabled: boolean;
    protocolFeeBps: number;
    treasuryAddress: string | null;
  };
  let dataSource: {
    transaction: jest.Mock;
    manager: {
      findOne: jest.Mock;
      find: jest.Mock;
      save: jest.Mock;
    };
  };

  beforeEach(async () => {
    escrowRepo = {
      create: jest.fn((data: Partial<Escrow>) => ({ id: 'escrow-1', ...data })),
      save: jest.fn((data: Partial<Escrow>) => Promise.resolve(data)),
      findOne: jest.fn(),
    };
    paymentRepo = {
      create: jest.fn((data: Partial<Payment>) => ({
        id: 'payment-1',
        ...data,
      })),
      save: jest.fn((data: Partial<Payment>) => Promise.resolve(data)),
      find: jest.fn().mockResolvedValue([]),
    };
    userRepo = {
      find: jest
        .fn()
        .mockResolvedValue([{ id: 'user-1', stellarAddress: 'GRECIPIENT' }]),
    };
    soroban = {
      invoke: jest.fn().mockResolvedValue({
        txHash: 'tx-hash-123',
        ledger: 42,
        returnValue: null,
        status: 'SUCCESS',
      }),
      getProtocolFeeBps: jest.fn().mockResolvedValue(0),
      // No configured contract means EscrowService passes an empty options
      // object; dry-run behavior is enabled explicitly in tests that need it.
      escrowContractId: '',
      maintenancePoolContractId: '',
      tokenContractId: jest.fn().mockReturnValue('CTOKEN'),
      escrowDeadlineSeconds: 7776000,
      dryRunEnabled: false,
      protocolFeeBps: 250,
      treasuryAddress: 'GTREASURY',
    };
    // The transaction manager routes find/save(Entity, data) to the matching
    // repo mock so existing escrowRepo.findOne/save and paymentRepo.find/save
    // assertions still hold — including the pessimistic row lock release(),
    // splitRelease() and releasePartial() take through withLockedEscrow (#303).
    const manager = {
      findOne: jest.fn((entity: unknown, options: unknown) =>
        entity === Escrow ? escrowRepo.findOne(options) : Promise.resolve(null),
      ),
      find: jest.fn((entity: unknown, options: unknown) =>
        entity === Payment ? paymentRepo.find(options) : Promise.resolve([]),
      ),
      save: jest.fn((entity: unknown, data: unknown) =>
        entity === Payment ? paymentRepo.save(data) : escrowRepo.save(data),
      ),
    };
    dataSource = {
      transaction: jest.fn((fn: (m: typeof manager) => unknown) => fn(manager)),
      manager,
    } as unknown as { transaction: jest.Mock; manager: typeof manager };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EscrowService,
        { provide: getRepositoryToken(Escrow), useValue: escrowRepo },
        { provide: getRepositoryToken(Payment), useValue: paymentRepo },
        { provide: getRepositoryToken(User), useValue: userRepo },
        { provide: DataSource, useValue: dataSource },
        { provide: SorobanClientService, useValue: soroban },
      ],
    }).compile();

    service = module.get(EscrowService);
  });

  describe('fund', () => {
    it('locks funds and marks the escrow LOCKED on success', async () => {
      const escrow = await service.fund({
        amount: '100.0000000',
        asset: AssetType.USDC,
        funderAddress: 'GABC...FUNDER',
        bountyId: 'bounty-1',
        onChainIssueId: '4242',
      });

      // escrow::fund(issue_id, sponsor, token, amount, deadline) (#158)
      const [method, args] = soroban.invoke.mock.calls[0] as [
        string,
        unknown[],
      ];
      expect(method).toBe('fund');
      // issue_id is u64 in the escrow ABI — wrapped so the client encodes
      // ScVal::U64 instead of ScVal::I128 (#301).
      expect(args[0]).toEqual(u64(4242n));
      expect(args[1]).toEqual(address('GABC...FUNDER'));
      expect(args[3]).toBe(1_000_000_000n);
      // deadline is u64 too, in whole unix seconds (#301, #508).
      expect(args[4]).toEqual(
        u64(BigInt(Math.floor(escrow.deadline!.getTime() / 1000))),
      );
      expect(escrow.status).toBe(EscrowStatus.LOCKED);
      expect(escrow.fundTxHash).toBe('tx-hash-123');
    });

    it('records an explicitly simulated fund as DRY_RUN', async () => {
      soroban.dryRunEnabled = true;
      soroban.invoke.mockResolvedValueOnce({
        txHash: 'dry-run-fund-123',
        ledger: null,
        returnValue: null,
        status: 'DRY_RUN',
      });

      const escrow = await service.fund({
        amount: '1.0000000',
        asset: AssetType.USDC,
        funderAddress: 'GFUNDER',
        bountyId: 'bounty-dry-run',
      });

      expect(escrow.status).toBe(EscrowStatus.DRY_RUN);
      expect(escrow.fundTxHash).toBe('dry-run-fund-123');
      expect(escrow.lockedAt).toBeNull();
    });

    it('rejects live funding when the selected asset has no token contract', async () => {
      soroban.tokenContractId.mockReturnValue('');

      await expect(
        service.fund({
          amount: '1.0000000',
          asset: AssetType.USDC,
          funderAddress: 'GFUNDER',
          bountyId: 'bounty-no-token',
        }),
      ).rejects.toThrow('No Soroban token contract is configured for USDC');

      expect(escrowRepo.save).not.toHaveBeenCalled();
      expect(soroban.invoke).not.toHaveBeenCalled();
    });

    it('sends the token address and a deadline, and persists them on the row (#158)', async () => {
      soroban.tokenContractId.mockReturnValue('CUSDCTOKEN');

      const deadline = new Date('2026-12-31T00:00:00.000Z');
      const escrow = await service.fund({
        amount: '10.0000000',
        asset: AssetType.USDC,
        funderAddress: 'GFUNDER',
        bountyId: 'bounty-1',
        onChainIssueId: '77',
        deadline,
      });

      const [, args] = soroban.invoke.mock.calls[0] as [string, unknown[]];
      expect(args[2]).toBe('CUSDCTOKEN');
      // deadline is u64 in the escrow ABI (#301).
      expect(args[4]).toEqual(
        u64(BigInt(Math.floor(deadline.getTime() / 1000))),
      );
      expect(escrow.onChainId).toBe('77');
      expect(escrow.deadline).toBe(deadline);
    });

    it('derives a stable numeric on-chain id when the caller supplies none', async () => {
      const first = await service.fund({
        amount: '1.0000000',
        asset: AssetType.USDC,
        funderAddress: 'GFUNDER',
        milestoneId: 'milestone-1',
      });
      const second = await service.fund({
        amount: '1.0000000',
        asset: AssetType.USDC,
        funderAddress: 'GFUNDER',
        milestoneId: 'milestone-1',
      });

      expect(first.onChainId).toMatch(/^\d+$/);
      expect(first.onChainId).toBe(second.onChainId);
      expect(() => BigInt(first.onChainId as string)).not.toThrow();
    });

    it('namespaces derived ids by parent type', async () => {
      const milestone = await service.fund({
        amount: '1.0000000',
        asset: AssetType.USDC,
        funderAddress: 'GFUNDER',
        milestoneId: 'same-parent-id',
      });
      const pool = await service.fund({
        amount: '1.0000000',
        asset: AssetType.USDC,
        funderAddress: 'GFUNDER',
        maintenancePoolId: 'same-parent-id',
      });

      expect(milestone.onChainId).not.toBe(pool.onChainId);
    });

    it('rejects an empty parent id instead of hashing the FNV offset basis', async () => {
      await expect(
        service.fund({
          amount: '1.0000000',
          asset: AssetType.USDC,
          funderAddress: 'GFUNDER',
          milestoneId: '',
        }),
      ).rejects.toThrow(BadRequestException);

      expect(escrowRepo.findOne).not.toHaveBeenCalled();
      expect(escrowRepo.save).not.toHaveBeenCalled();
      expect(soroban.invoke).not.toHaveBeenCalled();
    });

    it('rejects an on-chain id already assigned to another escrow', async () => {
      escrowRepo.findOne.mockResolvedValueOnce({
        id: 'existing-escrow',
        onChainId: '4242',
      });

      await expect(
        service.fund({
          amount: '1.0000000',
          asset: AssetType.USDC,
          funderAddress: 'GFUNDER',
          bountyId: 'bounty-collision',
          onChainIssueId: '4242',
        }),
      ).rejects.toThrow('already assigned to escrow existing-escrow');

      expect(escrowRepo.save).not.toHaveBeenCalled();
      expect(soroban.invoke).not.toHaveBeenCalled();
    });

    it('persists the denormalized sponsorId on the created escrow row', async () => {
      const escrow = await service.fund({
        amount: '100.0000000',
        asset: AssetType.USDC,
        funderAddress: 'GABC...FUNDER',
        bountyId: 'bounty-1',
        sponsorId: 'sponsor-1',
      });

      expect(escrowRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ sponsorId: 'sponsor-1' }),
      );
      expect(escrow.sponsorId).toBe('sponsor-1');
    });

    it('defaults sponsorId to null when omitted (e.g. maintenance-pool escrows)', async () => {
      await service.fund({
        amount: '100.0000000',
        asset: AssetType.USDC,
        funderAddress: 'GABC...FUNDER',
        maintenancePoolId: 'pool-1',
      });

      expect(escrowRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ sponsorId: null }),
      );
    });

    it('marks the escrow FAILED and rethrows when the contract call fails', async () => {
      const invokeError = new Error('simulation failed');
      soroban.invoke.mockRejectedValueOnce(invokeError);

      await expect(
        service.fund({
          amount: '10',
          asset: AssetType.XLM,
          funderAddress: 'G...',
          bountyId: 'bounty-1',
        }),
      ).rejects.toThrow(invokeError);

      const savedCalls = (
        escrowRepo.save.mock.calls as [Partial<Escrow>][]
      ).map((c) => c[0]);
      const last = savedCalls[savedCalls.length - 1];
      expect(last.status).toBe(EscrowStatus.FAILED);
      expect(last.metadata).toEqual({ error: 'simulation failed' });
      expect(savedCalls.some((e) => e.status === EscrowStatus.FAILED)).toBe(
        true,
      );
    });

    it('keeps the escrow PENDING with the tx hash when the poll times out (#527)', async () => {
      const pendingError = new SorobanPendingError('tx-abc');
      soroban.invoke.mockRejectedValueOnce(pendingError);

      await expect(
        service.fund({
          amount: '10',
          asset: AssetType.XLM,
          funderAddress: 'G...',
          bountyId: 'bounty-1',
        }),
      ).rejects.toThrow(pendingError);

      const savedCalls = (
        escrowRepo.save.mock.calls as [Partial<Escrow>][]
      ).map((c) => c[0]);
      const last = savedCalls[savedCalls.length - 1];
      expect(last.status).toBe(EscrowStatus.PENDING);
      expect(last.fundTxHash).toBe('tx-abc');
      expect(last.metadata).toEqual({
        pending: {
          txHash: 'tx-abc',
          at: expect.any(String),
        },
      });
      expect(savedCalls.every((e) => e.status !== EscrowStatus.FAILED)).toBe(
        true,
      );
    });

    it('keeps the escrow LOCKED when the on-chain call succeeded but the local write failed (#302, #42)', async () => {
      const saveError = new Error('connection terminated unexpectedly');
      // First save (the PENDING row) succeeds; the post-invoke save fails —
      // exactly the post-on-chain-success failure #42 describes.
      escrowRepo.save
        .mockResolvedValueOnce({ id: 'escrow-1' } as Partial<Escrow>)
        .mockRejectedValueOnce(saveError);

      await expect(
        service.fund({
          amount: '10',
          asset: AssetType.XLM,
          funderAddress: 'G...',
          bountyId: 'bounty-1',
        }),
      ).rejects.toThrow(saveError);

      // The row must never be marked FAILED: the funds really are locked.
      const savedCalls = (
        escrowRepo.save.mock.calls as [Partial<Escrow>][]
      ).map((c) => c[0]);
      expect(savedCalls.some((e) => e.status === EscrowStatus.FAILED)).toBe(
        false,
      );
      expect(savedCalls.every((e) => e.status !== EscrowStatus.FAILED)).toBe(
        true,
      );

      // The retry records the reconciliation marker (and keeps the LOCKED
      // status + tx hash) so a reconciliation job can find the row.
      const retry = savedCalls[savedCalls.length - 1];
      expect(retry.status).toBe(EscrowStatus.LOCKED);
      expect(retry.fundTxHash).toBe('tx-hash-123');
      expect(retry.metadata).toEqual({
        fund: {
          txHash: 'tx-hash-123',
          ledger: 42,
          returnValue: null,
          status: 'SUCCESS',
        },
        lastFailure: {
          operation: 'fund',
          error: 'connection terminated unexpectedly',
          at: expect.any(String),
        },
      });
    });

    it('surfaces the original error when the post-invoke retry also fails (#302)', async () => {
      // PENDING row persists, then every post-invoke write fails too.
      const saveError = new Error('pool exhausted');
      escrowRepo.save
        .mockResolvedValueOnce({ id: 'escrow-1' } as Partial<Escrow>)
        .mockRejectedValue(saveError);

      await expect(
        service.fund({
          amount: '10',
          asset: AssetType.XLM,
          funderAddress: 'G...',
          bountyId: 'bounty-1',
        }),
      ).rejects.toThrow(saveError);

      const savedCalls = (
        escrowRepo.save.mock.calls as [Partial<Escrow>][]
      ).map((c) => c[0]);
      expect(savedCalls.some((e) => e.status === EscrowStatus.FAILED)).toBe(
        false,
      );
      const retry = savedCalls[savedCalls.length - 1];
      expect(retry.status).toBe(EscrowStatus.LOCKED);
      expect(retry.fundTxHash).toBe('tx-hash-123');
      expect(retry.metadata).toEqual({
        fund: {
          txHash: 'tx-hash-123',
          ledger: 42,
          returnValue: null,
          status: 'SUCCESS',
        },
        lastFailure: {
          operation: 'fund',
          error: 'pool exhausted',
          at: expect.any(String),
        },
      });
    });

    // #841: each branch below deliberately reverses the obvious handling, so
    // every save is snapshotted (the service mutates one object in place) and
    // the status, metadata and propagated error are asserted exactly.
    describe('failure paths (#841)', () => {
      const input = {
        amount: '10',
        asset: AssetType.XLM,
        funderAddress: 'GFUNDER',
        bountyId: 'bounty-1',
        onChainIssueId: '77',
      };
      let snapshots: Partial<Escrow>[];
      // Fund metadata snapshots keep each attempt entry intact.
      const snapshot = (data: Partial<Escrow>) =>
        snapshots.push({
          ...data,
          metadata: data.metadata ? { ...data.metadata } : data.metadata,
        });

      beforeEach(() => {
        snapshots = [];
        escrowRepo.save.mockImplementation((data: Partial<Escrow>) => {
          snapshot(data);
          return Promise.resolve(data);
        });
      });

      it('records pending attempts and keeps PENDING (#527)', async () => {
        const pending = new SorobanPendingError('tx-pending');
        soroban.invoke.mockRejectedValueOnce(pending);

        await expect(service.fund(input)).rejects.toBe(pending);

        expect(snapshots.map((e) => e.status)).toEqual([
          EscrowStatus.PENDING,
          EscrowStatus.PENDING,
        ]);
        const last = snapshots[1];
        expect(last.fundTxHash).toBe('tx-pending');
        expect(last.lockedAt).toBeUndefined();
        expect(last.metadata).toEqual({
          attempts: [
            {
              attempt: 1,
              status: 'pending',
              txHash: 'tx-pending',
              at: expect.any(String),
            },
          ],
        });
      });

      it('generic invocation error: marks FAILED with the error message and rethrows the same error', async () => {
        const failure = new Error('simulation failed: bad args');
        soroban.invoke.mockRejectedValueOnce(failure);

        await expect(service.fund(input)).rejects.toBe(failure);

        expect(snapshots.map((e) => e.status)).toEqual([
          EscrowStatus.PENDING,
          EscrowStatus.FAILED,
        ]);
        const last = snapshots[1];
        expect(last.metadata).toEqual({
          attempts: [
            {
              attempt: 1,
              status: 'failed',
              error: 'simulation failed: bad args',
              at: expect.any(String),
            },
          ],
        });
        expect(last.fundTxHash).toBeUndefined();
        expect(last.lockedAt).toBeUndefined();
      });

      it('post-success save failure: keeps LOCKED with the fund result and lastFailure, rethrows the save error (#42)', async () => {
        const writeError = new Error('connection terminated unexpectedly');
        escrowRepo.save
          .mockImplementationOnce((data: Partial<Escrow>) => {
            snapshot(data);
            return Promise.resolve(data);
          })
          .mockImplementationOnce((data: Partial<Escrow>) => {
            snapshot(data);
            return Promise.reject(writeError);
          });

        await expect(service.fund(input)).rejects.toBe(writeError);

        expect(soroban.invoke).toHaveBeenCalledTimes(1);
        expect(snapshots.map((e) => e.status)).toEqual([
          EscrowStatus.PENDING,
          EscrowStatus.LOCKED,
          EscrowStatus.LOCKED,
        ]);
        const retry = snapshots[2];
        expect(retry.fundTxHash).toBe('tx-hash-123');
        expect(retry.lockedAt).toBeInstanceOf(Date);
        expect(retry.metadata).toEqual({
          attempts: [
            {
              attempt: 1,
              status: 'succeeded',
              result: {
                txHash: 'tx-hash-123',
                ledger: 42,
                returnValue: null,
                status: 'SUCCESS',
              },
              at: expect.any(String),
              saveError: 'connection terminated unexpectedly',
              saveFailedAt: expect.any(String),
            },
          ],
          lastFailure: {
            operation: 'fund',
            error: 'connection terminated unexpectedly',
            at: expect.any(String),
          },
        });
      });

      it('appends a pending attempt without discarding existing escrow metadata', async () => {
        escrowRepo.create.mockImplementationOnce(
          (data: Partial<Escrow>) => ({
            id: 'escrow-1',
            ...data,
            metadata: {
              audit: 'preserve-me',
              attempts: [{ attempt: 1, status: 'failed' }],
            },
          }),
        );
        soroban.invoke.mockRejectedValueOnce(
          new SorobanPendingError('tx-second-attempt'),
        );

        await expect(service.fund(input)).rejects.toBeInstanceOf(
          SorobanPendingError,
        );

        expect(snapshots[1].metadata).toEqual({
          audit: 'preserve-me',
          attempts: [
            { attempt: 1, status: 'failed' },
            {
              attempt: 2,
              status: 'pending',
              txHash: 'tx-second-attempt',
              at: expect.any(String),
            },
          ],
        });
      });

      it('post-success save failure: the original error propagates even when the lastFailure write also fails', async () => {
        const writeError = new Error('pool exhausted');
        escrowRepo.save
          .mockImplementationOnce((data: Partial<Escrow>) =>
            Promise.resolve(data),
          )
          .mockRejectedValueOnce(writeError)
          .mockRejectedValueOnce(new Error('second failure'));

        await expect(service.fund(input)).rejects.toBe(writeError);
        expect(escrowRepo.save).toHaveBeenCalledTimes(3);
      });
    });

    it.each([
      '0',
      '-1',
      '1e3',
      '1,000',
      'not-a-number',
      '1.00000001',
      '100000000.0000001',
    ])(
      'rejects malformed amount %s before escrow creation or chain calls',
      async (amount) => {
        await expect(
          service.fund({
            amount,
            asset: AssetType.USDC,
            funderAddress: 'G...FUNDER',
          }),
        ).rejects.toThrow(BadRequestException);

        expect(escrowRepo.create).not.toHaveBeenCalled();
        expect(escrowRepo.save).not.toHaveBeenCalled();
        expect(soroban.invoke).not.toHaveBeenCalled();
      },
    );

    it('rejects unsupported assets before escrow creation or chain calls', async () => {
      await expect(
        service.fund({
          amount: '10.0000000',
          asset: 'BTC' as AssetType,
          funderAddress: 'G...FUNDER',
        }),
      ).rejects.toThrow(BadRequestException);

      expect(escrowRepo.create).not.toHaveBeenCalled();
      expect(escrowRepo.save).not.toHaveBeenCalled();
      expect(soroban.invoke).not.toHaveBeenCalled();
    });

    it('rejects funding with no parent (bounty/milestone/pool) set at all', async () => {
      await expect(
        service.fund({
          amount: '10.0000000',
          asset: AssetType.USDC,
          funderAddress: 'G...FUNDER',
        }),
      ).rejects.toThrow(
        'Exactly one of bountyId, milestoneId, or maintenancePoolId is required',
      );

      expect(escrowRepo.create).not.toHaveBeenCalled();
      expect(soroban.invoke).not.toHaveBeenCalled();
    });

    it('rejects funding with more than one parent set', async () => {
      await expect(
        service.fund({
          amount: '10.0000000',
          asset: AssetType.USDC,
          funderAddress: 'G...FUNDER',
          bountyId: 'bounty-1',
          milestoneId: 'milestone-1',
        }),
      ).rejects.toThrow(
        'Exactly one of bountyId, milestoneId, or maintenancePoolId is required',
      );

      expect(escrowRepo.create).not.toHaveBeenCalled();
      expect(soroban.invoke).not.toHaveBeenCalled();
    });
  });

  describe('release', () => {
    it('rejects releasing an escrow that is not LOCKED', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-2',
        status: EscrowStatus.PENDING,
        amount: '10',
        asset: AssetType.USDC,
      });

      await expect(service.release('escrow-2', 'GRECIPIENT')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('releases a LOCKED escrow and records a Payment', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-3',
        status: EscrowStatus.LOCKED,
        amount: '50',
        asset: AssetType.USDC,
        bountyId: 'bounty-3',
        onChainId: '9100',
      });

      const escrow = await service.release('escrow-3', 'GRECIPIENT', 'user-1');

      expect(escrow.status).toBe(EscrowStatus.RELEASED);
      // Distinct from releasePartial's 'release_partial' method name (#159).
      // A single recipient is the degenerate [(addr, 10_000)] case of the
      // release() recipients vector (#161).
      expect(soroban.invoke).toHaveBeenCalledWith(
        'release',
        [u64(9100n), recipientsArg([['GRECIPIENT', TOTAL_BASIS_POINTS]])],
        {},
      );
      expect(paymentRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          recipientAddress: 'GRECIPIENT',
          amount: '50',
        }),
      );
    });

    it('records net payout and protocol fee as separate ledger entries', async () => {
      soroban.getProtocolFeeBps.mockResolvedValue(250);
      const escrow = {
        id: 'escrow-fee',
        status: EscrowStatus.LOCKED,
        amount: '50.0000000',
        asset: AssetType.USDC,
        protocolFeeAmount: '0.0000000',
        bountyId: 'bounty-fee',
      };
      escrowRepo.findOne.mockResolvedValue(escrow);

      await service.release('escrow-fee', 'GRECIPIENT');

      expect(escrow.protocolFeeAmount).toBe('1.2500000');
      expect(paymentRepo.save).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          amount: '48.7500000',
          isProtocolFee: false,
        }),
      );
      expect(paymentRepo.save).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          amount: '1.2500000',
          isProtocolFee: true,
          recipientAddress: 'GTREASURY',
        }),
      );
    });

    it('marks dry-run release and payment records as DRY_RUN', async () => {
      soroban.dryRunEnabled = true;
      soroban.invoke.mockResolvedValueOnce({
        txHash: 'dry-run-release-123',
        ledger: null,
        returnValue: null,
        status: 'DRY_RUN',
      });
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-dry-run',
        status: EscrowStatus.DRY_RUN,
        amount: '10.0000000',
        asset: AssetType.USDC,
        bountyId: 'bounty-dry-run',
      });

      const escrow = await service.release('escrow-dry-run', 'GRECIPIENT');

      expect(escrow.status).toBe(EscrowStatus.DRY_RUN);
      expect(escrow.releasedAt).toBeNull();
      expect(paymentRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: PaymentStatus.DRY_RUN }),
      );
    });

    it('writes the escrow status and the Payment in one transaction (#154)', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-3',
        status: EscrowStatus.LOCKED,
        amount: '50',
        asset: AssetType.USDC,
        bountyId: 'bounty-3',
      });

      await service.release('escrow-3', 'GRECIPIENT', 'user-1');

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    });

    it('rejects a recipientId with no matching user before invoking Soroban (#154)', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-3',
        status: EscrowStatus.LOCKED,
        amount: '50',
        asset: AssetType.USDC,
        bountyId: 'bounty-3',
      });
      userRepo.find.mockResolvedValue([]);

      await expect(
        service.release('escrow-3', 'GRECIPIENT', 'ghost-user'),
      ).rejects.toThrow(BadRequestException);
      expect(soroban.invoke).not.toHaveBeenCalled();
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('propagates a Payment-insert failure out of the transaction (#154)', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-3',
        status: EscrowStatus.LOCKED,
        amount: '50',
        asset: AssetType.USDC,
        bountyId: 'bounty-3',
      });
      paymentRepo.save.mockRejectedValueOnce(new Error('FK violation'));

      await expect(
        service.release('escrow-3', 'GRECIPIENT', 'user-1'),
      ).rejects.toThrow('FK violation');
    });
  });

  describe('releasePartial', () => {
    const lockedEscrow = () => ({
      id: 'escrow-partial',
      status: EscrowStatus.LOCKED,
      amount: '100.0000000',
      asset: AssetType.USDC,
      milestoneId: 'milestone-1',
      onChainId: '9100',
    });

    it('releases part of a LOCKED escrow and records a Payment while it stays LOCKED below the total', async () => {
      const escrow = lockedEscrow();
      escrowRepo.findOne.mockResolvedValue(escrow);
      paymentRepo.find.mockResolvedValue([]);

      const payment = await service.releasePartial(
        'escrow-partial',
        '30.0000000',
        'GRECIPIENT',
        'user-1',
      );

      expect(soroban.invoke).toHaveBeenCalledWith(
        'release_partial',
        [scString('milestone-1'), address('GRECIPIENT'), 300_000_000n],
        {},
      );
      expect(paymentRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          escrowId: 'escrow-partial',
          recipientId: 'user-1',
          recipientAddress: 'GRECIPIENT',
          amount: '30.0000000',
          asset: AssetType.USDC,
          status: PaymentStatus.CONFIRMED,
        }),
      );
      expect(payment.amount).toBe('30.0000000');
      expect(escrow.status).toBe(EscrowStatus.LOCKED);
      expect(escrowRepo.save).not.toHaveBeenCalled();
    });

    it('flips the escrow to RELEASED when a single partial release covers the full amount', async () => {
      escrowRepo.findOne.mockResolvedValue(lockedEscrow());
      paymentRepo.find.mockResolvedValue([]);

      await service.releasePartial(
        'escrow-partial',
        '100.0000000',
        'GRECIPIENT',
      );

      expect(escrowRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'escrow-partial',
          status: EscrowStatus.RELEASED,
          releaseTxHash: 'tx-hash-123',
        }),
      );
    });

    it('completes a partial-then-partial sequence only once the cumulative total reaches the amount', async () => {
      escrowRepo.findOne.mockResolvedValue(lockedEscrow());
      paymentRepo.find
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ amount: '40.0000000' }]);

      await service.releasePartial('escrow-partial', '40.0000000', 'GA');
      expect(escrowRepo.save).not.toHaveBeenCalled();

      await service.releasePartial('escrow-partial', '60.0000000', 'GB');

      expect(soroban.invoke).toHaveBeenNthCalledWith(
        2,
        'release_partial',
        ['milestone-1', 'GB', 600_000_000n],
        {},
      );
      expect(escrowRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          status: EscrowStatus.RELEASED,
          releasedAt: expect.any(Date),
        }),
      );
    });

    it('rejects a release that would exceed the remaining balance after prior partials', async () => {
      escrowRepo.findOne.mockResolvedValue(lockedEscrow());
      paymentRepo.find.mockResolvedValue([{ amount: '50.0000000' }]);

      await expect(
        service.releasePartial('escrow-partial', '60.0000000', 'GRECIPIENT'),
      ).rejects.toThrow(BadRequestException);

      expect(soroban.invoke).not.toHaveBeenCalled();
      expect(paymentRepo.save).not.toHaveBeenCalled();
      expect(escrowRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('pessimistic row locking (#303)', () => {
    const lockedEscrow = {
      id: 'escrow-locked',
      status: EscrowStatus.LOCKED,
      amount: '100.0000000',
      asset: AssetType.USDC,
      bountyId: 'bounty-1',
      onChainId: '9100',
    };

    it('reads the escrow with a pessimistic_write lock inside a transaction', async () => {
      escrowRepo.findOne.mockResolvedValue({ ...lockedEscrow });
      paymentRepo.find.mockResolvedValue([]);

      await service.release('escrow-locked', 'GRECIPIENT', 'user-1');

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(dataSource.manager.findOne).toHaveBeenCalledWith(Escrow, {
        where: { id: 'escrow-locked' },
        lock: { mode: 'pessimistic_write' },
      });
    });

    it('holds the lock across the contract invocation and the ledger writes', async () => {
      escrowRepo.findOne.mockResolvedValue({ ...lockedEscrow });
      paymentRepo.find.mockResolvedValue([]);
      const order: string[] = [];
      dataSource.manager.findOne.mockImplementation(async () => {
        order.push('locked-read');
        return { ...lockedEscrow };
      });
      soroban.invoke.mockImplementation(async () => {
        order.push('invoke');
        return {
          txHash: 'tx-1',
          ledger: 1,
          returnValue: null,
          status: 'SUCCESS',
        };
      });
      paymentRepo.save.mockImplementation(async (data: Partial<Payment>) => {
        order.push('payment-write');
        return data as Payment;
      });

      await service.release('escrow-locked', 'GRECIPIENT', 'user-1');

      expect(order).toEqual(['locked-read', 'invoke', 'payment-write']);
    });

    it('rejects a non-LOCKED escrow found under the lock', async () => {
      escrowRepo.findOne.mockResolvedValue({
        ...lockedEscrow,
        status: EscrowStatus.RELEASED,
      });

      await expect(
        service.release('escrow-locked', 'GRECIPIENT'),
      ).rejects.toThrow(BadRequestException);
      expect(soroban.invoke).not.toHaveBeenCalled();
      expect(paymentRepo.save).not.toHaveBeenCalled();
    });

    it('locks splitRelease against concurrent split payouts of the same escrow', async () => {
      escrowRepo.findOne.mockResolvedValue({ ...lockedEscrow });

      await service.splitRelease('escrow-locked', [
        { recipientAddress: 'GA', percentage: 50 },
        { recipientAddress: 'GB', percentage: 50 },
      ]);

      expect(dataSource.manager.findOne).toHaveBeenCalledWith(Escrow, {
        where: { id: 'escrow-locked' },
        lock: { mode: 'pessimistic_write' },
      });
      // One atomic span now: the second transaction no longer exists (#154).
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    });

    it('locks releasePartial and reads prior payments under that lock', async () => {
      escrowRepo.findOne.mockResolvedValue({
        ...lockedEscrow,
        milestoneId: 'milestone-1',
      });
      paymentRepo.find.mockResolvedValue([]);

      await service.releasePartial('escrow-locked', '10.0000000', 'GRECIPIENT');

      expect(dataSource.manager.findOne).toHaveBeenCalledWith(Escrow, {
        where: { id: 'escrow-locked' },
        lock: { mode: 'pessimistic_write' },
      });
      expect(dataSource.manager.find).toHaveBeenCalledWith(Payment, {
        where: { escrowId: 'escrow-locked' },
      });
    });

    it('rejects releasePartial when amount exceeds remaining escrow balance (#971)', async () => {
      escrowRepo.findOne.mockResolvedValue({
        ...lockedEscrow,
        amount: '100.0000000',
        milestoneId: 'milestone-1',
      });
      paymentRepo.find.mockResolvedValue([
        { amount: '70.0000000', isProtocolFee: false },
      ]);

      await expect(
        service.releasePartial('escrow-locked', '35.0000000', 'GRECIPIENT'),
      ).rejects.toThrow(BadRequestException);
      expect(soroban.invoke).not.toHaveBeenCalled();
    });

    it('reuses a caller-supplied transaction manager instead of opening a second one', async () => {
      escrowRepo.findOne.mockResolvedValue({ ...lockedEscrow });
      paymentRepo.find.mockResolvedValue([]);

      await service.releasePartial(
        'escrow-locked',
        '10.0000000',
        'GRECIPIENT',
        undefined,
        dataSource.manager,
      );

      // #254: the lock and the caller's writes share the caller's transaction.
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(dataSource.manager.findOne).toHaveBeenCalledWith(Escrow, {
        where: { id: 'escrow-locked' },
        lock: { mode: 'pessimistic_write' },
      });
    });

    it('locks poolWithdraw with a pessimistic_write lock (#738)', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-pool',
        status: EscrowStatus.LOCKED,
        amount: '500.0000000',
        asset: AssetType.USDC,
        maintenancePoolId: 'pool-1',
        onChainId: '3303',
      });

      await service.poolWithdraw('escrow-pool', '10.0000000', 'GRECIPIENT');

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(dataSource.manager.findOne).toHaveBeenCalledWith(Escrow, {
        where: { id: 'escrow-pool' },
        lock: { mode: 'pessimistic_write' },
      });
    });

    it('debits the pool under lock before invoking withdraw (#760)', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-pool',
        status: EscrowStatus.LOCKED,
        amount: '500.0000000',
        asset: AssetType.USDC,
        maintenancePoolId: 'pool-1',
        onChainId: '3303',
      });
      const order: string[] = [];
      dataSource.manager.findOne.mockImplementation(async () => {
        order.push('locked-read');
        return {
          id: 'escrow-pool',
          status: EscrowStatus.LOCKED,
          amount: '500.0000000',
          asset: AssetType.USDC,
          maintenancePoolId: 'pool-1',
          onChainId: '3303',
        };
      });
      soroban.invoke.mockImplementation(async () => {
        order.push('withdraw');
        return {
          txHash: 'tx-1',
          ledger: 1,
          returnValue: null,
          status: 'SUCCESS',
        };
      });
      const debitPoolBalance = jest.fn(async () => {
        order.push('balance-debit');
      });

      await service.poolWithdraw(
        'escrow-pool',
        '10.0000000',
        'GRECIPIENT',
        undefined,
        undefined,
        debitPoolBalance,
      );

      expect(debitPoolBalance).toHaveBeenCalledWith(dataSource.manager);
      expect(order).toEqual(['locked-read', 'balance-debit', 'withdraw']);
    });

    it('does not invoke withdraw when the locked pool balance debit fails', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-pool',
        status: EscrowStatus.LOCKED,
        amount: '500.0000000',
        asset: AssetType.USDC,
        maintenancePoolId: 'pool-1',
        onChainId: '3303',
      });
      const debitError = new BadRequestException('pool balance is insufficient');
      const debitPoolBalance = jest.fn().mockRejectedValue(debitError);

      await expect(
        service.poolWithdraw(
          'escrow-pool',
          '10.0000000',
          'GRECIPIENT',
          undefined,
          undefined,
          debitPoolBalance,
        ),
      ).rejects.toBe(debitError);
      expect(soroban.invoke).not.toHaveBeenCalled();
    });

    it('writes the poolWithdraw Payment through the transaction manager (#738)', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-pool',
        status: EscrowStatus.LOCKED,
        amount: '500.0000000',
        asset: AssetType.USDC,
        maintenancePoolId: 'pool-1',
        onChainId: '3303',
      });

      await service.poolWithdraw('escrow-pool', '10.0000000', 'GRECIPIENT');

      // manager.save(Payment, ...) delegates to paymentRepo.save in the mock,
      // so paymentRepo.save carries the saved Payment data.
      expect(dataSource.manager.save).toHaveBeenCalledWith(
        Payment,
        expect.objectContaining({
          escrowId: 'escrow-pool',
          recipientAddress: 'GRECIPIENT',
          amount: '10.0000000',
          status: PaymentStatus.CONFIRMED,
        }),
      );
    });

    it('records invocation failures through the locking manager, not a second connection', async () => {
      escrowRepo.findOne.mockResolvedValue({ ...lockedEscrow });
      paymentRepo.find.mockResolvedValue([]);
      soroban.invoke.mockRejectedValueOnce(new Error('simulation failed'));

      await expect(
        service.release('escrow-locked', 'GRECIPIENT'),
      ).rejects.toThrow('simulation failed');

      // Saved via the manager — a second-connection write would deadlock on
      // the row lock this call holds.
      expect(dataSource.manager.save).toHaveBeenCalledWith(
        Escrow,
        expect.objectContaining({
          metadata: expect.objectContaining({
            lastFailure: expect.objectContaining({ operation: 'release' }),
          }),
        }),
      );
    });
  });

  describe('refund', () => {
    it('locks the escrow before refunding (#760)', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-refund',
        status: EscrowStatus.LOCKED,
        amount: '10.0000000',
        asset: AssetType.USDC,
        onChainId: '7007',
      });

      await service.refund('escrow-refund');

      expect(dataSource.manager.findOne).toHaveBeenCalledWith(Escrow, {
        where: { id: 'escrow-refund' },
        lock: { mode: 'pessimistic_write' },
      });
    });

    it('rejects refunding an escrow that is not LOCKED', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-pending',
        status: EscrowStatus.PENDING,
        amount: '10',
        asset: AssetType.USDC,
      });

      await expect(service.refund('escrow-pending')).rejects.toThrow(
        BadRequestException,
      );
      expect(soroban.invoke).not.toHaveBeenCalled();
    });

    it('refunds a LOCKED escrow to the original funder', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-refund',
        status: EscrowStatus.LOCKED,
        amount: '25.0000000',
        asset: AssetType.USDC,
        bountyId: 'bounty-7',
        onChainId: '7007',
      });

      const escrow = await service.refund('escrow-refund');

      expect(soroban.invoke).toHaveBeenCalledWith('refund', [u64(7007n)], {});
      expect(escrow.status).toBe(EscrowStatus.REFUNDED);
      expect(escrow.refundTxHash).toBe('tx-hash-123');
      expect(escrow.refundedAt).toBeInstanceOf(Date);
    });
  });

  describe('poolWithdraw (#163)', () => {
    const lockedPoolEscrow = () => ({
      id: 'escrow-pool',
      status: EscrowStatus.LOCKED,
      amount: '500.0000000',
      asset: AssetType.USDC,
      maintenancePoolId: 'pool-1',
      onChainId: '3303',
    });

    it('rejects a withdraw against an escrow that is not LOCKED', async () => {
      escrowRepo.findOne.mockResolvedValue({
        ...lockedPoolEscrow(),
        status: EscrowStatus.PENDING,
      });

      await expect(
        service.poolWithdraw('escrow-pool', '10.0000000', 'GRECIPIENT'),
      ).rejects.toThrow(BadRequestException);

      expect(soroban.invoke).not.toHaveBeenCalled();
      expect(paymentRepo.save).not.toHaveBeenCalled();
    });

    it.each(['0', '-1', 'not-a-number', '1.00000001'])(
      'rejects a malformed amount %s before any chain call',
      async (amount) => {
        escrowRepo.findOne.mockResolvedValue(lockedPoolEscrow());

        await expect(
          service.poolWithdraw('escrow-pool', amount, 'GRECIPIENT'),
        ).rejects.toThrow(BadRequestException);

        expect(soroban.invoke).not.toHaveBeenCalled();
        expect(paymentRepo.save).not.toHaveBeenCalled();
      },
    );

    it('rejects a recipientId whose address does not match the user on file (#92)', async () => {
      escrowRepo.findOne.mockResolvedValue(lockedPoolEscrow());
      userRepo.find.mockResolvedValue([
        { id: 'user-1', stellarAddress: 'GSOMEONEELSE' },
      ]);

      await expect(
        service.poolWithdraw(
          'escrow-pool',
          '10.0000000',
          'GRECIPIENT',
          'user-1',
        ),
      ).rejects.toThrow(BadRequestException);

      expect(soroban.invoke).not.toHaveBeenCalled();
      expect(paymentRepo.save).not.toHaveBeenCalled();
    });

    it('rejects a recipientId that does not correspond to a known user (#92)', async () => {
      escrowRepo.findOne.mockResolvedValue(lockedPoolEscrow());
      userRepo.find.mockResolvedValue([]);

      await expect(
        service.poolWithdraw(
          'escrow-pool',
          '10.0000000',
          'GRECIPIENT',
          'user-ghost',
        ),
      ).rejects.toThrow(/does not correspond to a known user/i);

      expect(soroban.invoke).not.toHaveBeenCalled();
    });

    it('invokes pool withdraw with a u64 key, full-share recipient vector and stroops', async () => {
      escrowRepo.findOne.mockResolvedValue(lockedPoolEscrow());
      userRepo.find.mockResolvedValue([
        { id: 'user-1', stellarAddress: 'GRECIPIENT' },
      ]);

      const payment = await service.poolWithdraw(
        'escrow-pool',
        '10.0000000',
        'GRECIPIENT',
        'user-1',
      );

      // The pool ABI accepts the recipient as a basis-point vector and keeps
      // the escrow row LOCKED against its live balance.
      expect(soroban.invoke).toHaveBeenCalledWith(
        'withdraw',
        [
          u64(3303n),
          recipientsArg([['GRECIPIENT', TOTAL_BASIS_POINTS]]),
          100_000_000n,
        ],
        {},
      );
      expect(paymentRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          escrowId: 'escrow-pool',
          recipientId: 'user-1',
          recipientAddress: 'GRECIPIENT',
          amount: '10.0000000',
          asset: AssetType.USDC,
          status: PaymentStatus.CONFIRMED,
          txHash: 'tx-hash-123',
        }),
      );
      expect(payment.amount).toBe('10.0000000');
    });

    it('leaves the escrow row LOCKED after a withdraw (pool is not closed out)', async () => {
      escrowRepo.findOne.mockResolvedValue(lockedPoolEscrow());

      await service.poolWithdraw('escrow-pool', '10.0000000', 'GRECIPIENT');

      expect(escrowRepo.save).not.toHaveBeenCalled();
    });

    it('records a failed withdraw via the invokeOnLockedEscrow failure path (#89) and keeps the escrow LOCKED', async () => {
      const escrow = lockedPoolEscrow();
      escrowRepo.findOne.mockResolvedValue(escrow);
      soroban.invoke.mockRejectedValueOnce(
        new Error('withdraw simulation failed'),
      );

      await expect(
        service.poolWithdraw('escrow-pool', '10.0000000', 'GRECIPIENT'),
      ).rejects.toThrow('withdraw simulation failed');

      expect(escrowRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'escrow-pool',
          metadata: expect.objectContaining({
            lastFailure: expect.objectContaining({
              operation: 'poolWithdraw',
              error: 'withdraw simulation failed',
            }),
          }),
        }),
      );
      expect(escrow.status).toBe(EscrowStatus.LOCKED);
      expect(paymentRepo.save).not.toHaveBeenCalled();
    });
  });

  describe('contract targeting (#157)', () => {
    it('persists the escrow contract id on a bounty escrow and targets it on fund', async () => {
      soroban.escrowContractId = 'CESCROW';
      soroban.maintenancePoolContractId = 'CESCROW';

      const escrow = await service.fund({
        amount: '100.0000000',
        asset: AssetType.USDC,
        funderAddress: 'GFUNDER',
        bountyId: 'bounty-1',
      });

      expect(escrow.contractId).toBe('CESCROW');
      expect(soroban.invoke).toHaveBeenCalledWith('fund', expect.any(Array), {
        contractId: 'CESCROW',
      });
    });

    it('targets the maintenance-pool contract for a pool escrow', async () => {
      soroban.escrowContractId = 'CESCROW';
      soroban.maintenancePoolContractId = 'CPOOL';

      const escrow = await service.fund({
        amount: '100.0000000',
        asset: AssetType.USDC,
        funderAddress: 'GFUNDER',
        maintenancePoolId: 'pool-1',
      });

      expect(escrow.contractId).toBe('CPOOL');
      expect(soroban.invoke).toHaveBeenCalledWith('fund', expect.any(Array), {
        contractId: 'CPOOL',
      });
    });

    it('reuses the escrow row contract id on a later release', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-pinned',
        status: EscrowStatus.LOCKED,
        amount: '10',
        asset: AssetType.USDC,
        bountyId: 'bounty-9',
        contractId: 'CPINNED',
      });

      await service.release('escrow-pinned', 'GRECIPIENT', 'user-1');

      expect(soroban.invoke).toHaveBeenCalledWith(
        'release',
        // issue_id is still u64-wrapped on the pinned-contract path (#301).
        [
          { __sorobanU64: expect.any(BigInt) as bigint },
          recipientsArg([['GRECIPIENT', TOTAL_BASIS_POINTS]]),
        ],
        { contractId: 'CPINNED' },
      );
    });
  });

  describe('assertValidSplits / splitRelease', () => {
    it('throws when percentages do not sum to 100', () => {
      expect(() =>
        service.assertValidSplits([
          { recipientAddress: 'G1', percentage: 40 },
          { recipientAddress: 'G2', percentage: 40 },
        ]),
      ).toThrow(BadRequestException);
    });

    it('accepts percentages that sum to 100 within tolerance', () => {
      expect(() =>
        service.assertValidSplits([
          { recipientAddress: 'G1', percentage: 40 },
          { recipientAddress: 'G2', percentage: 40 },
          { recipientAddress: 'G3', percentage: 20 },
        ]),
      ).not.toThrow();
    });

    it('splits a released escrow proportionally across recipients', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-4',
        status: EscrowStatus.LOCKED,
        amount: '100',
        asset: AssetType.USDC,
        bountyId: 'bounty-4',
      });

      const payments = await service.splitRelease('escrow-4', [
        { recipientAddress: 'GFRONTEND', percentage: 40 },
        { recipientAddress: 'GBACKEND', percentage: 40 },
        { recipientAddress: 'GTEST', percentage: 20 },
      ]);

      expect(payments).toHaveLength(3);
      expect(payments[0].amount).toBe('40.0000000');
      expect(payments[1].amount).toBe('40.0000000');
      expect(payments[2].amount).toBe('20.0000000');
    });

    it('keeps recipient payouts plus the separate fee equal to the gross escrow', async () => {
      soroban.getProtocolFeeBps.mockResolvedValue(250);
      const escrow = {
        id: 'escrow-split-fee',
        status: EscrowStatus.LOCKED,
        amount: '100.0000000',
        protocolFeeAmount: '0.0000000',
        asset: AssetType.USDC,
        bountyId: 'bounty-split-fee',
      };
      escrowRepo.findOne.mockResolvedValue(escrow);

      const payments = await service.splitRelease('escrow-split-fee', [
        { recipientAddress: 'GA', percentage: 50 },
        { recipientAddress: 'GB', percentage: 50 },
      ]);
      const payoutStroops = payments.reduce(
        (sum, payment) => sum + amountToStroops(payment.amount),
        0n,
      );
      const feePayment = paymentRepo.save.mock.calls
        .map(([payment]) => payment as Payment)
        .find((payment) => payment.isProtocolFee);

      expect(escrow.protocolFeeAmount).toBe('2.5000000');
      expect(feePayment?.amount).toBe('2.5000000');
      expect(payoutStroops + amountToStroops(feePayment!.amount)).toBe(
        amountToStroops(escrow.amount),
      );
    });

    it('records split amounts that sum to exactly escrow.amount in stroops (#43)', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-uneven',
        status: EscrowStatus.LOCKED,
        amount: '100.0000000',
        asset: AssetType.USDC,
        bountyId: 'bounty-uneven',
      });

      const payments = await service.splitRelease('escrow-uneven', [
        { recipientAddress: 'GA', percentage: 33.33 },
        { recipientAddress: 'GB', percentage: 33.33 },
        { recipientAddress: 'GC', percentage: 33.34 },
      ]);

      const totalStroops = payments.reduce(
        (sum, p) => sum + BigInt(Math.round(Number(p.amount) * 1e7)),
        0n,
      );
      expect(totalStroops).toBe(1_000_000_000n);
    });

    it('calls the contract release entrypoint with (issue_id, Vec<(Address, u32)>) whose bps sum to 10,000 (#161)', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-bps',
        status: EscrowStatus.LOCKED,
        amount: '100.0000000',
        asset: AssetType.USDC,
        bountyId: 'bounty-bps',
        onChainId: '8801',
      });

      await service.splitRelease('escrow-bps', [
        { recipientAddress: 'GA', percentage: 33.333 },
        { recipientAddress: 'GB', percentage: 33.333 },
        { recipientAddress: 'GC', percentage: 33.334 },
      ]);

      const [method, args] = soroban.invoke.mock.calls[0] as [
        string,
        unknown[],
      ];
      expect(method).toBe('release');
      expect(args[0]).toEqual(u64(8801n));
      const recipients = args[1] as Array<[string, number]>;
      expect(recipients.map((r) => r[0])).toEqual(['GA', 'GB', 'GC']);
      expect(recipients.reduce((sum, r) => sum + r[1], 0)).toBe(10_000);
    });

    it('keeps the u64 key and records failures through the locking manager (#485)', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-485',
        status: EscrowStatus.LOCKED,
        amount: '100',
        asset: AssetType.USDC,
        bountyId: 'bounty-485',
        onChainId: '4850',
      });
      paymentRepo.find.mockResolvedValue([]);
      soroban.invoke.mockRejectedValueOnce(new Error('simulation failed'));

      await expect(
        service.splitRelease('escrow-485', [
          { recipientAddress: 'GA', percentage: 50 },
          { recipientAddress: 'GB', percentage: 50 },
        ]),
      ).rejects.toThrow('simulation failed');

      // Both halves of the #301 / #303 merge must survive in invokeRelease.
      const [, args] = soroban.invoke.mock.calls[0] as [string, unknown[]];
      expect(args[0]).toEqual(u64(4850n));
      expect(dataSource.manager.save).toHaveBeenCalledWith(
        Escrow,
        expect.objectContaining({
          metadata: expect.objectContaining({
            lastFailure: expect.objectContaining({ operation: 'splitRelease' }),
          }),
        }),
      );
    });

    it('never invokes a split_release method (#161)', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-4',
        status: EscrowStatus.LOCKED,
        amount: '100',
        asset: AssetType.USDC,
        bountyId: 'bounty-4',
        onChainId: '4004',
      });

      await service.splitRelease('escrow-4', [
        { recipientAddress: 'GA', percentage: 50 },
        { recipientAddress: 'GB', percentage: 50 },
      ]);

      const methods = soroban.invoke.mock.calls.map((c) => c[0]);
      expect(methods).not.toContain('split_release');
    });
  });

  describe('release convergence (#161)', () => {
    it('releases a single recipient as the degenerate [(addr, 10000)] split', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-solo',
        status: EscrowStatus.LOCKED,
        amount: '50',
        asset: AssetType.USDC,
        bountyId: 'bounty-3',
        onChainId: '3003',
      });

      await service.release('escrow-solo', 'GRECIPIENT', 'user-1');

      expect(soroban.invoke).toHaveBeenCalledWith(
        'release',
        [u64(3003n), recipientsArg([['GRECIPIENT', 10_000]])],
        {},
      );
    });

    it('writes the escrow status and every recipient Payment in one transaction (#154)', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-4',
        status: EscrowStatus.LOCKED,
        amount: '100',
        asset: AssetType.USDC,
        bountyId: 'bounty-4',
      });

      await service.splitRelease('escrow-4', [
        { recipientAddress: 'GA', percentage: 50 },
        { recipientAddress: 'GB', percentage: 50 },
      ]);

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    });

    it('propagates a mid-loop Payment failure out of the split transaction (#154)', async () => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-4',
        status: EscrowStatus.LOCKED,
        amount: '100',
        asset: AssetType.USDC,
        bountyId: 'bounty-4',
      });
      paymentRepo.save
        .mockResolvedValueOnce({ id: 'payment-1' })
        .mockRejectedValueOnce(new Error('FK violation on recipient 2'));

      await expect(
        service.splitRelease('escrow-4', [
          { recipientAddress: 'GA', percentage: 50 },
          { recipientAddress: 'GB', percentage: 50 },
        ]),
      ).rejects.toThrow('FK violation on recipient 2');
    });
  });

  describe('reconcileSplitResult divergence → queryable state (#814)', () => {
    beforeEach(() => {
      escrowRepo.findOne.mockResolvedValue({
        id: 'escrow-reconcile',
        status: EscrowStatus.LOCKED,
        amount: '100.0000000',
        asset: AssetType.USDC,
        bountyId: 'bounty-reconcile',
      });
    });

    it('sets status to RECONCILIATION_PENDING when returnValue diverges from recorded total', async () => {
      // Contract reports 999_000_000 stroops but we recorded 1_000_000_000.
      soroban.invoke.mockResolvedValueOnce({
        txHash: 'tx-diverge',
        ledger: 99,
        returnValue: 999_000_000n,
        status: 'SUCCESS',
      });

      await service.splitRelease('escrow-reconcile', [
        { recipientAddress: 'GA', percentage: 50 },
        { recipientAddress: 'GB', percentage: 50 },
      ]);

      const saved = escrowRepo.save.mock.calls[0]?.[0] as any;
      expect(saved?.status).toBe(EscrowStatus.RECONCILIATION_PENDING);
    });

    it('writes metadata.reconciliation with returned and recorded stroops on divergence', async () => {
      soroban.invoke.mockResolvedValueOnce({
        txHash: 'tx-diverge-2',
        ledger: 100,
        returnValue: 999_000_000n,
        status: 'SUCCESS',
      });

      await service.splitRelease('escrow-reconcile', [
        { recipientAddress: 'GA', percentage: 50 },
        { recipientAddress: 'GB', percentage: 50 },
      ]);

      const saved = escrowRepo.save.mock.calls[0]?.[0] as any;
      expect(saved?.metadata?.reconciliation).toMatchObject({
        returnedStroops: '999000000',
        recordedStroops: '1000000000',
        resolved: false,
      });
    });

    it('sets status to RELEASED (not RECONCILIATION_PENDING) when returnValue is null', async () => {
      // returnValue: null is the current contract behaviour — no divergence.
      soroban.invoke.mockResolvedValueOnce({
        txHash: 'tx-ok',
        ledger: 101,
        returnValue: null,
        status: 'SUCCESS',
      });

      await service.splitRelease('escrow-reconcile', [
        { recipientAddress: 'GA', percentage: 50 },
        { recipientAddress: 'GB', percentage: 50 },
      ]);

      const saved = escrowRepo.save.mock.calls[0]?.[0] as any;
      expect(saved?.status).toBe(EscrowStatus.RELEASED);
      expect(saved?.metadata?.reconciliation).toBeUndefined();
    });

    it('sets status to RELEASED when returnValue matches the recorded total', async () => {
      soroban.invoke.mockResolvedValueOnce({
        txHash: 'tx-match',
        ledger: 102,
        returnValue: 1_000_000_000n,
        status: 'SUCCESS',
      });

      await service.splitRelease('escrow-reconcile', [
        { recipientAddress: 'GA', percentage: 50 },
        { recipientAddress: 'GB', percentage: 50 },
      ]);

      const saved = escrowRepo.save.mock.calls[0]?.[0] as any;
      expect(saved?.status).toBe(EscrowStatus.RELEASED);
    });
  });
});
