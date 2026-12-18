import { validate } from 'class-validator';
import {
  amountToStroops,
  IsMoneyAmount,
  isValidMoneyAmount,
  MAX_MONETARY_AMOUNT,
  stroopsToAmount,
} from './money.validator';

class AmountDto {
  @IsMoneyAmount()
  amount: string;
}

describe('money.validator boundaries (#994)', () => {
  describe('accepted and rejected formats', () => {
    it('accepts the cap with explicit zero fraction', () => {
      expect(isValidMoneyAmount('100000000.0000000')).toBe(true);
    });

    it('rejects signs, whitespace, exponents, and bare decimal points', () => {
      expect(isValidMoneyAmount('+1')).toBe(false);
      expect(isValidMoneyAmount(' 1')).toBe(false);
      expect(isValidMoneyAmount('1 ')).toBe(false);
      expect(isValidMoneyAmount('1e3')).toBe(false);
      expect(isValidMoneyAmount('.5')).toBe(false);
      expect(isValidMoneyAmount('1.')).toBe(false);
    });

    it('rejects an empty fraction after a dot and a dot-only string', () => {
      expect(isValidMoneyAmount('.')).toBe(false);
      expect(isValidMoneyAmount('1..0')).toBe(false);
    });
  });

  describe('stroop conversion at the boundaries', () => {
    it('converts the smallest unit to exactly one stroop', () => {
      expect(amountToStroops('0.0000001')).toBe(1n);
    });

    it('converts the cap to the exact stroop total', () => {
      expect(amountToStroops(MAX_MONETARY_AMOUNT)).toBe(1_000_000_000_000_000n);
    });

    it('formats zero as seven zero decimals', () => {
      expect(stroopsToAmount(0n)).toBe('0.0000000');
    });

    it('round-trips a set of precision-sensitive values', () => {
      const cases: Array<[string, string]> = [
        ['0.1', '0.1000000'],
        ['12.0000001', '12.0000001'],
        ['999999.9999999', '999999.9999999'],
        ['1', '1.0000000'],
      ];
      for (const [input, expected] of cases) {
        expect(stroopsToAmount(amountToStroops(input))).toBe(expected);
      }
    });

    it('avoids float rounding that a Number-based conversion would introduce', () => {
      expect(amountToStroops('0.3')).toBe(3_000_000n);
      expect(amountToStroops('0.1') + amountToStroops('0.2')).toBe(amountToStroops('0.3'));
    });
  });

  describe('IsMoneyAmount decorator', () => {
    it('passes a valid amount', async () => {
      const dto = Object.assign(new AmountDto(), { amount: '12.5' });
      expect(await validate(dto)).toHaveLength(0);
    });

    it('fails an amount with 8 decimals', async () => {
      const dto = Object.assign(new AmountDto(), { amount: '1.12345678' });
      const errors = await validate(dto);
      expect(errors).toHaveLength(1);
      expect(errors[0].constraints).toHaveProperty('isMoneyAmount');
    });

    it('fails a non-string value', async () => {
      const dto = Object.assign(new AmountDto(), { amount: 5 as unknown as string });
      expect(await validate(dto)).toHaveLength(1);
    });
  });
});
