import { describe, expect, it } from 'vitest';
import {
  getDateTimeFormatter,
  getNumberFormatter,
  getRelativeTimeFormatter
} from './intlFormatters';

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

    const defaultDate = getDateTimeFormatter(undefined);
    expect(defaultDate).toBe(getDateTimeFormatter(undefined, {}));
    expect(defaultDate.format(timestamp)).toBe(new Intl.DateTimeFormat().format(timestamp));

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

  it('reuses relative-time formatter instances and preserves native Intl output', () => {
    const relativeOptions = {
      numeric: 'auto',
      style: 'short'
    } satisfies Intl.RelativeTimeFormatOptions;
    const reorderedRelativeOptions = {
      style: 'short',
      numeric: 'auto'
    } satisfies Intl.RelativeTimeFormatOptions;

    const englishRelative = getRelativeTimeFormatter('en-US', relativeOptions);
    const russianRelative = getRelativeTimeFormatter('ru-RU', relativeOptions);

    expect(englishRelative).toBe(getRelativeTimeFormatter('en-US', reorderedRelativeOptions));
    expect(englishRelative).not.toBe(russianRelative);
    expect(englishRelative.format(-2, 'day'))
      .toBe(new Intl.RelativeTimeFormat('en-US', relativeOptions).format(-2, 'day'));
    expect(russianRelative.format(3, 'hour'))
      .toBe(new Intl.RelativeTimeFormat('ru-RU', relativeOptions).format(3, 'hour'));
  });

  it('evicts old relative-time entries when the bounded cache is exceeded', () => {
    const options = { numeric: 'auto', style: 'short' } satisfies Intl.RelativeTimeFormatOptions;
    const firstLocale = 'en-US-x-cache-first';
    const firstFormatter = getRelativeTimeFormatter(firstLocale, options);
    let latestLocale = firstLocale;
    let latestFormatter = firstFormatter;

    for (let index = 0; index < 128; index += 1) {
      latestLocale = `en-US-x-cache-${index}`;
      latestFormatter = getRelativeTimeFormatter(latestLocale, options);
    }

    expect(getRelativeTimeFormatter(latestLocale, options)).toBe(latestFormatter);
    expect(getRelativeTimeFormatter(firstLocale, options)).not.toBe(firstFormatter);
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
