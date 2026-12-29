import { formatNumber } from '../i18n/format';
import { filesText } from '../i18n/files';

export function replacementMessage(count: number): string {
	return count === 1 ? filesText('replaceOne') : filesText('replaceCount', { count: formatNumber(count) });
}
export function uploadResultMessage(uploaded: number, errors: readonly string[]): string {
	const count = formatNumber(uploaded);
	if (errors.length)
		return filesText('uploadPartial', { count, failed: formatNumber(errors.length), reason: errors[0] });
	return uploaded === 1 ? filesText('uploadedOne') : filesText('uploadedCount', { count });
}
