import { BadRequestException } from '@nestjs/common';
import {
  assertUniqueSplitEntries,
  validatePercentageSplits,
} from './split-percentage.validator';

describe('validatePercentageSplits edge cases', () => {
  it('rejects NaN percentages', () => {
    expect(() =>
      validatePercentageSplits([{ percentage: NaN }, { percentage: 100 }]),
    ).toThrow(/finite number/);
  });

  it('rejects Infinity percentages', () => {
    expect(() =>
      validatePercentageSplits([
        { percentage: Infinity },
        { percentage: 100 },
      ]),
    ).toThrow(BadRequestException);
  });

  it('accepts a single entry of exactly 100', () => {
    expect(() =>
      validatePercentageSplits([{ percentage: 100 }]),
    ).not.toThrow();
  });
});

describe('assertUniqueSplitEntries', () => {
  const keyOf = (e: { id: string }) => e.id;

  it('passes when every entry is unique', () => {
    expect(() =>
      assertUniqueSplitEntries(
        [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
        keyOf,
        'team member',
      ),
    ).not.toThrow();
  });

  it('passes on an empty list', () => {
    expect(() => assertUniqueSplitEntries([], keyOf, 'team member')).not.toThrow();
  });

  it('rejects a duplicate entry and names the key and label', () => {
    expect(() =>
      assertUniqueSplitEntries(
        [{ id: 'a' }, { id: 'b' }, { id: 'a' }],
        keyOf,
        'split recipient',
      ),
    ).toThrow(/Duplicate split recipient in split: a appears more than once/);
  });
});
