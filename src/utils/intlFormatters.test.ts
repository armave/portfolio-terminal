import { describe, expect, it } from 'vitest';
import { getDateTimeFormatter, getNumberFormatter } from './intlFormatters';

describe('memoized Intl formatters', () => {
  it('reuses instances when equivalent options have different key order', () => {
    const dateOptions = {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    } satisfies Intl.DateTimeFormatOptions;
    const reorderedDateOptions = {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      timeZone: 'UTC'
    } satisfies Intl.DateTimeFormatOptions;

    expect(getDateTimeFormatter('en-US', dateOptions))
      .toBe(getDateTimeFormatter('en-US', reorderedDateOptions));

    const numberOptions = {
      style: 'currency',
      currency: 'USD',
      maximumFractionDigits: 2
    } satisfies Intl.NumberFormatOptions;
    const reorderedNumberOptions = {
      maximumFractionDigits: 2,
      currency: 'USD',
      style: 'currency'
    } satisfies Intl.NumberFormatOptions;

    expect(getNumberFormatter('en-US', numberOptions))
      .toBe(getNumberFormatter('en-US', reorderedNumberOptions));
  });

  it('keeps distinct locales and options separate and matches native Intl output', () => {
    const timestamp = Date.UTC(2026, 11, 17, 12, 34, 56);
    const dateOptions = { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' } satisfies Intl.DateTimeFormatOptions;
    const englishDate = getDateTimeFormatter('en-US', dateOptions);
    const russianDate = getDateTimeFormatter('ru-RU', dateOptions);
    const localDate = getDateTimeFormatter('en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'America/New_York'
    });

    expect(englishDate).not.toBe(russianDate);
    expect(englishDate).not.toBe(localDate);
    expect(englishDate.format(timestamp)).toBe(new Intl.DateTimeFormat('en-US', dateOptions).format(timestamp));
    expect(russianDate.format(timestamp)).toBe(new Intl.DateTimeFormat('ru-RU', dateOptions).format(timestamp));
    expect(localDate.format(timestamp)).toBe(new Intl.DateTimeFormat('en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'America/New_York'
    }).format(timestamp));

    const numberOptions = { style: 'currency', currency: 'USD', maximumFractionDigits: 2 } satisfies Intl.NumberFormatOptions;
    const englishNumber = getNumberFormatter('en-US', numberOptions);
    const russianNumber = getNumberFormatter('ru-RU', numberOptions);
    const wholeNumber = getNumberFormatter('en-US', { maximumFractionDigits: 0 });

    expect(englishNumber).not.toBe(russianNumber);
    expect(englishNumber).not.toBe(wholeNumber);
    expect(englishNumber.format(12_345.678)).toBe(new Intl.NumberFormat('en-US', numberOptions).format(12_345.678));
    expect(russianNumber.format(12_345.678)).toBe(new Intl.NumberFormat('ru-RU', numberOptions).format(12_345.678));
    expect(wholeNumber.format(12_345.678)).toBe(new Intl.NumberFormat('en-US', {
      maximumFractionDigits: 0
    }).format(12_345.678));
  });

  it('evicts old entries when many distinct option combinations are requested', () => {
    const firstOptions = { minimumIntegerDigits: 1, maximumFractionDigits: 0 };
    const firstFormatter = getNumberFormatter('en-US', firstOptions);
    let latestOptions: Intl.NumberFormatOptions | undefined;
    let latestFormatter: Intl.NumberFormat | undefined;

    for (let index = 0; index < 512; index += 1) {
      latestOptions = {
        minimumIntegerDigits: (index % 21) + 1,
        maximumFractionDigits: Math.floor(index / 21) % 100
      };
      latestFormatter = getNumberFormatter('en-US', latestOptions);
    }

    expect(latestOptions).toBeDefined();
    expect(latestFormatter).toBeDefined();
    expect(getNumberFormatter('en-US', latestOptions)).toBe(latestFormatter);
    expect(getNumberFormatter('en-US', firstOptions)).not.toBe(firstFormatter);
  });
});
