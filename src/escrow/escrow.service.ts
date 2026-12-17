import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  EntityManager,
  In,
  QueryFailedError,
  Repository,
} from 'typeorm';
import { Escrow, Payment, User } from '../common/entities';
import { AssetType, EscrowStatus, PaymentStatus } from '../common/enums';
import {
  amountToStroops,
  isSupportedEscrowAsset,
  isValidMoneyAmount,
  stroopsToAmount,
} from '../common/validators/money.validator';
import {
  address,
  ContractInvocationResult,
  recipients as recipientsArg,
  scString,
  SorobanClientService,
  u64,
  SorobanPendingError,
} from './soroban-client.service';
import {
  apportionBasisPoints,
  splitStroops,
  TOTAL_BASIS_POINTS,
} from './split-math.util';
import {
  assertUniqueSplitEntries,
  validatePercentageSplits,
} from '../common/validators/split-percentage.validator';

export interface FundEscrowInput {
  amount: string;
  asset: AssetType;
  funderAddress: string;
  bountyId?: string;
  milestoneId?: string;
  maintenancePoolId?: string;
  /**
   * Denormalized sponsor identity, stored directly on the Escrow row rather
   * than only reachable via a join to bounty/milestone. This is what lets
   * sponsor-dashboard aggregates stay correct even after the parent
   * bounty/milestone is deleted (#27) — omit for maintenance-pool escrows,
   * which aren't sponsor-attributed.
   */
  sponsorId?: string | null;
  /**
   * The `u64` key to store this escrow under on-chain — `escrow::fund`'s
   * `issue_id` (#158). For a bounty this is the linked GitHub issue's
   * numeric id, supplied by the caller. Omitted for milestone /
   * maintenance-pool escrows, where a stable id is derived from the parent
   * UUID until those move to their own sibling contracts.
   */
  onChainIssueId?: string | number | null;
  /**
   * Deadline passed to `escrow::fund`, after which the contract's
   * permissionless refund path opens (#158). Defaults to
   * `now + stellar.escrowDeadlineSeconds` when the funding bounty/milestone
   * has none of its own.
   */
  deadline?: string | Date | null;
}

export interface SplitRecipient {
  recipientAddress: string;
  recipientId?: string;
  percentage: number;
}

@Injectable()
export class EscrowService {
  private readonly logger = new Logger(EscrowService.name);

  constructor(
    @InjectRepository(Escrow) private readonly escrowRepo: Repository<Escrow>,
    @InjectRepository(Payment)
    private readonly paymentRepo: Repository<Payment>,
    @InjectRepository(User) private readonly userRepo: Repository<User>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly soroban: SorobanClientService,
  ) {}

  /**
   * Whether a real maintenance-pool contract has been configured.
   * Delegates to `SorobanClientService.isPoolConfigured` (#754).
   */
  isPoolConfigured(): boolean {
    return this.soroban.isPoolConfigured();
  }

  /** Locks funds for a bounty/milestone/pool by calling the escrow contract's `fund`. */
  async fund(input: FundEscrowInput, manager?: EntityManager): Promise<Escrow> {
    this.assertValidFundInput(input);
    if (
      !this.soroban.dryRunEnabled &&
      !this.resolveTokenAddress(input.asset)
    ) {
      throw new BadRequestException(
        `No Soroban token contract is configured for ${input.asset}`,
      );
    }

    const onChainId = this.resolveOnChainId(input);
    const existing = manager
      ? await manager.findOne(Escrow, { where: { onChainId } })
      : await this.escrowRepo.findOne({ where: { onChainId } });
    if (existing) {
      throw new ConflictException(
        `On-chain escrow id ${onChainId} is already assigned to escrow ${existing.id}`,
      );
    }

    const saveEscrow = async (entity: Escrow) => {
      try {
        return manager
          ? await manager.save(Escrow, entity)
          : await this.escrowRepo.save(entity);
      } catch (error) {
        if (
          error instanceof QueryFailedError &&
          error.driverError?.code === '23505' &&
          error.driverError?.constraint === 'UQ_escrow_onChainId'
        ) {
          throw new ConflictException(
            `On-chain escrow id ${onChainId} is already assigned`,
          );
        }
        throw error;
      }
    };
    const escrow = this.escrowRepo.create({
      amount: input.amount,
      asset: input.asset,
      status: EscrowStatus.PENDING,
      fundedByAddress: input.funderAddress,
      bountyId: input.bountyId ?? null,
      milestoneId: input.milestoneId ?? null,
      maintenancePoolId: input.maintenancePoolId ?? null,
      sponsorId: input.sponsorId ?? null,
    });
    escrow.contractId = this.resolveContractId(input) || null;
    escrow.onChainId = onChainId;
    const deadline = this.resolveDeadline(input);
    escrow.deadline = deadline;
    await saveEscrow(escrow);

    let result: ContractInvocationResult;
    try {
      // escrow::fund(issue_id: u64, sponsor: Address, token: Address,
      //              amount: i128, deadline: u64) -> Result<(), Error>  (#158)
      // `issue_id` and `deadline` are declared u64, so they are wrapped in
      // `u64(...)` — a bare bigint would encode as ScVal::I128 and fail
      // host-side argument binding (#301). `amount` really is i128 and stays
      // a plain bigint.
      result = await this.soroban.invoke(
        'fund',
        [
          u64(BigInt(escrow.onChainId)),
          address(input.funderAddress),
          address(this.resolveTokenAddress(input.asset)),
          this.toStroops(input.amount),
          u64(BigInt(Math.floor(deadline.getTime() / 1000))),
        ],
        this.contractOpts(escrow),
      );
    } catch (err) {
      if (err instanceof SorobanPendingError) {
        // Submitted but not finalized when polling ran out: the funds may
        // still lock. Keep PENDING with the hash so reconciliation (#371) or
        // a retry resolves it via getTransaction(hash) — marking FAILED here
        // invites a client retry that locks funds twice (#527).
        escrow.fundTxHash = err.txHash;
        this.appendFundAttempt(escrow, {
          status: 'pending',
          txHash: err.txHash,
        });
        await saveEscrow(escrow);
        throw err;
      }
      // Only reached when the *contract call* failed: nothing was locked
      // on-chain, so FAILED is the truthful state.
      escrow.status = EscrowStatus.FAILED;
      this.appendFundAttempt(escrow, {
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      });
      await saveEscrow(escrow);
      throw err;
    }

    escrow.status =
      result.status === 'DRY_RUN' ? EscrowStatus.DRY_RUN : EscrowStatus.LOCKED;
    escrow.fundTxHash = result.txHash;
    escrow.lockedAt = result.status === 'DRY_RUN' ? null : new Date();
    this.appendFundAttempt(escrow, { status: 'succeeded', result });

    try {
      return await saveEscrow(escrow);
    } catch (err) {
      // The funds ARE locked on-chain — only the local ledger write failed
      // (pool exhaustion, constraint violation, connection drop). Marking
      // the escrow FAILED here is what #42 describes: the ledger would claim
      // no funds are locked while the contract holds them. Keep the truthful
      // LOCKED status (and the tx hash) and record the failure so a
      // reconciliation job can find and repair the row (#302, #42, #8) —
      // mirroring invokeOnLockedEscrow's `lastFailure` shape (#89).
      escrow.metadata = {
        ...(escrow.metadata ?? {}),
        lastFailure: {
          operation: 'fund',
          error: err instanceof Error ? err.message : String(err),
          at: new Date().toISOString(),
        },
      };
      this.updateLatestFundAttempt(escrow, {
        saveError: err instanceof Error ? err.message : String(err),
        saveFailedAt: new Date().toISOString(),
      });
      // A second failure here means the row is genuinely unreachable; the
      // tx hash above is the only remaining trace, so the original error is
      // what propagates.
      await saveEscrow(escrow).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Adds a sponsor deposit to a maintenance pool's existing escrow (#781). It calls the pool contract's
   * `deposit` on the escrow row the pool already points at, so repeated deposits share one escrow and
   * no new row is created. The call runs under the row lock, like the other escrow operations.
   */
  async depositToPool(
    escrowId: string,
    input: { amount: string; asset: AssetType; funderAddress: string },
  ): Promise<Escrow> {
    this.assertValidAmount(input.amount);
    return this.withLockedEscrow(escrowId, async (escrow, manager) => {
      await this.invokeOnLockedEscrow(
        escrow,
        'poolDeposit',
        () =>
          this.soroban.invoke(
            'deposit',
            [
              address(input.funderAddress),
              u64(this.onChainKeyFor(escrow)),
              this.toStroops(input.amount),
              address(this.resolveTokenAddress(input.asset)),
            ],
            this.contractOpts(escrow),
          ),
        manager,
      );
      return escrow;
    });
  }

  /** Releases the full escrowed amount to a single recipient (standard bounty payout). */
  async release(
    escrowId: string,
    recipientAddress: string,
    recipientId?: string,
    manager?: EntityManager,
  ): Promise<Escrow> {
    // Validated before the row lock is taken so a bad recipient doesn't hold
    // the escrow locked while the lookup runs.
    await this.assertRecipientsMatchUsers([{ recipientAddress, recipientId }]);

    // The whole read-check-act sequence runs under a pessimistic row lock, so
    // a second concurrent release for the same escrow blocks here, then
    // observes the RELEASED status written by the first and is rejected —
    // instead of both passing the LOCKED check and double-paying (#303).
    return this.withLockedEscrow(escrowId, async (escrow, manager) => {
      const grossStroops = amountToStroops(escrow.amount);
      const feeBps = await this.soroban.getProtocolFeeBps(
        this.contractOpts(escrow),
      );
      const feeStroops = this.calculateProtocolFee(grossStroops, feeBps);
      const result = await this.invokeRelease(
        escrow,
        'release',
        [[recipientAddress, TOTAL_BASIS_POINTS]],
        manager,
      );

      // The on-chain release already succeeded; the local ledger must record
      // (escrow -> RELEASED) and the Payment row atomically, or neither, so a
      // Payment-insert failure can never leave a permanently-mismarked escrow
      // with no record of who was paid (#154). The lock makes that whole span
      // one indivisible unit.
      escrow.status =
        result.status === 'DRY_RUN'
          ? EscrowStatus.DRY_RUN
          : EscrowStatus.RELEASED;
      escrow.releaseTxHash = result.txHash;
      escrow.releasedAt = result.status === 'DRY_RUN' ? null : new Date();
      this.accrueProtocolFee(escrow, feeStroops);
      await manager.save(Escrow, escrow);

      await manager.save(
        Payment,
        this.paymentRepo.create({
          escrowId: escrow.id,
          recipientId: recipientId ?? null,
          recipientAddress,
          amount: stroopsToAmount(grossStroops - feeStroops),
          asset: escrow.asset,
          isProtocolFee: false,
          status: this.paymentStatus(result.status),
          txHash: result.txHash,
        }),
      );
      await this.saveProtocolFeePayment(
        manager,
        escrow,
        feeStroops,
        result.txHash,
        result.status,
      );

      return escrow;
    }, manager);
  }

  /**
   * Splits the escrowed amount across multiple recipients by percentage
   * (team bounties). Percentages must sum to exactly 100.
   *
   * The recorded `Payment.amount` values are derived from the same
   * basis-point integers sent on-chain — not recomputed independently from the
   * raw percentages — so the local ledger can never drift from what was
   * instructed to the contract. Shares are allocated in whole stroops via a
   * largest-remainder method. Recipient payments sum to the net escrow amount;
   * a separate protocol-fee payment preserves the gross ledger invariant.
   */
  async splitRelease(
    escrowId: string,
    recipients: SplitRecipient[],
    manager?: EntityManager,
  ): Promise<Payment[]> {
    this.assertValidSplits(recipients);
    await this.assertRecipientsMatchUsers(recipients);

    // Same pessimistic row lock as release(): concurrent split releases for
    // one escrow must serialise rather than each observing LOCKED (#303).
    return this.withLockedEscrow(escrowId, async (escrow, manager) => {
      const totalStroops = amountToStroops(escrow.amount);
      const feeBps = await this.soroban.getProtocolFeeBps(
        this.contractOpts(escrow),
      );
      const feeStroops = this.calculateProtocolFee(totalStroops, feeBps);
      const recipientStroops = totalStroops - feeStroops;
      // Single source of truth for the split: integer basis points summing to
      // exactly 10,000 (100.00%), used both on-chain and to derive the ledger.
      const bps = apportionBasisPoints(recipients.map((r) => r.percentage));

      const result = await this.invokeRelease(
        escrow,
        'splitRelease',
        recipients.map(
          (r, i) => [r.recipientAddress, bps[i]] as [string, number],
        ),
        manager,
      );

      const shares = splitStroops(recipientStroops, bps);
      const reconcile = this.reconcileSplitResult(
        escrow.id,
        totalStroops,
        result.returnValue,
      );

      // Atomic: the escrow flips to RELEASED (or RECONCILIATION_PENDING when
      // the contract's reported total diverges from our recorded total) and
      // every recipient's Payment row is written in one transaction, so a
      // mid-loop insert failure can no longer leave a RELEASED escrow with
      // only some recipients recorded (#154) — and the row lock makes that
      // span indivisible (#303). A divergence is written to
      // metadata.reconciliation so the reconciliation job can query and act
      // on it (#814).
      const payments: Payment[] = [];
      escrow.status =
        result.status === 'DRY_RUN'
          ? EscrowStatus.DRY_RUN
          : reconcile.diverged
            ? EscrowStatus.RECONCILIATION_PENDING
            : EscrowStatus.RELEASED;
      escrow.releaseTxHash = result.txHash;
      escrow.releasedAt = result.status === 'DRY_RUN' ? null : new Date();
      this.accrueProtocolFee(escrow, feeStroops);
      escrow.metadata = {
        ...(escrow.metadata ?? {}),
        splitRelease: result,
        ...(reconcile.diverged
          ? {
              reconciliation: {
                divergedAt: new Date().toISOString(),
                returnedStroops: String(reconcile.returned),
                recordedStroops: String(reconcile.recorded),
                resolved: false,
              },
            }
          : {}),
      };
      await manager.save(Escrow, escrow);

      for (let i = 0; i < recipients.length; i++) {
        const recipient = recipients[i];
        const payment = await manager.save(
          Payment,
          this.paymentRepo.create({
            escrowId: escrow.id,
            recipientId: recipient.recipientId ?? null,
            recipientAddress: recipient.recipientAddress,
            amount: stroopsToAmount(shares[i]),
            asset: escrow.asset,
            isProtocolFee: false,
            splitPercentage: (bps[i] / 100).toFixed(2),
            status: this.paymentStatus(result.status),
            txHash: result.txHash,
          }),
        );
        payments.push(payment);
      }
      await this.saveProtocolFeePayment(
        manager,
        escrow,
        feeStroops,
        result.txHash,
        result.status,
      );
      return payments;
    }, manager);
  }

  /**
   * Releases a portion of a LOCKED escrow to a single recipient without
   * closing it out — used by milestone funding, where the total budget is
   * distributed incrementally as individual issues resolve. The escrow
   * moves to RELEASED once the cumulative released amount reaches the
   * total locked amount.
   *
   * When an `EntityManager` is supplied (e.g. from an outer
   * `dataSource.transaction`), the Payment insert and optional escrow-status
   * flip share that manager's transaction, guaranteeing atomicity with the
   * caller's other writes (#254). Without one, a self-contained transaction
   * is opened for backward compatibility.
   */
  async releasePartial(
    escrowId: string,
    amount: string,
    recipientAddress: string,
    recipientId?: string,
    manager?: EntityManager,
  ): Promise<Payment> {
    this.assertValidAmount(amount);
    await this.assertRecipientsMatchUsers([{ recipientAddress, recipientId }]);

    // The cumulative-released balance check is read-then-write just like the
    // status check, so it runs under the same pessimistic row lock (#303):
    // without it, two concurrent partial releases both read the same
    // releasedSoFarStroops and together overshoot the locked amount.
    return this.withLockedEscrow(
      escrowId,
      async (escrow, mgr) => {
        const existingPayments = await mgr.find(Payment, {
          where: { escrowId: escrow.id },
        });
        // Compare in stroops (BigInt) rather than Number to avoid IEEE-754
        // precision loss / epsilon-fudge factors on financial amounts (#5).
        const releasedSoFarStroops = existingPayments.reduce(
          (sum, p) => sum + amountToStroops(p.amount),
          0n,
        );
        const requestedStroops = amountToStroops(amount);
        const escrowStroops = amountToStroops(escrow.amount);
        const remainingStroops = escrowStroops - releasedSoFarStroops;
        if (requestedStroops <= 0n || requestedStroops > remainingStroops) {
          throw new BadRequestException(
            `Partial release of ${amount} exceeds remaining escrow balance (${stroopsToAmount(remainingStroops > 0n ? remainingStroops : 0n)})`,
          );
        }
        const feeBps = await this.soroban.getProtocolFeeBps(
          this.contractOpts(escrow),
        );
        const feeStroops = this.calculateProtocolFee(
          requestedStroops,
          feeBps,
        );

        const result = await this.invokeOnLockedEscrow(
          escrow,
          'releasePartial',
          () =>
            this.soroban.invoke(
              'release_partial',
              [
                scString(
                  escrow.milestoneId ?? escrow.bountyId ?? escrow.id,
                ),
                address(recipientAddress),
                this.toStroops(amount),
              ],
              this.contractOpts(escrow),
            ),
          mgr,
        );

        // The Payment insert and the (conditional) escrow-status flip share
        // one transaction so the two can't diverge — same guarantee as
        // release() and splitRelease() (#154). When an outer `manager` is
        // supplied, reuse it so the caller's transaction also covers these
        // writes and this call's row lock (#254, #303).
        const payment = await mgr.save(
          Payment,
          this.paymentRepo.create({
            escrowId: escrow.id,
            recipientId: recipientId ?? null,
            recipientAddress,
            amount: stroopsToAmount(requestedStroops - feeStroops),
            asset: escrow.asset,
            isProtocolFee: false,
            status: this.paymentStatus(result.status),
            txHash: result.txHash,
          }),
        );

        this.accrueProtocolFee(escrow, feeStroops);
        const isComplete =
          releasedSoFarStroops + requestedStroops >= escrowStroops;
        if (result.status === 'DRY_RUN') {
          escrow.status = EscrowStatus.DRY_RUN;
        } else if (isComplete) {
          escrow.status = EscrowStatus.RELEASED;
          escrow.releaseTxHash = result.txHash;
          escrow.releasedAt = new Date();
        }
        if (feeStroops > 0n || isComplete || result.status === 'DRY_RUN') {
          await mgr.save(Escrow, escrow);
        }
        await this.saveProtocolFeePayment(
          mgr,
          escrow,
          feeStroops,
          result.txHash,
          result.status,
        );

        return payment;
      },
      manager,
    );
  }

  /**
   * Pays a reward out of a maintenance pool's running balance.
   *
   * The real `mergefi-maintenance-pool` contract has no
   * LOCKED-escrow-with-partial-release concept: it accrues an on-chain
   * `balance` through repeated `deposit()` calls and pays out via
   * `withdraw(pool_id: u64, recipients: Vec<(Address, u32)>, amount)` against
   * the live balance, with no pre-`lock` step and no "fully released" state.
   *
   * So unlike {@link releasePartial} — which is milestone-shaped: it checks
   * the cumulative payouts against a fixed locked `escrow.amount` and flips
   * the escrow to RELEASED once they reach it — this call:
   *   - invokes the pool contract's `withdraw`, not `release`;
   *   - leaves the escrow row LOCKED (it mirrors an open, still-funded pool,
   *     not a one-off lock that closes out);
   *   - relies on `MaintenancePoolService` to conditionally debit its balance
   *     through the transaction manager while this escrow lock is held.
   */
  async poolWithdraw(
    escrowId: string,
    amount: string,
    recipientAddress: string,
    recipientId?: string,
    issueId?: string,
    debitPoolBalance?: (manager: EntityManager) => Promise<void>,
  ): Promise<Payment> {
    // Validate amount and recipient identity before acquiring the row lock so
    // bad-argument errors are cheap and do not briefly block concurrent callers.
    this.assertValidAmount(amount);
    await this.assertRecipientsMatchUsers([{ recipientAddress, recipientId }]);

    // Route through withLockedEscrow for the same SELECT ... FOR UPDATE
    // serialisation that release/refund use (#738). Without the lock a
    // concurrent refund reads status = LOCKED before the withdraw commits,
    // passes assertLocked, and both on-chain calls fly for the same escrow.
    return this.withLockedEscrow(escrowId, async (escrow, manager) => {
      await debitPoolBalance?.(manager);
      const result = await this.invokeOnLockedEscrow(
        escrow,
        'poolWithdraw',
        () =>
          this.soroban.invoke(
            'withdraw',
            [
              u64(this.onChainKeyFor(escrow)),
              recipientsArg([[recipientAddress, TOTAL_BASIS_POINTS]]),
              this.toStroops(amount),
            ],
            this.contractOpts(escrow),
          ),
        manager,
      );

      // Write through the transaction manager so the Payment insert and the
      // row lock (and any failure-metadata write) are one atomic span.
      return manager.save(
        Payment,
        this.paymentRepo.create({
          escrowId: escrow.id,
          recipientId: recipientId ?? null,
          recipientAddress,
          issueId: issueId ?? null,
          amount,
          asset: escrow.asset,
          isProtocolFee: false,
          status: this.paymentStatus(result.status),
          txHash: result.txHash,
        }),
      );
    });
  }

  /**
   * Refunds the full escrowed amount back to the original funder.
   *
   * Runs under the same row lock as release(). When an outer `manager` is given
   * (#796), the refund and the caller's bounty status write share one transaction.
   */
  async refund(escrowId: string, manager?: EntityManager): Promise<Escrow> {
    return this.withLockedEscrow(
      escrowId,
      async (escrow, mgr) => {
        const result = await this.invokeOnLockedEscrow(
          escrow,
          'refund',
          () =>
            this.soroban.invoke(
              'refund',
              // `refund(issue_id: u64, ...)` — u64-typed on-chain, not i128 (#301).
              [u64(this.onChainKeyFor(escrow))],
              this.contractOpts(escrow),
            ),
          mgr,
        );

        escrow.status =
          result.status === 'DRY_RUN'
            ? EscrowStatus.DRY_RUN
            : EscrowStatus.REFUNDED;
        escrow.refundTxHash = result.txHash;
        escrow.refundedAt = result.status === 'DRY_RUN' ? null : new Date();
        return mgr.save(Escrow, escrow);
      },
      manager,
    );
  }

  async findOne(id: string): Promise<Escrow> {
    return this.getOrThrow(id);
  }

  private appendFundAttempt(
    escrow: Escrow,
    attempt: Record<string, unknown>,
  ): void {
    const metadata = escrow.metadata ?? {};
    const previousAttempts = metadata.attempts;
    if (previousAttempts !== undefined && !Array.isArray(previousAttempts)) {
      throw new Error(`Escrow ${escrow.id} metadata attempts must be an array`);
    }
    const attempts = previousAttempts ?? [];
    escrow.metadata = {
      ...metadata,
      attempts: [
        ...attempts,
        {
          attempt: attempts.length + 1,
          ...attempt,
          at: new Date().toISOString(),
        },
      ],
    };
  }

  private updateLatestFundAttempt(
    escrow: Escrow,
    update: Record<string, unknown>,
  ): void {
    const metadata = escrow.metadata ?? {};
    const attempts = metadata.attempts;
    if (!Array.isArray(attempts) || attempts.length === 0) {
      throw new Error(`Escrow ${escrow.id} has no recorded fund attempt`);
    }
    escrow.metadata = {
      ...metadata,
      attempts: [
        ...attempts.slice(0, -1),
        { ...attempts[attempts.length - 1], ...update },
      ],
    };
  }

  private async getOrThrow(id: string): Promise<Escrow> {
    const escrow = await this.escrowRepo.findOne({ where: { id } });
    if (!escrow) throw new NotFoundException(`Escrow ${id} not found`);
    return escrow;
  }

  /**
   * Runs `fn` against the escrow row while holding a `SELECT ... FOR UPDATE`
   * lock on it, asserting the LOCKED precondition under that lock (#303).
   *
   * Without the lock, two concurrent requests for the same escrow both read
   * status = LOCKED before either has written, both invoke the contract, and
   * both record a full-amount `Payment` — a double-payout the on-chain call
   * does not save us from in dry-run, where `SorobanClientService.invoke`
   * succeeds unconditionally. With it, the second request blocks on the row
   * until the first commits and then observes the non-LOCKED status.
   *
   * When an outer `manager` is supplied (a caller's own transaction), the
   * lock is taken on that transaction instead of a new one, so the lock and
   * the caller's other writes share a single atomic span (#254).
   */
  private async withLockedEscrow<T>(
    escrowId: string,
    fn: (escrow: Escrow, manager: EntityManager) => Promise<T>,
    manager?: EntityManager,
  ): Promise<T> {
    const run = async (mgr: EntityManager): Promise<T> => {
      const escrow = await mgr.findOne(Escrow, {
        where: { id: escrowId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!escrow) throw new NotFoundException(`Escrow ${escrowId} not found`);
      this.assertLocked(escrow);
      return fn(escrow, mgr);
    };

    if (manager) {
      return run(manager);
    }
    return this.dataSource.transaction(run);
  }

  private assertLocked(escrow: Escrow) {
    if (
      escrow.status !== EscrowStatus.LOCKED &&
      !(this.soroban.dryRunEnabled && escrow.status === EscrowStatus.DRY_RUN)
    ) {
      throw new BadRequestException(
        `Escrow ${escrow.id} is not in LOCKED state (current: ${escrow.status})`,
      );
    }
  }

  /**
   * recipientId and recipientAddress must describe the same payee: whenever a
   * user id is supplied, the user must exist and its address must match the
   * Stellar address on file (#92). Runs before the Soroban invocation so a
   * client-trusted, non-existent recipientId is rejected up front rather
   * than surfacing as a foreign-key violation on the Payment insert *after*
   * funds have already moved on-chain (#154).
   */
  private async assertRecipientsMatchUsers(
    recipients: { recipientAddress: string; recipientId?: string }[],
  ): Promise<void> {
    const ids = [
      ...new Set(
        recipients
          .map((r) => r.recipientId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    if (ids.length === 0) return;

    const users = await this.userRepo.find({ where: { id: In(ids) } });
    const byId = new Map(users.map((u) => [u.id, u]));

    for (const r of recipients) {
      if (!r.recipientId) continue;
      const user = byId.get(r.recipientId);
      if (!user) {
        throw new BadRequestException(
          `recipientId ${r.recipientId} does not correspond to a known user`,
        );
      }
      if (user.stellarAddress !== r.recipientAddress) {
        throw new BadRequestException(
          `recipientAddress does not match the Stellar address on file for user ${r.recipientId}`,
        );
      }
    }
  }

  /**
   * Runs a Soroban invocation against an already-LOCKED escrow and records a
   * thrown failure in escrow.metadata so failed attempts are queryable state
   * rather than only a server log line (#89). The status deliberately stays
   * LOCKED — the funds are still held and the operation can be retried.
   */
  private async invokeOnLockedEscrow<T>(
    escrow: Escrow,
    operation: string,
    call: () => Promise<T>,
    manager?: EntityManager,
  ): Promise<T> {
    try {
      return await call();
    } catch (err) {
      escrow.metadata = {
        ...(escrow.metadata ?? {}),
        lastFailure: {
          operation,
          error: (err as Error).message,
          at: new Date().toISOString(),
        },
      };
      // Saved through the transaction manager when one is supplied: the row
      // lock this call holds would otherwise make a second connection's
      // write on the same row block against itself (#303).
      if (manager) {
        await manager.save(Escrow, escrow);
      } else {
        await this.escrowRepo.save(escrow);
      }
      throw err;
    }
  }

  /**
   * The escrow contract's single payout entrypoint (#161):
   * `release(issue_id: u64, recipients: Vec<(Address, u32)>)`. A single
   * recipient is just the degenerate `[(addr, 10_000)]` case of the same
   * call a team split makes — there is no separate `split_release` method on
   * the deployed contract. Basis points must sum to exactly 10,000.
   */
  private invokeRelease(
    escrow: Escrow,
    operation: string,
    recipients: Array<[string, number]>,
    manager?: EntityManager,
  ): Promise<ContractInvocationResult> {
    return this.invokeOnLockedEscrow(
      escrow,
      operation,
      () =>
        this.soroban.invoke(
          'release',
          // `release(issue_id: u64, recipients)` — u64-typed on-chain (#301).
          [u64(this.onChainKeyFor(escrow)), recipientsArg(recipients)],
          this.contractOpts(escrow),
        ),
      manager,
    );
  }

  /**
   * The deployed contract a new escrow instance should be held by (#157):
   * the maintenance-pool deployment for pool escrows, the bounty escrow
   * contract otherwise. Resolved once at fund time and persisted on the row.
   */
  private resolveContractId(input: {
    maintenancePoolId?: string | null;
  }): string {
    return input.maintenancePoolId
      ? this.soroban.maintenancePoolContractId
      : this.soroban.escrowContractId;
  }

  /**
   * `invoke()` options pinning a call to the contract this escrow was funded
   * in. Empty for rows created before `contractId` was persisted and in
   * dry-run environments — the client then falls back to `ESCROW_CONTRACT_ID`.
   */
  private contractOpts(escrow: Escrow): { contractId?: string } {
    return escrow.contractId ? { contractId: escrow.contractId } : {};
  }

  private calculateProtocolFee(grossStroops: bigint, feeBps: number): bigint {
    if (
      !Number.isInteger(feeBps) ||
      feeBps < 0 ||
      feeBps > TOTAL_BASIS_POINTS
    ) {
      throw new Error(`Invalid Soroban protocol fee: ${feeBps} basis points`);
    }
    return (grossStroops * BigInt(feeBps)) / BigInt(TOTAL_BASIS_POINTS);
  }

  private accrueProtocolFee(escrow: Escrow, feeStroops: bigint): void {
    if (feeStroops === 0n) return;
    const previousFee = amountToStroops(escrow.protocolFeeAmount ?? '0');
    escrow.protocolFeeAmount = stroopsToAmount(previousFee + feeStroops);
  }

  private async saveProtocolFeePayment(
    manager: EntityManager,
    escrow: Escrow,
    feeStroops: bigint,
    txHash: string,
    invocationStatus: string,
  ): Promise<void> {
    if (feeStroops === 0n) return;
    await manager.save(
      Payment,
      this.paymentRepo.create({
        escrowId: escrow.id,
        recipientAddress: this.soroban.treasuryAddress,
        amount: stroopsToAmount(feeStroops),
        asset: escrow.asset,
        isProtocolFee: true,
        status: this.paymentStatus(invocationStatus),
        txHash,
      }),
    );
  }

  private paymentStatus(invocationStatus: string): PaymentStatus {
    return invocationStatus === 'DRY_RUN'
      ? PaymentStatus.DRY_RUN
      : PaymentStatus.CONFIRMED;
  }

  /**
   * The `u64` key `escrow::fund` should store this escrow under (#158). A
   * bounty carries the linked GitHub issue's numeric id (passed as
   * `onChainIssueId`); milestone / maintenance-pool escrows, which belong on
   * their own sibling contracts (#157), get a stable u64 derived from the
   * parent UUID until then.
   */
  private resolveOnChainId(input: FundEscrowInput): string {
    const explicit = input.onChainIssueId;
    if (explicit != null && `${explicit}`.trim() !== '') {
      const value = `${explicit}`.trim();
      return /^\d+$/.test(value)
        ? BigInt(value).toString()
        : this.deriveOnChainId('issue', value);
    }
    if (input.bountyId != null) {
      return this.deriveOnChainId('bounty', input.bountyId);
    }
    if (input.milestoneId != null) {
      return this.deriveOnChainId('milestone', input.milestoneId);
    }
    if (input.maintenancePoolId != null) {
      return this.deriveOnChainId('maintenance-pool', input.maintenancePoolId);
    }
    throw new BadRequestException(
      'Exactly one of bountyId, milestoneId, or maintenancePoolId is required',
    );
  }

  /** Deterministic, parent-namespaced FNV-1a-64 hash into a `u64` string. */
  private deriveOnChainId(
    namespace: 'issue' | 'bounty' | 'milestone' | 'maintenance-pool',
    seed: string,
  ): string {
    if (seed.trim() === '') {
      throw new BadRequestException('Escrow parent id must not be empty');
    }
    const namespacedSeed = `${namespace}:${seed}`;
    let hash = 14695981039346656037n;
    for (let i = 0; i < namespacedSeed.length; i++) {
      hash ^= BigInt(namespacedSeed.charCodeAt(i));
      hash = BigInt.asUintN(64, hash * 1099511628211n);
    }
    return hash.toString();
  }

  /** Hash used only for pre-onChainId rows whose original key was unnamespaced. */
  private deriveLegacyOnChainId(seed: string): string {
    let hash = 14695981039346656037n;
    for (let i = 0; i < seed.length; i++) {
      hash ^= BigInt(seed.charCodeAt(i));
      hash = BigInt.asUintN(64, hash * 1099511628211n);
    }
    return hash.toString();
  }

  /**
   * The on-chain key for an already-persisted escrow: the `onChainId`
   * captured at fund time, or the derived fallback for rows funded before
   * that column existed. Always numeric so it round-trips through `BigInt`.
   */
  private onChainKeyFor(escrow: Escrow): bigint {
    if (escrow.onChainId != null && escrow.onChainId !== '') {
      return BigInt(escrow.onChainId);
    }
    return BigInt(
      this.deriveLegacyOnChainId(
        escrow.bountyId ??
          escrow.milestoneId ??
          escrow.maintenancePoolId ??
          escrow.id,
      ),
    );
  }

  /** Resolves the funding deadline: the parent's own, or the configured default window. */
  private resolveDeadline(input: FundEscrowInput): Date {
    if (input.deadline) {
      return input.deadline instanceof Date
        ? input.deadline
        : new Date(input.deadline);
    }
    return new Date(Date.now() + this.soroban.escrowDeadlineSeconds * 1000);
  }

  /** Soroban token (SAC) contract address backing an escrow asset (#158). */
  private resolveTokenAddress(asset: AssetType): string {
    return this.soroban.tokenContractId(asset);
  }

  /**
   * Validates that split percentages sum to 100.00 (within tolerance), with
   * every entry in `(0, 100]`. Delegates to the shared
   * {@link validatePercentageSplits} — the same implementation
   * `TeamsService` uses for `CreateTeamDto.members` (#167).
   */
  assertValidSplits(recipients: SplitRecipient[]): void {
    validatePercentageSplits(recipients, 'split release');
    // #358: the same recipient listed twice would otherwise silently
    // receive a doubled share — reject it, keyed on recipientAddress since
    // that's always present (recipientId is an optional internal ref).
    assertUniqueSplitEntries(
      recipients,
      (r) => r.recipientAddress,
      'split recipient',
    );
  }

  /**
   * The deployed `release` entrypoint returns `Result<(), Error>` — no
   * payout figure — so `result.returnValue` is normally null and the
   * recorded Payment rows come from the locally computed shares. If a future
   * contract revision returns a scalar stroop total, reconcile it against
   * the local total and surface any divergence as queryable state so the
   * reconciliation job can find and act on it (#814).
   *
   * Returns `true` when a divergence was detected.
   */
  private reconcileSplitResult(
    escrowId: string,
    totalStroops: bigint,
    returnValue: unknown,
  ):
    | { diverged: false }
    | { diverged: true; returned: bigint; recorded: bigint } {
    const returned = this.toStroopsFromReturnValue(returnValue);
    if (returned === null) return { diverged: false };
    if (returned !== totalStroops) {
      this.logger.warn(
        `release returnValue (${returned} stroops) diverges from the ` +
          `recorded total (${totalStroops} stroops) for escrow ${escrowId}`,
      );
      return { diverged: true, returned, recorded: totalStroops };
    }
    return { diverged: false };
  }

  /** Best-effort conversion of a contract return value to a stroop total. */
  private toStroopsFromReturnValue(value: unknown): bigint | null {
    if (value == null) return null;
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number' && Number.isFinite(value)) {
      return BigInt(Math.trunc(value));
    }
    if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
      return BigInt(value.trim());
    }
    return null;
  }

  private assertValidFundInput(input: FundEscrowInput): void {
    this.assertValidAmount(input.amount);
    if (!isSupportedEscrowAsset(input.asset)) {
      throw new BadRequestException(
        `Unsupported escrow asset: ${String(input.asset)}`,
      );
    }
    this.assertExactlyOneParent(input);
  }

  /**
   * A newly-created escrow must belong to exactly one of
   * bounty/milestone/maintenancePool. This is deliberately an
   * application-level check rather than a DB CHECK constraint: the
   * database only enforces "at most one" (CHK_escrow_at_most_one_parent),
   * because ON DELETE SET NULL legitimately drives an existing escrow's
   * parent count to zero when its parent is deleted, and a stricter
   * "exactly one" constraint would make that very SET NULL fail (#27).
   */
  private assertExactlyOneParent(input: FundEscrowInput): void {
    const parentCount = [
      input.bountyId,
      input.milestoneId,
      input.maintenancePoolId,
    ].filter((id) => id != null).length;
    if (parentCount !== 1) {
      throw new BadRequestException(
        'Exactly one of bountyId, milestoneId, or maintenancePoolId is required',
      );
    }
    const parentId =
      input.bountyId ?? input.milestoneId ?? input.maintenancePoolId;
    if (parentId?.trim() === '') {
      throw new BadRequestException('Escrow parent id must not be empty');
    }
  }

  private assertValidAmount(amount: string): void {
    if (!isValidMoneyAmount(amount)) {
      throw new BadRequestException(
        'Amount must be a positive decimal string with at most 7 fractional digits and no more than 100000000',
      );
    }
  }

  private toStroops(amount: string): bigint {
    return amountToStroops(amount);
  }
}
