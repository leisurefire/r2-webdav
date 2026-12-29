import { formatNumber } from '../i18n/format';
import { locale } from '../i18n';

export function replacementMessage(count: number): string {
	if (locale === 'zh') return `将覆盖 ${formatNumber(count)} 个同名文件。`;
	return count === 1
		? 'One file with the same name will be replaced.'
		: `${formatNumber(count)} files with matching names will be replaced.`;
}

export function uploadResultMessage(uploaded: number, errors: readonly string[]): string {
	const count = formatNumber(uploaded);
	if (!errors.length) {
		if (locale === 'zh') return `已上传 ${count} 个文件`;
		return uploaded === 1 ? 'Uploaded 1 file' : `Uploaded ${count} files`;
	}
	const failed = formatNumber(errors.length);
	return locale === 'zh'
		? `已上传 ${count} 个文件，${failed} 个失败。${errors[0]}`
		: `Uploaded ${count}. Failed to upload ${failed}. ${errors[0]}`;
}
