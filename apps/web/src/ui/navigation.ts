/** Keep the introductory list, navigation and route names in the same order. */
export const workspaceModules = [
	{ id: 'files', icon: 'folder' },
	{ id: 'calendar', icon: 'calendar-days' },
	{ id: 'notes', icon: 'sticky-note' },
	{ id: 'links', icon: 'bookmark' },
] as const;
export type WorkspacePage = (typeof workspaceModules)[number]['id'];
