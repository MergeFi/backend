import { AssetType, EscrowStatus, PaymentStatus } from '../common/enums';
import { Escrow, Payment } from '../common/entities';
import { EscrowService } from './escrow.service';
import { SorobanClientService } from './soroban-client.service';

/**
 * Integration tests covering full escrow fund -> release and fund -> refund
 * lifecycles with a mocked SorobanClientService and transactional persistence (#963).
 */
describe('EscrowService fund/release/refund lifecycle (integration, #963)', () => {
  let escrows: Map<string, Escrow>;
  let payments: Payment[];
  let seq: number;
  let soroban: jest.Mocked<SorobanClientService>;
  let service: EscrowService;

  beforeEach(() => {
    escrows = new Map();
    payments = [];
    seq = 1;

    const createManager = () => ({
      findOne: jest.fn(async (_entity: unknown, opts: { where?: { id?: string; onChainId?: string } }) => {
        if (opts.where?.id) return escrows.get(opts.where.id) ?? null;
        if (opts.where?.onChainId) {
          return [...escrows.values()].find((e) => e.onChainId === opts.where?.onChainId) ?? null;
        }
        return null;
      }),
      find: jest.fn(async (_entity: unknown, opts?: { where?: { escrowId?: string } }) => {
        if (opts?.where?.escrowId) {
          return payments.filter((p) => p.escrowId === opts.where?.escrowId);
        }
        return payments;
      }),
      save: jest.fn(async (entityOrRow: unknown, rowArg?: unknown) => {
        const row = (rowArg ?? entityOrRow) as Record<string, any>;
        if ('fundedByAddress' in row) {
          const id = row.id ?? `escrow-${seq++}`;
          const saved = { ...row, id } as Escrow;
          escrows.set(id, saved);
          return saved;
        }
        const savedPayment = { ...row, id: row.id ?? `payment-${seq++}` } as Payment;
        payments.push(savedPayment);
        return savedPayment;
      }),
    });

    const mgr = createManager();
    const escrowRepo = {
      create: jest.fn((data: Partial<Escrow>) => ({ ...data })),
      findOne: mgr.findOne,
      save: jest.fn((entity: Escrow) => mgr.save(Escrow, entity)),
    };
    const paymentRepo = {
      create: jest.fn((data: Partial<Payment>) => ({ ...data })),
    };
    const userRepo = {
      find: jest.fn().mockResolvedValue([]),
    };
    const dataSource = {
      transaction: jest.fn((fn: (m: typeof mgr) => Promise<unknown>) => fn(mgr)),
    };

    soroban = {
      dryRunEnabled: false,
      getProtocolFeeBps: jest.fn().mockResolvedValue(250),
      invoke: jest.fn().mockImplementation(async (method: string) => ({
        txHash: `tx-${method}-${seq++}`,
        ledger: 12345,
        returnValue: null,
        status: 'SUCCESS',
      })),
    } as unknown as jest.Mocked<SorobanClientService>;

    // Resolve USDC token contract ID via config mock inside service
    service = new EscrowService(
      escrowRepo as any,
      paymentRepo as any,
      userRepo as any,
      dataSource as any,
      soroban,
    );
    (service as any).resolveTokenAddress = jest.fn().mockReturnValue('CTOKEN');
  });

  it('completes fund -> release lifecycle and records net & fee payments', async () => {
    const funded = await service.fund({
      amount: '100',
      asset: AssetType.USDC,
      funderAddress: 'GFUNDER',
      bountyId: 'bounty-1',
      onChainIssueId: 42,
    });

    expect(funded.status).toBe(EscrowStatus.LOCKED);

    const released = await service.release(funded.id, 'GWINNER');
    expect(released.status).toBe(EscrowStatus.RELEASED);
    expect(payments.length).toBe(2);
    expect(payments[0].amount).toBe('97.5');
    expect(payments[0].status).toBe(PaymentStatus.CONFIRMED);
    expect(payments[1].isProtocolFee).toBe(true);
    expect(payments[1].amount).toBe('2.5');
  });

  it('completes fund -> refund lifecycle and prevents subsequent release', async () => {
    const funded = await service.fund({
      amount: '50',
      asset: AssetType.XLM,
      funderAddress: 'GFUNDER',
      bountyId: 'bounty-2',
      onChainIssueId: 43,
    });

    const refunded = await service.refund(funded.id);
    expect(refunded.status).toBe(EscrowStatus.REFUNDED);
    await expect(service.release(funded.id, 'GWINNER')).rejects.toThrow(/LOCKED/);
  });
});
