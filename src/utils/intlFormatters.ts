const FORMATTER_CACHE_LIMIT = 64;

type IntlFormatterOptions =
  | Intl.DateTimeFormatOptions
  | Intl.NumberFormatOptions
  | Intl.RelativeTimeFormatOptions;

const dateTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();
const numberFormatterCache = new Map<string, Intl.NumberFormat>();
const relativeTimeFormatterCache = new Map<string, Intl.RelativeTimeFormat>();

function createFormatterCacheKey(
  locale: string | undefined,
  options: IntlFormatterOptions | undefined
): string {
  const sortedOptions = Object.entries(options ?? {})
    .filter(([, value]) => value !== undefined)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);

  return JSON.stringify([locale ?? null, sortedOptions]);
}

function getCachedFormatter<T extends Intl.DateTimeFormat | Intl.NumberFormat | Intl.RelativeTimeFormat>(
  cache: Map<string, T>,
  key: string,
  create: () => T
): T {
  const cached = cache.get(key);
  if (cached) return cached;

  const formatter = create();
  if (cache.size >= FORMATTER_CACHE_LIMIT) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, formatter);
  return formatter;
}

/** Return a shared date/time formatter, reusing equivalent locale and option combinations. */
export function getDateTimeFormatter(
  locale: string | undefined,
  options?: Intl.DateTimeFormatOptions
): Intl.DateTimeFormat {
  return getCachedFormatter(
    dateTimeFormatterCache,
    createFormatterCacheKey(locale, options),
    () => new Intl.DateTimeFormat(locale, options)
  );
}

/** Return a shared number formatter, reusing equivalent locale and option combinations. */
export function getNumberFormatter(
  locale: string | undefined,
  options?: Intl.NumberFormatOptions
): Intl.NumberFormat {
  return getCachedFormatter(
    numberFormatterCache,
    createFormatterCacheKey(locale, options),
    () => new Intl.NumberFormat(locale, options)
  );
}

/** Return a shared relative-time formatter, reusing equivalent locale and option combinations. */
export function getRelativeTimeFormatter(
  locale: string | undefined,
  options?: Intl.RelativeTimeFormatOptions
): Intl.RelativeTimeFormat {
  return getCachedFormatter(
    relativeTimeFormatterCache,
    createFormatterCacheKey(locale, options),
    () => new Intl.RelativeTimeFormat(locale, options)
  );
}
