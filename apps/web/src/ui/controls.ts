interface BusyControlState {
	depth: number;
	disabled: boolean;
}

const busyControlStates = new WeakMap<HTMLButtonElement, BusyControlState>();

export type SyncStatusState = 'idle' | 'syncing' | 'success' | 'failed';

export function setControlPressed(control: HTMLElement, pressed: boolean): void {
	control.classList.toggle('active', pressed);
	control.setAttribute('aria-pressed', String(pressed));
}

/** Update a shared sync indicator without making feature code rebuild its DOM contract. */
export function setSyncStatus(status: HTMLElement, label: string, state: SyncStatusState): void {
	status.classList.toggle('syncing', state === 'syncing');
	status.dataset.state = state;
	status.setAttribute('role', 'status');
	status.setAttribute('aria-live', 'polite');
	let dot = status.querySelector<HTMLElement>('.status-dot');
	let copy = status.querySelector<HTMLElement>('[data-sync-status-label]');
	if (!dot) {
		dot = document.createElement('span');
		dot.className = 'status-dot';
		dot.setAttribute('aria-hidden', 'true');
	}
	if (!copy) {
		copy = document.createElement('span');
		copy.dataset.syncStatusLabel = '';
	}
	copy.textContent = label;
	status.replaceChildren(dot, copy);
}

export function setControlsBusy(controls: Iterable<HTMLButtonElement>, busy: boolean): void {
	for (const control of controls) {
		const current = busyControlStates.get(control);
		if (busy) {
			if (current) current.depth += 1;
			else busyControlStates.set(control, { depth: 1, disabled: control.disabled });
			control.disabled = true;
			control.classList.add('is-syncing');
			control.setAttribute('aria-busy', 'true');
			continue;
		}
		if (!current) continue;
		current.depth -= 1;
		if (current.depth > 0) continue;
		control.disabled = current.disabled;
		control.classList.remove('is-syncing');
		control.removeAttribute('aria-busy');
		busyControlStates.delete(control);
	}
}

export async function withControlsBusy<T>(
	controls: Iterable<HTMLButtonElement>,
	operation: () => Promise<T>,
): Promise<T> {
	const list = [...controls];
	setControlsBusy(list, true);
	try {
		return await operation();
	} finally {
		setControlsBusy(list, false);
	}
}
