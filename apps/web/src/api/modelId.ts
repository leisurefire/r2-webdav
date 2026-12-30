/** Same model ID syntax as the AI request endpoint. */
export function validModelId(value: string): boolean {
	return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(value);
}
