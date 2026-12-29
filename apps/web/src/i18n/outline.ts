import { defineMessages, type Locale } from '../i18n';
const messages = { positions: { zh: '章节位置', en: 'Section positions' } } as const;
export function outlineMessages(language: Locale) {
	return defineMessages(messages, language);
}
