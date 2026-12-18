import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { Bounty, Milestone, Payment } from '../common/entities';

export const EXPORT_MAX_ROWS = 10_000;
export type ExportKind = 'payments' | 'bounties' | 'milestones';
export const EXPORT_KINDS: ExportKind[] = ['payments', 'bounties', 'milestones'];

const COLUMNS: Record<ExportKind, string[]> = {
  payments: ['id', 'escrowId', 'amount', 'asset', 'status', 'txHash', 'recipientAddress', 'isProtocolFee', 'splitPercentage', 'createdAt'],
  bounties: ['id', 'issueId', 'amount', 'asset', 'status', 'deadline', 'claimedAt', 'mergedAt', 'paidAt', 'createdAt'],
  milestones: ['id', 'title', 'budget', 'distributed', 'asset', 'status', 'deadline', 'createdAt'],
};

type Row = Record<string, string | number | boolean | null>;

/** RFC 4180 quoting, plus a leading apostrophe on cells a spreadsheet would run as a formula (#1008). */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = value instanceof Date ? value.toISOString() : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(kind: ExportKind, rows: Row[]): string {
  const header = COLUMNS[kind].join(',');
  const body = rows.map((row) => COLUMNS[kind].map((c) => csvCell(row[c])).join(','));
  return [header, ...body].join('\r\n') + '\r\n';
}

@Injectable()
export class ExportsService {
  constructor(
    @InjectRepository(Payment) private readonly paymentRepo: Repository<Payment>,
    @InjectRepository(Bounty) private readonly bountyRepo: Repository<Bounty>,
    @InjectRepository(Milestone) private readonly milestoneRepo: Repository<Milestone>,
  ) {}

  /**
   * The caller's own financial rows: payments they received or deposited,
   * bounties they sponsored or claimed, and milestones they sponsored.
   * `from` and `to` are inclusive UTC calendar dates (YYYY-MM-DD).
   */
  async export(kind: ExportKind, userId: string, from?: string, to?: string): Promise<Row[]> {
    const toExclusive = to ? new Date(Date.parse(to) + 86_400_000) : undefined;
    const fromDate = from ? new Date(Date.parse(from)) : undefined;

    let qb: SelectQueryBuilder<Payment | Bounty | Milestone>;
    let alias: string;
    if (kind === 'payments') {
      alias = 'payment';
      qb = this.paymentRepo
        .createQueryBuilder(alias)
        .innerJoin('payment.escrow', 'escrow')
        .where('(payment.recipientId = :userId OR escrow.depositedById = :userId)', { userId });
    } else if (kind === 'bounties') {
      alias = 'bounty';
      qb = this.bountyRepo
        .createQueryBuilder(alias)
        .where('(bounty.sponsorId = :userId OR bounty.claimedById = :userId)', { userId });
    } else {
      alias = 'milestone';
      qb = this.milestoneRepo
        .createQueryBuilder(alias)
        .where('milestone.sponsorId = :userId', { userId });
    }
    if (fromDate) qb = qb.andWhere(`${alias}.createdAt >= :fromDate`, { fromDate });
    if (toExclusive) qb = qb.andWhere(`${alias}.createdAt < :toExclusive`, { toExclusive });

    const entities = await qb.orderBy(`${alias}.createdAt`, 'ASC').take(EXPORT_MAX_ROWS + 1).getMany();
    if (entities.length > EXPORT_MAX_ROWS) {
      throw new BadRequestException(
        `More than ${EXPORT_MAX_ROWS} rows match; narrow the from/to range`,
      );
    }
    return entities.map((e) => {
      const plain = e as unknown as Record<string, unknown>;
      return Object.fromEntries(
        COLUMNS[kind].map((c) => [c, (plain[c] ?? null) as Row[string]]),
      ) as Row;
    });
  }
}
