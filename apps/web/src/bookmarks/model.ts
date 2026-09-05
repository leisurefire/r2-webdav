import type { BookmarkHub } from '@r2-webdav/shared-types';

export interface BookmarkCard {
	title: string;
	url: string;
	domain: string;
	path: string[];
	dateModified: number;
}

export interface BookmarkFolder {
	key: string;
	name: string;
	path: string[];
	pathKeys: string[];
	links: BookmarkCard[];
	allLinks: BookmarkCard[];
	folders: BookmarkFolder[];
}

export function buildBookmarkFolderTree(
	hub: BookmarkHub | null,
	labels: { all: string; untitled: string },
): BookmarkFolder {
	const usedFolderKeys = new Set<string>();
	const nextSuffixByBase = new Map<string, number>();
	const uniqueFolderKey = (preferred: string): string => {
		const base = preferred || 'folder';
		let key = base;
		let suffix = nextSuffixByBase.get(base) ?? 2;
		while (usedFolderKeys.has(key)) key = `${base}#${suffix++}`;
		nextSuffixByBase.set(base, suffix);
		usedFolderKeys.add(key);
		return key;
	};
	const build = (nodes: BookmarkHub['nodes'], path: string[], pathKeys: string[], key = ''): BookmarkFolder => {
		const links: BookmarkCard[] = [];
		const folders: BookmarkFolder[] = [];
		for (const node of nodes) {
			if (typeof node.url === 'string' && /^https?:\/\//i.test(node.url)) {
				try {
					const parsed = new URL(node.url);
					links.push({
						title: node.title.trim(),
						url: node.url,
						domain: parsed.hostname,
						path,
						dateModified: Number.isFinite(new Date(node.dateModified).getTime()) ? node.dateModified : 0,
					});
				} catch {
					// Ignore malformed links.
				}
			} else if (Array.isArray(node.children)) {
				const name = node.title.trim() || labels.untitled;
				const folderPath = [...path, name];
				const folderKey = uniqueFolderKey(node.id || `${key}/${folders.length}`);
				folders.push(build(node.children, folderPath, [...pathKeys, folderKey], folderKey));
			}
		}
		let allLinks: BookmarkCard[] | undefined;
		return {
			key,
			name: path.at(-1) ?? labels.all,
			path,
			pathKeys,
			links,
			get allLinks() {
				if (allLinks) return allLinks;
				allLinks = [...links];
				const pending = [...folders].reverse();
				while (pending.length) {
					const folder = pending.pop()!;
					for (const link of folder.links) allLinks.push(link);
					for (let index = folder.folders.length - 1; index >= 0; index -= 1) pending.push(folder.folders[index]);
				}
				return allLinks;
			},
			folders,
		};
	};
	return build(hub?.nodes ?? [], [], []);
}
