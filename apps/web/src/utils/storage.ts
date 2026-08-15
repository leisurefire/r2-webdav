/** Best-effort persistence for non-critical UI caches and preferences. */
export function trySetLocalStorage(key: string, value: string): boolean {
	try {
		localStorage.setItem(key, value);
		return true;
	} catch {
		return false;
	}
}
