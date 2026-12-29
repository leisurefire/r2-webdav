import { defineMessages, type Locale } from '../i18n';
const messages = {
	noMatches: { zh: '没有匹配项', en: 'No matches' },
	required: { zh: '请输入内容。', en: 'Enter a value.' },
	tooLong: { zh: '内容过长，请缩短后重试。', en: 'This value is too long. Shorten it and try again.' },
} as const;
export function popupMessages(language: Locale) {
	return defineMessages(messages, language);
}
