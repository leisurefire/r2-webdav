import { locale } from '../i18n';

export function replacementMessage(count: number): string {
	if (locale === 'zh') return `将覆盖 ${count.toLocaleString('zh-CN')} 个同名文件。`;
	return count === 1
		? 'One file with the same name will be replaced.'
		: `${count.toLocaleString('en')} files with matching names will be replaced.`;
}

export function uploadResultMessage(uploaded: number, errors: readonly string[]): string {
	const count = uploaded.toLocaleString(locale);
	if (!errors.length) {
		if (locale === 'zh') return `已上传 ${count} 个文件`;
		return uploaded === 1 ? 'Uploaded 1 file' : `Uploaded ${count} files`;
	}
	const failed = errors.length.toLocaleString(locale);
	return locale === 'zh'
		? `已上传 ${count} 个文件，${failed} 个失败。${errors[0]}`
		: `Uploaded ${count}. Failed to upload ${failed}. ${errors[0]}`;
}
