// Format (beautify) in the SQL editor: the connection's driver picks sql-formatter's dialect, and
// the choices (uppercase keywords, indent width) live in this browser. sql-formatter is loaded on
// first use, so it stays out of the main bundle. Strings and comments come out as they went in.

export interface FormatOpts {
  upper: boolean;
  indent: 2 | 4;
}

export const defaultFormatOpts: FormatOpts = { upper: true, indent: 2 };

const KEY = 'nb.db.format';

/** The format choices this browser keeps (defaults for what is missing or bad). */
export function loadFormatOpts(): FormatOpts {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<FormatOpts>;
    return { upper: typeof v.upper === 'boolean' ? v.upper : defaultFormatOpts.upper, indent: v.indent === 4 ? 4 : 2 };
  } catch {
    return { ...defaultFormatOpts };
  }
}

export function keepFormatOpts(o: FormatOpts) {
  try {
    localStorage.setItem(KEY, JSON.stringify(o));
  } catch {
    /* storage blocked: the choice lives in this page */
  }
}

export type FormatLanguage = 'mysql' | 'mariadb' | 'postgresql' | 'sqlite' | 'sql';

/** sql-formatter's dialect for a connection's driver; standard SQL when unknown. */
export function formatLanguage(driver: string): FormatLanguage {
  switch (driver) {
    case 'mysql':
      return 'mysql';
    case 'mariadb':
      return 'mariadb';
    case 'postgres':
      return 'postgresql';
    case 'sqlite':
      return 'sqlite';
    default:
      return 'sql';
  }
}

/** sql-formatter's config for a driver and the choices. */
export function formatConfig(driver: string, o: FormatOpts) {
  const c = o.upper ? 'upper' : 'preserve';
  return { language: formatLanguage(driver), tabWidth: o.indent, keywordCase: c, dataTypeCase: c } as const;
}

/** The text formatted; throws on SQL it cannot parse. */
export async function formatSQL(text: string, driver: string, o: FormatOpts): Promise<string> {
  const { format } = await import('sql-formatter');
  return format(text, formatConfig(driver, o));
}
