import { t } from '../i18n';

/** Render saved data as text, never terminal control sequences or image bytes. */
export function formatBtwToolDetail(value: unknown, translate: typeof t = t): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>;
      if (record.type === 'image' || (record.type === 'base64' && typeof record.data === 'string')) {
        return translate('cli.btw.nonTextResult', { type: 'image' });
      }
    }
    return item;
  }, 2) ?? 'null';
}
