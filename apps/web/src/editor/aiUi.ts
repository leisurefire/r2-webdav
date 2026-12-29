import { type Locale, defineMessages } from '../i18n';
const modelGroup = { models: { zh: '模型', en: 'Models' }, small: { zh: '小型模型', en: 'Small models' } } as const;
import { aiModelProvider } from '../api/client';
export { paintIcons as paintAiIcons } from '../ui/icons';

const PROVIDER_LOGOS: Record<string, string> = {
	anthropic: '/ai-providers/claude.svg',
	google: '/ai-providers/gemini.svg',
	moonshot: '/ai-providers/kimi.svg',
	openai: '/ai-providers/openai.svg',
	deepseek: '/ai-providers/deepseek.svg',
	xai: '/ai-providers/xai.svg',
	meta: '/ai-providers/meta.svg',
	mistral: '/ai-providers/mistral.svg',
	qwen: '/ai-providers/qwen.svg',
	cohere: '/ai-providers/cohere.svg',
	perplexity: '/ai-providers/perplexity.svg',
	microsoft: '/ai-providers/microsoft.svg',
	amazon: '/ai-providers/amazon.svg',
	zhipu: '/ai-providers/zhipu.svg',
	minimax: '/ai-providers/minimax.svg',
	yi: '/ai-providers/yi.svg',
	baichuan: '/ai-providers/baichuan.svg',
};

export function providerLogoElement(model: string): HTMLElement | undefined {
	const provider = aiModelProvider(model);
	const logo = PROVIDER_LOGOS[provider];
	if (!logo) return undefined;
	const icon = document.createElement('span');
	icon.className = `ai-provider-logo ai-provider-logo-${provider}`;
	icon.style.setProperty('--ai-provider-logo', `url("${logo}")`);
	icon.setAttribute('aria-hidden', 'true');
	return icon;
}

export function populateModelSelect(
	select: HTMLSelectElement,
	models: string[],
	selectedModel: string,
	locale: Locale,
): void {
	const t = defineMessages(modelGroup, locale);
	const uniqueModels = [...new Set([...models, selectedModel].map((model) => model.trim()).filter(Boolean))];
	const isSmall = (model: string) => /(?:flash|mini|nano|lite|small)/i.test(model);
	const groups = [
		{ label: t('models'), models: uniqueModels.filter((model) => !isSmall(model)) },
		{ label: t('small'), models: uniqueModels.filter(isSmall) },
	];
	select.replaceChildren();
	for (const group of groups) {
		if (!group.models.length) continue;
		const optgroup = document.createElement('optgroup');
		optgroup.label = group.label;
		optgroup.append(...group.models.map((model) => new Option(model, model, false, model === selectedModel)));
		select.append(optgroup);
	}
}
