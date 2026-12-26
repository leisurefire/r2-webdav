/**
 * Retains portions of abersheeran/r2-webdav, substantially modified for TrueSpace
 * (authentication, storage layout, path safety, conditional writes and DAV operations).
 * Historical provenance and upstream license: /THIRD_PARTY_NOTICES.md.
 */
import { readTextBody, validFilePathSegment } from '@r2-webdav/shared-types';
import { DOMParser, type Document, type Element, type Node } from '@xmldom/xmldom';
import { FILE_ROOT } from '../env';
import { cancelBody, failedReadIsNotModified, objectContentRange } from '../shared/http';
import { MutationLeaseLostError, withMutationLease } from '../shared/lease';

const STORAGE_ROOT = FILE_ROOT;
const MAX_XML_BODY_BYTES = 1024 * 1024;
const MAX_LOCK_BODY_BYTES = 64 * 1024;
const MAX_PUT_BYTES = 5 * 1024 * 1024 * 1024;
const MAX_CUSTOM_METADATA_BYTES = 2 * 1024;
const MAX_LOCK_OWNER_LENGTH = 256;
const MAX_LOCKS_PER_RESOURCE = 4;
const MAX_PROPFIND_PROPERTIES = 100;
const MAX_DAV_LIST_OBJECTS = 10_000;
const MAX_DAV_MUTATION_OBJECTS = 400;
const MAX_DAV_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_OBJECT_KEY_BYTES = 1024;
const DAV_WRITE_CONCURRENCY = 8;
const encoder = new TextEncoder();
const DAV_MUTATION_LEASE_PREFIX = 'webdav:domain:';

async function runDavMutation(
	database: D1Database | undefined,
	leaseKeys: readonly string[],
	operation: () => Promise<Response>,
	onUnavailable?: () => Promise<void>,
): Promise<Response> {
	if (!database) {
		await onUnavailable?.();
		return new Response('Metadata database unavailable', { status: 503 });
	}
	let operationStarted = false;
	const acquire = async (index: number): Promise<{ acquired: true; value: Response } | { acquired: false }> => {
		if (index >= leaseKeys.length) {
			operationStarted = true;
			return { acquired: true, value: await operation() };
		}
		const result = await withMutationLease(database, leaseKeys[index], () => acquire(index + 1));
		return result.acquired ? result.value : { acquired: false };
	};
	try {
		const result = await acquire(0);
		if (result.acquired) return result.value;
		await onUnavailable?.();
		return new Response('Resource state is busy', { status: 503, headers: { 'Retry-After': '1' } });
	} catch (error) {
		if (!operationStarted) await onUnavailable?.();
		if (error instanceof MutationLeaseLostError) {
			return new Response('Resource state lease was lost', {
				status: 503,
				headers: { 'Retry-After': '1' },
			});
		}
		throw error;
	}
}

async function* listAll(bucket: R2Bucket, prefix: string, isRecursive: boolean = false) {
	let cursor: string | undefined = undefined;
	do {
		const r2_objects = await bucket.list({
			prefix: prefix,
			delimiter: isRecursive ? undefined : '/',
			cursor: cursor,
			include: ['httpMetadata', 'customMetadata'],
		});

		for (const object of r2_objects.objects) {
			yield object;
		}

		cursor = r2_objects.truncated ? r2_objects.cursor : undefined;
	} while (cursor);
}

async function collectMutationDescendants(bucket: R2Bucket, resourcePath: string): Promise<R2Object[] | null> {
	const descendants: R2Object[] = [];
	for await (const object of listAll(bucket, `${resourcePath}/`, true)) {
		descendants.push(object);
		if (descendants.length > MAX_DAV_MUTATION_OBJECTS) return null;
	}
	return descendants;
}

async function deleteObjectBatch(bucket: R2Bucket, objects: readonly R2Object[]): Promise<void> {
	return deleteKeyBatch(
		bucket,
		objects.map((object) => object.key),
	);
}

async function deleteKeyBatch(bucket: R2Bucket, keys: readonly string[]): Promise<void> {
	for (let offset = 0; offset < keys.length; offset += 1_000) {
		await bucket.delete(keys.slice(offset, offset + 1_000));
	}
}

async function copyDavObjects(
	bucket: R2Bucket,
	sourceRoot: string,
	destinationRoot: string,
	objects: readonly R2Object[],
	preserveLocks: boolean,
	destinationEtags: ReadonlyMap<string, string | null>,
): Promise<boolean> {
	const copiedObjects: R2Object[] = [];
	const cleanupCopies = async () => {
		for (const copied of copiedObjects) {
			try {
				// R2 has no conditional delete. Re-check our write's ETag so cleanup
				// does not knowingly remove a newer object written by another actor.
				const current = await bucket.head(copied.key);
				if (current?.etag === copied.etag) await bucket.delete(copied.key);
			} catch (error) {
				console.error('Partial DAV copy cleanup failed', error);
			}
		}
	};
	for (let offset = 0; offset < objects.length; offset += DAV_WRITE_CONCURRENCY) {
		const batch = objects.slice(offset, offset + DAV_WRITE_CONCURRENCY);
		const results = await Promise.allSettled(
			batch.map(async (object) => {
				const target = copyTargetPath(sourceRoot, destinationRoot, object.key);
				const source = await bucket.get(object.key, { onlyIf: { etagMatches: object.etag } });
				if (source === null || !('body' in source)) return null;
				try {
					const expectedDestination = destinationEtags.get(target);
					const written = await bucket.put(target, source.body, {
						...(destinationEtags.has(target)
							? {
									onlyIf:
										expectedDestination === null
											? new Headers({ 'If-None-Match': '*' })
											: { etagMatches: expectedDestination! },
								}
							: {}),
						httpMetadata: source.httpMetadata,
						customMetadata: preserveLocks
							? getMovedCustomMetadata(source.customMetadata, target)
							: getCopiedCustomMetadata(source.customMetadata),
					});
					if (written === null) await cancelBody(source.body);
					return written;
				} catch (error) {
					await cancelBody(source.body);
					throw error;
				}
			}),
		);
		let failed = false;
		for (const result of results) {
			if (result.status === 'fulfilled' && result.value !== null) copiedObjects.push(result.value);
			else failed = true;
		}
		if (failed) {
			await cleanupCopies();
			return false;
		}
	}
	return true;
}

function copyTargetPath(sourceRoot: string, destinationRoot: string, sourceKey: string): string {
	const relative = sourceKey === sourceRoot ? '' : sourceKey.slice(sourceRoot.length + 1);
	return relative ? `${destinationRoot}/${relative}` : destinationRoot;
}

function hasValidCopyTargets(sourceRoot: string, destinationRoot: string, objects: readonly R2Object[]): boolean {
	return objects.every(
		(object) =>
			encoder.encode(copyTargetPath(sourceRoot, destinationRoot, object.key)).byteLength <= MAX_OBJECT_KEY_BYTES,
	);
}

async function assertHttpWritePreconditions(
	request: Request,
	bucket: R2Bucket,
	resourcePath: string,
): Promise<Response | null> {
	const headers = new Headers();
	let hasPrecondition = false;
	for (const name of ['If-Match', 'If-None-Match', 'If-Unmodified-Since']) {
		const value = request.headers.get(name);
		if (value !== null) {
			headers.set(name, value);
			hasPrecondition = true;
		}
	}
	if (!hasPrecondition) return null;
	const conditional = await bucket.get(resourcePath, { onlyIf: headers });
	if (conditional === null) return new Response('Not Found', { status: 404 });
	if (!('body' in conditional)) return new Response('Precondition Failed', { status: 412 });
	await cancelBody(conditional.body);
	return null;
}

/** Release the fetched source when R2 rejects a metadata-only rewrite. */
async function rewriteDavMetadata(
	bucket: R2Bucket,
	source: R2ObjectBody,
	customMetadata: Record<string, string>,
): Promise<R2Object | null> {
	try {
		const written = await bucket.put(source.key, source.body, {
			onlyIf: { etagMatches: source.etag },
			httpMetadata: source.httpMetadata,
			customMetadata,
		});
		if (written === null) await cancelBody(source.body);
		return written;
	} catch (error) {
		await cancelBody(source.body);
		throw error;
	}
}

type DavProperties = {
	creationdate: string | undefined;
	displayname: string | undefined;
	getcontentlanguage: string | undefined;
	getcontentlength: string | undefined;
	getcontenttype: string | undefined;
	getetag: string | undefined;
	getlastmodified: string | undefined;
	resourcetype: string;
	supportedlock: string;
	lockdiscovery: string;
};

type LockDetails = {
	token: string;
	owner: string | undefined;
	scope: 'exclusive' | 'shared';
	depth: '0' | 'infinity';
	timeout: string;
	expiresAt: number;
	root: string;
};

type DeadProperty = {
	namespaceURI: string;
	localName: string;
	prefix: string | null;
	valueXml: string;
};

type PropfindRequest =
	| {
			mode: 'allprop';
	  }
	| {
			mode: 'propname';
	  }
	| {
			mode: 'prop';
			properties: DeadProperty[];
	  };

type ProppatchOperation = {
	action: 'set' | 'remove';
	property: DeadProperty;
};

const DEFAULT_LOCK_TIMEOUT = 3600;
const MAX_LOCK_TIMEOUT = 365 * 24 * 60 * 60;
const VALID_LOCK_DEPTHS = ['0', 'infinity'] as const;
const LOCK_METADATA_KEYS = [
	'lock_token',
	'lock_owner',
	'lock_scope',
	'lock_depth',
	'lock_timeout',
	'lock_expires_at',
	'lock_root',
	'lock_records',
];
const RAW_XML_DAV_PROPERTIES = new Set(['resourcetype', 'supportedlock', 'lockdiscovery']);
const DAV_NAMESPACE = 'DAV:';
const DEAD_PROPERTY_PREFIX = 'dead_property:';
const LOCK_RECORDS_METADATA_KEY = 'lock_records';
const LOCK_NULL_METADATA_KEY = 'dav_lock_null';

function escapeXml(value: string): string {
	return value
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&apos;');
}

function getResourceHref(key: string, isCollection: boolean): string {
	const encodeHrefPath = (href: string): string => {
		if (href === '/') {
			return '/';
		}
		return href
			.split('/')
			.map((segment, index) => (index === 0 ? segment : encodeURIComponent(segment)))
			.join('/');
	};

	if (key === STORAGE_ROOT || key === '') {
		return '/';
	}
	const visibleKey = key.startsWith(`${STORAGE_ROOT}/`) ? key.slice(STORAGE_ROOT.length + 1) : key;
	return encodeHrefPath(`/${visibleKey + (isCollection ? '/' : '')}`);
}

function decodeResourcePath(pathname: string): string {
	let resourcePath = pathname.slice(1);
	resourcePath = resourcePath.endsWith('/') ? resourcePath.slice(0, -1) : resourcePath;
	if (resourcePath === '') {
		return '';
	}
	return resourcePath
		.split('/')
		.map((segment) => {
			try {
				return decodeURIComponent(segment);
			} catch {
				return segment;
			}
		})
		.join('/');
}

function hasValidResourcePath(pathname: string): boolean {
	// Keep one canonical URL spelling for each R2 key. Repeated leading or
	// trailing separators otherwise alias the root or create keys ending in '/'.
	if (!pathname.startsWith('/') || pathname.startsWith('//') || pathname.endsWith('//')) return false;
	const trimmed = pathname.replace(/^\/+|\/+$/g, '');
	if (!trimmed) return true;
	if (pathname.length > 4_096) return false;
	const segments = trimmed.split('/');
	if (segments.some((segment) => !segment)) return false;
	const decodedSegments: string[] = [];
	for (const segment of segments) {
		try {
			const decoded = decodeURIComponent(segment);
			if (!validFilePathSegment(decoded)) return false;
			decodedSegments.push(decoded);
		} catch {
			return false;
		}
	}
	return encoder.encode(`${STORAGE_ROOT}/${decodedSegments.join('/')}`).byteLength <= MAX_OBJECT_KEY_BYTES;
}

function getParentPath(resourcePath: string): string {
	let normalizedPath = resourcePath.endsWith('/') ? resourcePath.slice(0, -1) : resourcePath;
	return normalizedPath.split('/').slice(0, -1).join('/');
}

async function hasCollectionResource(bucket: R2Bucket, resourcePath: string): Promise<boolean> {
	if (resourcePath === '') {
		return true;
	}

	let resource = await bucket.head(resourcePath);
	if (resource !== null) {
		return resource.customMetadata?.resourcetype === '<collection />';
	}

	let descendants = await bucket.list({
		prefix: resourcePath + '/',
		limit: 1,
	});
	return descendants.objects.length > 0;
}

function parseDestinationPath(destinationHeader: string, requestUrl: string): string | null {
	try {
		let destinationUrl = new URL(destinationHeader, requestUrl);
		if (destinationUrl.origin !== new URL(requestUrl).origin) {
			return null;
		}
		if (!hasValidResourcePath(destinationUrl.pathname)) return null;
		return toStoragePath(decodeResourcePath(destinationUrl.pathname));
	} catch {
		return null;
	}
}

function isSameOrDescendantPath(resourcePath: string, destinationPath: string): boolean {
	if (destinationPath === resourcePath) {
		return true;
	}
	if (resourcePath === '') {
		return destinationPath !== '';
	}
	return destinationPath.startsWith(`${resourcePath}/`);
}

function createdResponse(
	resourcePath: string,
	isCollection: boolean,
	body: BodyInit | null = '',
	headers: HeadersInit = {},
): Response {
	let responseHeaders = new Headers(headers);
	responseHeaders.set('Location', getResourceHref(resourcePath, isCollection));
	return new Response(body, {
		status: 201,
		headers: responseHeaders,
	});
}

function renderDavProperty(propName: string, value: string): string {
	let content = RAW_XML_DAV_PROPERTIES.has(propName) ? value : escapeXml(value);
	return `<${propName}>${content}</${propName}>`;
}

function serializeNodeChildren(node: Node): string {
	let xml = '';
	for (let child = node.firstChild; child !== null; child = child.nextSibling) {
		xml += child.toString();
	}
	return xml;
}

function getDeadPropertyKey(namespaceURI: string, localName: string): string {
	return `${DEAD_PROPERTY_PREFIX}${encodeURIComponent(namespaceURI)}:${encodeURIComponent(localName)}`;
}

function getDeadProperty(
	metadata: Record<string, string> | undefined,
	namespaceURI: string,
	localName: string,
): DeadProperty | null {
	let value = metadata?.[getDeadPropertyKey(namespaceURI, localName)];
	if (value === undefined) {
		return null;
	}
	try {
		const parsed = JSON.parse(value) as unknown;
		return isDeadProperty(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function getDeadProperties(metadata: Record<string, string> | undefined): DeadProperty[] {
	if (metadata === undefined) {
		return [];
	}
	return Object.entries(metadata).flatMap(([key, value]) => {
		if (!key.startsWith(DEAD_PROPERTY_PREFIX)) return [];
		try {
			const parsed = JSON.parse(value) as unknown;
			return isDeadProperty(parsed) ? [parsed] : [];
		} catch {
			return [];
		}
	});
}

function isDeadProperty(value: unknown): value is DeadProperty {
	if (!value || typeof value !== 'object') return false;
	const property = value as Partial<DeadProperty>;
	return (
		typeof property.namespaceURI === 'string' &&
		property.namespaceURI.length <= 500 &&
		typeof property.localName === 'string' &&
		property.localName.length <= 128 &&
		isValidXmlTagName(property.localName) &&
		(property.prefix === null ||
			(typeof property.prefix === 'string' && property.prefix.length <= 64 && isValidXmlTagName(property.prefix))) &&
		typeof property.valueXml === 'string' &&
		property.valueXml.length <= 8_192
	);
}

function renderPropertyElement(property: DeadProperty): string {
	let qualifiedName = property.prefix ? `${property.prefix}:${property.localName}` : property.localName;
	let namespaceDeclaration =
		property.namespaceURI === ''
			? ' xmlns=""'
			: property.prefix
				? ` xmlns:${property.prefix}="${escapeXml(property.namespaceURI)}"`
				: ` xmlns="${escapeXml(property.namespaceURI)}"`;
	return `<${qualifiedName}${namespaceDeclaration}>${property.valueXml}</${qualifiedName}>`;
}

function renderEmptyPropertyElement(property: DeadProperty): string {
	let qualifiedName = property.prefix ? `${property.prefix}:${property.localName}` : property.localName;
	let namespaceDeclaration =
		property.namespaceURI === ''
			? ' xmlns=""'
			: property.prefix
				? ` xmlns:${property.prefix}="${escapeXml(property.namespaceURI)}"`
				: ` xmlns="${escapeXml(property.namespaceURI)}"`;
	return `<${qualifiedName}${namespaceDeclaration} />`;
}

function getElementProperty(element: Element): DeadProperty | null {
	if (element.prefix && (element.namespaceURI === null || element.namespaceURI === '')) {
		return null;
	}
	const property: DeadProperty = {
		namespaceURI: element.namespaceURI ?? '',
		localName: element.localName ?? element.nodeName,
		prefix: element.prefix,
		valueXml: serializeNodeChildren(element),
	};
	return isDeadProperty(property) ? property : null;
}

function parseXmlDocument(body: string): Document | null {
	if (/<!DOCTYPE|<!ENTITY/i.test(body)) return null;
	let errors: string[] = [];
	let document = new DOMParser({
		onError: (level, message) => {
			if (level !== 'warning') errors.push(message);
		},
	}).parseFromString(body, 'application/xml');
	if (errors.length > 0) {
		return null;
	}
	return document;
}

function getChildElements(element: Element): Element[] {
	let children: Element[] = [];
	for (let child = element.firstChild; child !== null; child = child.nextSibling) {
		if (child.nodeType === child.ELEMENT_NODE) {
			children.push(child as Element);
		}
	}
	return children;
}

function getLocalName(element: Element): string {
	return element.localName ?? element.nodeName;
}

function parsePropfindRequest(body: string): PropfindRequest | null {
	if (body.trim() === '') {
		return { mode: 'allprop' };
	}
	let document = parseXmlDocument(body);
	if (
		document === null ||
		document.documentElement === null ||
		document.documentElement.namespaceURI !== DAV_NAMESPACE ||
		getLocalName(document.documentElement) !== 'propfind'
	) {
		return null;
	}
	const propfindChildren = getChildElements(document.documentElement);
	if (propfindChildren.some((child) => child.namespaceURI !== DAV_NAMESPACE)) return null;
	const controls = propfindChildren.filter((child) => getLocalName(child) !== 'include');
	if (controls.length !== 1) return null;
	const control = controls[0];
	const mode = getLocalName(control);
	if (mode === 'propname') {
		return getChildElements(control).length === 0 && propfindChildren.length === 1 ? { mode: 'propname' } : null;
	}
	if (mode === 'prop') {
		if (propfindChildren.length !== 1) return null;
		const propElement = control;
		const propertyElements = getChildElements(propElement);
		if (propertyElements.length > MAX_PROPFIND_PROPERTIES) return null;
		let properties = propertyElements.map(getElementProperty);
		if (properties.some((property) => property === null)) {
			return null;
		}
		return {
			mode: 'prop',
			properties: properties as DeadProperty[],
		};
	}
	if (mode === 'allprop' && getChildElements(control).length === 0) {
		const includes = propfindChildren.filter((child) => getLocalName(child) === 'include');
		if (includes.length > 1) return null;
		if (includes.length === 1) {
			const includedProperties = getChildElements(includes[0]);
			if (
				includedProperties.length > MAX_PROPFIND_PROPERTIES ||
				includedProperties.some((property) => !getElementProperty(property))
			) {
				return null;
			}
		}
		return { mode: 'allprop' };
	}
	return null;
}

function parseProppatchRequest(body: string): { operations: ProppatchOperation[] } | null {
	let document = parseXmlDocument(body);
	if (
		document === null ||
		document.documentElement === null ||
		document.documentElement.namespaceURI !== DAV_NAMESPACE ||
		getLocalName(document.documentElement) !== 'propertyupdate'
	) {
		return null;
	}
	let operations: ProppatchOperation[] = [];
	for (const actionElement of getChildElements(document.documentElement)) {
		if (actionElement.namespaceURI !== DAV_NAMESPACE) return null;
		let action = getLocalName(actionElement);
		if (action !== 'set' && action !== 'remove') {
			return null;
		}
		const actionChildren = getChildElements(actionElement);
		if (
			actionChildren.length !== 1 ||
			actionChildren[0].namespaceURI !== DAV_NAMESPACE ||
			getLocalName(actionChildren[0]) !== 'prop'
		) {
			return null;
		}
		const propElement = actionChildren[0];
		for (const propertyElement of getChildElements(propElement)) {
			let property = getElementProperty(propertyElement);
			if (property === null) {
				return null;
			}
			operations.push({ action, property });
			if (operations.length > 100) return null;
		}
	}
	return operations.length > 0 ? { operations } : null;
}

function getSupportedLock(): string {
	return [
		'<lockentry><lockscope><exclusive /></lockscope><locktype><write /></locktype></lockentry>',
		'<lockentry><lockscope><shared /></lockscope><locktype><write /></locktype></lockentry>',
	].join('');
}

function determineLockDepth(
	resourceType: string | undefined,
	depthHeader: (typeof VALID_LOCK_DEPTHS)[number] | null,
): '0' | 'infinity' {
	if (resourceType === '<collection />') {
		return depthHeader ?? 'infinity';
	}
	return depthHeader === 'infinity' ? 'infinity' : '0';
}

function normalizeLockToken(lockToken: string): string {
	return lockToken
		.trim()
		.replace(/^<|>$/g, '')
		.replace(/^(?:urn:uuid:|opaquelocktoken:)/, '');
}

function normalizeLockDetails(lockDetails: Partial<LockDetails> & Pick<LockDetails, 'token'>): LockDetails | null {
	let expiresAt = Number(lockDetails.expiresAt ?? 0);
	if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
		expiresAt = Date.now() + DEFAULT_LOCK_TIMEOUT * 1000;
	}
	if (expiresAt <= Date.now()) {
		return null;
	}

	return {
		token: lockDetails.token,
		owner: lockDetails.owner,
		scope: lockDetails.scope === 'shared' ? 'shared' : 'exclusive',
		depth: lockDetails.depth === 'infinity' ? 'infinity' : '0',
		timeout: lockDetails.timeout ?? `Second-${DEFAULT_LOCK_TIMEOUT}`,
		expiresAt,
		root: lockDetails.root ?? '/',
	};
}

function getLockDetails(customMetadata: Record<string, string> | undefined): LockDetails[] {
	let records = customMetadata?.[LOCK_RECORDS_METADATA_KEY];
	if (records !== undefined) {
		try {
			let parsed = JSON.parse(records);
			if (Array.isArray(parsed)) {
				return parsed.flatMap((lockDetails) => {
					if (lockDetails && typeof lockDetails === 'object' && typeof lockDetails.token === 'string') {
						let normalized = normalizeLockDetails(lockDetails as Partial<LockDetails> & Pick<LockDetails, 'token'>);
						return normalized === null ? [] : [normalized];
					}
					return [];
				});
			}
		} catch {}
	}

	let token = customMetadata?.lock_token;
	if (token === undefined) {
		return [];
	}

	let normalized = normalizeLockDetails({
		token,
		owner: customMetadata?.lock_owner,
		scope: customMetadata?.lock_scope === 'shared' ? 'shared' : 'exclusive',
		depth: customMetadata?.lock_depth === 'infinity' ? 'infinity' : '0',
		timeout: customMetadata?.lock_timeout ?? `Second-${DEFAULT_LOCK_TIMEOUT}`,
		expiresAt: Number(customMetadata?.lock_expires_at ?? 0),
		root: customMetadata?.lock_root ?? '/',
	});
	return normalized === null ? [] : [normalized];
}

function getLockDiscovery(lockDetails: LockDetails | LockDetails[]): string {
	let lockDetailList = Array.isArray(lockDetails) ? lockDetails : [lockDetails];
	return lockDetailList
		.map(
			(lockDetail) =>
				`<activelock><locktype><write /></locktype><lockscope><${lockDetail.scope} /></lockscope><depth>${lockDetail.depth}</depth>${lockDetail.owner ? `<owner>${escapeXml(lockDetail.owner)}</owner>` : ''}<timeout>${escapeXml(lockDetail.timeout)}</timeout><locktoken><href>urn:uuid:${escapeXml(lockDetail.token)}</href></locktoken><lockroot><href>${escapeXml(lockDetail.root)}</href></lockroot></activelock>`,
		)
		.join('');
}

function stripLockMetadata(customMetadata: Record<string, string> | undefined): Record<string, string> {
	let metadata = customMetadata ? { ...customMetadata } : {};
	for (const key of LOCK_METADATA_KEYS) {
		delete metadata[key];
	}
	return metadata;
}

function withLockMetadata(
	customMetadata: Record<string, string> | undefined,
	lockDetails: LockDetails | LockDetails[],
): Record<string, string> {
	let lockDetailList = Array.isArray(lockDetails) ? lockDetails : [lockDetails];
	if (lockDetailList.length === 0) {
		return stripLockMetadata(customMetadata);
	}
	return {
		...stripLockMetadata(customMetadata),
		[LOCK_RECORDS_METADATA_KEY]: JSON.stringify(lockDetailList),
	};
}

function getPreservedCustomMetadata(customMetadata: Record<string, string> | undefined): Record<string, string> {
	let lockDetails = getLockDetails(customMetadata);
	if (lockDetails.length === 0) {
		return stripLockMetadata(customMetadata);
	}
	return withLockMetadata(customMetadata, lockDetails);
}

function getMovedCustomMetadata(
	customMetadata: Record<string, string> | undefined,
	target: string,
): Record<string, string> {
	const lockDetails = getLockDetails(customMetadata);
	if (lockDetails.length === 0) return stripLockMetadata(customMetadata);
	const isCollection = customMetadata?.resourcetype === '<collection />';
	return withLockMetadata(
		customMetadata,
		lockDetails.map((lockDetail) => ({ ...lockDetail, root: getResourceHref(target, isCollection) })),
	);
}

function getCopiedCustomMetadata(customMetadata: Record<string, string> | undefined): Record<string, string> {
	const metadata = stripLockMetadata(customMetadata);
	delete metadata[LOCK_NULL_METADATA_KEY];
	return metadata;
}

function getCustomMetadataSize(customMetadata: Record<string, string>): number {
	return Object.entries(customMetadata).reduce(
		(total, [key, value]) => total + encoder.encode(key).byteLength + encoder.encode(value).byteLength,
		0,
	);
}

function isProtectedProperty(propName: string | DeadProperty): boolean {
	let localPropName = typeof propName === 'string' ? (propName.split(':').pop() ?? propName) : propName.localName;
	return (
		LOCK_METADATA_KEYS.includes(localPropName) ||
		localPropName === LOCK_NULL_METADATA_KEY ||
		localPropName === 'supportedlock' ||
		localPropName === 'lockdiscovery'
	);
}

function isValidXmlTagName(propName: string): boolean {
	return /^[A-Za-z_][A-Za-z0-9._:-]*$/.test(propName);
}

function parseTimeout(timeoutHeader: string | null): { timeout: string; expiresAt: number } {
	if (timeoutHeader === null) {
		return {
			timeout: `Second-${DEFAULT_LOCK_TIMEOUT}`,
			expiresAt: Date.now() + DEFAULT_LOCK_TIMEOUT * 1000,
		};
	}

	for (const item of timeoutHeader.split(',').map((value) => value.trim())) {
		if (item.toLowerCase() === 'infinite') {
			return {
				timeout: 'Infinite',
				expiresAt: Date.now() + MAX_LOCK_TIMEOUT * 1000,
			};
		}

		let seconds = Number(item.match(/^Second-(\d+)$/i)?.[1] ?? NaN);
		if (Number.isFinite(seconds) && seconds > 0) {
			seconds = Math.min(seconds, MAX_LOCK_TIMEOUT);
			return {
				timeout: `Second-${seconds}`,
				expiresAt: Date.now() + seconds * 1000,
			};
		}
	}

	return {
		timeout: `Second-${DEFAULT_LOCK_TIMEOUT}`,
		expiresAt: Date.now() + DEFAULT_LOCK_TIMEOUT * 1000,
	};
}

function getRequestLockTokens(request: Request): string[] {
	let lockTokens: string[] = [];
	let directLockToken = request.headers.get('Lock-Token');
	if (directLockToken) {
		lockTokens.push(normalizeLockToken(directLockToken));
	}

	let ifHeader = request.headers.get('If');
	if (ifHeader) {
		for (const match of ifHeader.matchAll(/<([^>]+)>/g)) {
			let token = normalizeLockToken(match[1]);
			if (token !== '') {
				lockTokens.push(token);
			}
		}
	}

	return [...new Set(lockTokens)];
}

function hasAlwaysFalseIfCondition(request: Request): boolean {
	let ifHeader = request.headers.get('If') ?? '';
	return ifHeader.includes('<DAV:no-lock>') && !ifHeader.includes('Not <DAV:no-lock>');
}

function parseLockInfo(body: string): { scope: LockDetails['scope']; owner?: string } | null {
	const document = parseXmlDocument(body);
	const root = document?.documentElement;
	if (root === null || root === undefined || root.namespaceURI !== DAV_NAMESPACE || getLocalName(root) !== 'lockinfo') {
		return null;
	}
	const children = getChildElements(root);
	if (
		children.some(
			(child) =>
				child.namespaceURI !== DAV_NAMESPACE || !['lockscope', 'locktype', 'owner'].includes(getLocalName(child)),
		)
	)
		return null;
	const scopeElements = children.filter(
		(child) => child.namespaceURI === DAV_NAMESPACE && getLocalName(child) === 'lockscope',
	);
	const typeElements = children.filter(
		(child) => child.namespaceURI === DAV_NAMESPACE && getLocalName(child) === 'locktype',
	);
	if (scopeElements.length !== 1 || typeElements.length !== 1) return null;
	const scopes = getChildElements(scopeElements[0]).filter((child) => child.namespaceURI === DAV_NAMESPACE);
	const types = getChildElements(typeElements[0]).filter((child) => child.namespaceURI === DAV_NAMESPACE);
	if (scopes.length !== 1 || types.length !== 1 || getLocalName(types[0]) !== 'write') return null;
	const scopeName = getLocalName(scopes[0]);
	if (scopeName !== 'exclusive' && scopeName !== 'shared') return null;
	const ownerElements = children.filter(
		(child) => child.namespaceURI === DAV_NAMESPACE && getLocalName(child) === 'owner',
	);
	if (ownerElements.length > 1) return null;
	const owner = ownerElements[0]?.textContent?.trim().slice(0, MAX_LOCK_OWNER_LENGTH);
	return { scope: scopeName, ...(owner ? { owner } : {}) };
}

function fromR2Object(object: R2Object | null | undefined): DavProperties {
	if (object === null || object === undefined) {
		return {
			creationdate: new Date().toUTCString(),
			displayname: undefined,
			getcontentlanguage: undefined,
			getcontentlength: '0',
			getcontenttype: undefined,
			getetag: undefined,
			getlastmodified: new Date().toUTCString(),
			resourcetype: '<collection />',
			supportedlock: getSupportedLock(),
			lockdiscovery: '',
		};
	}

	let isCollection = object.customMetadata?.resourcetype === '<collection />';
	const modified = object.uploaded.toUTCString();
	const lockDetails = getLockDetails(object.customMetadata);
	return {
		creationdate: modified,
		displayname: object.httpMetadata?.contentDisposition,
		getcontentlanguage: object.httpMetadata?.contentLanguage,
		getcontentlength: object.size.toString(),
		getcontenttype: object.httpMetadata?.contentType,
		getetag: object.etag,
		getlastmodified: modified,
		resourcetype: object.customMetadata?.resourcetype ?? '',
		supportedlock: getSupportedLock(),
		lockdiscovery:
			lockDetails.length === 0
				? ''
				: getLockDiscovery(
						lockDetails.map((lockDetail) => ({
							...lockDetail,
							root: getResourceHref(object.key, isCollection),
						})),
					),
	};
}

function renderPropstat(status: string, properties: string[]): string {
	if (properties.length === 0) {
		return '';
	}
	return `
		<propstat>
			<prop>
			${properties.join('\n				')}
			</prop>
			<status>${status}</status>
		</propstat>`;
}

function make_resource_path(request: Request): string {
	return toStoragePath(decodeResourcePath(new URL(request.url).pathname));
}

function toStoragePath(resourcePath: string): string {
	return resourcePath === '' ? STORAGE_ROOT : `${STORAGE_ROOT}/${resourcePath}`;
}

function mutationLeaseDomain(resourcePath: string): string {
	const relative = resourcePath === STORAGE_ROOT ? '$root' : resourcePath.slice(STORAGE_ROOT.length + 1);
	return `${DAV_MUTATION_LEASE_PREFIX}${encodeURIComponent(relative.split('/')[0] || '$root')}`;
}

function mutationLeaseKeys(request: Request): string[] {
	const paths = [make_resource_path(request)];
	if (request.method === 'COPY' || request.method === 'MOVE') {
		const destination = request.headers.get('Destination');
		if (destination !== null) {
			const destinationPath = parseDestinationPath(destination, request.url);
			if (destinationPath !== null) paths.push(destinationPath);
		}
	}
	return [...new Set(paths.map(mutationLeaseDomain))].sort();
}

async function assertLockPermission(
	request: Request,
	bucket: R2Bucket,
	resourcePath: string,
): Promise<Response | null> {
	if (hasAlwaysFalseIfCondition(request)) {
		return new Response('Precondition Failed', { status: 412 });
	}
	let lockTokens = getRequestLockTokens(request);
	let candidates: string[] = [];

	for (let current = resourcePath; current !== ''; current = current.split('/').slice(0, -1).join('/')) {
		candidates.push(current);
	}

	for (const candidate of candidates) {
		let object = await bucket.head(candidate);
		let lockDetails = getLockDetails(object?.customMetadata).filter(
			(lockDetail) => candidate === resourcePath || lockDetail.depth === 'infinity',
		);
		if (lockDetails.length === 0) {
			continue;
		}

		if (!lockDetails.some((lockDetail) => lockTokens.includes(lockDetail.token))) {
			return new Response('Locked', { status: 423 });
		}
	}

	return null;
}

async function assertRecursiveDeletePermission(
	request: Request,
	bucket: R2Bucket,
	resourcePath: string,
	descendants?: readonly R2Object[],
): Promise<Response | null> {
	let lockResponse = await assertLockPermission(request, bucket, resourcePath);
	if (lockResponse !== null) {
		return lockResponse;
	}

	let lockTokens = getRequestLockTokens(request);
	const listedDescendants = descendants ?? (await collectMutationDescendants(bucket, resourcePath));
	if (listedDescendants === null) return new Response('Insufficient Storage', { status: 507 });
	for (const descendant of listedDescendants) {
		let lockDetails = getLockDetails(descendant.customMetadata);
		if (lockDetails.length > 0 && !lockDetails.some((lockDetail) => lockTokens.includes(lockDetail.token))) {
			return new Response('Locked', { status: 423 });
		}
	}

	return null;
}

async function findMatchingLock(
	request: Request,
	bucket: R2Bucket,
	resourcePath: string,
): Promise<{ resource: R2Object; lockDetails: LockDetails } | null> {
	let lockTokens = getRequestLockTokens(request);
	for (let current = resourcePath; ; current = current.split('/').slice(0, -1).join('/')) {
		let resource = await bucket.head(current);
		let lockDetails = getLockDetails(resource?.customMetadata).find(
			(lockDetail) =>
				lockTokens.includes(lockDetail.token) && (current === resourcePath || lockDetail.depth === 'infinity'),
		);
		if (resource !== null && lockDetails !== undefined) {
			return { resource, lockDetails };
		}
		if (current === '') {
			break;
		}
	}
	return null;
}

async function assertNewLockPermission(
	request: Request,
	bucket: R2Bucket,
	resourcePath: string,
	scope: LockDetails['scope'],
): Promise<Response | null> {
	if (hasAlwaysFalseIfCondition(request)) return new Response('Precondition Failed', { status: 412 });
	for (let current = resourcePath; current !== ''; current = getParentPath(current)) {
		const object = await bucket.head(current);
		const conflicting = getLockDetails(object?.customMetadata).some(
			(lock) =>
				(current === resourcePath || lock.depth === 'infinity') &&
				(scope === 'exclusive' || lock.scope === 'exclusive'),
		);
		// Submitting an existing token authorizes writes, but cannot make two
		// overlapping exclusive locks compatible.
		if (conflicting) return new Response('Locked', { status: 423 });
	}
	return null;
}

function fileReadResponse(request: Request, object: R2Object, body: ReadableStream | null): Response {
	const { rangeOffset, rangeEnd, contentLength } = objectContentRange(object);
	const rangeRequested = request.headers.has('Range') && object.range !== undefined;
	return new Response(body, {
		status: rangeRequested ? 206 : 200,
		headers: {
			'Accept-Ranges': 'bytes',
			'Content-Type': object.httpMetadata?.contentType ?? 'application/octet-stream',
			'Content-Length': contentLength.toString(),
			ETag: object.httpEtag,
			'Last-Modified': object.uploaded.toUTCString(),
			...(rangeRequested ? { 'Content-Range': `bytes ${rangeOffset}-${rangeEnd}/${object.size}` } : {}),
			...(object.httpMetadata?.contentDisposition
				? {
						'Content-Disposition': object.httpMetadata.contentDisposition,
					}
				: {}),
			...(object.httpMetadata?.contentEncoding
				? {
						'Content-Encoding': object.httpMetadata.contentEncoding,
					}
				: {}),
			...(object.httpMetadata?.contentLanguage
				? {
						'Content-Language': object.httpMetadata.contentLanguage,
					}
				: {}),
			...(object.httpMetadata?.cacheControl
				? {
						'Cache-Control': object.httpMetadata.cacheControl,
					}
				: {}),
			...(object.httpMetadata?.cacheExpiry
				? {
						'Cache-Expiry': object.httpMetadata.cacheExpiry.toISOString(),
					}
				: {}),
			'Content-Security-Policy': "sandbox; default-src 'none'",
		},
	});
}

const collectionHeaders = {
	'Content-Type': 'text/html; charset=utf-8',
	'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
};

async function collectionHead(request: Request, bucket: R2Bucket): Promise<Response> {
	const resource = await bucket.head(make_resource_path(request));
	return resource?.customMetadata?.resourcetype === '<collection />'
		? new Response(null, { headers: collectionHeaders })
		: new Response(null, { status: 404 });
}

async function handle_head(request: Request, bucket: R2Bucket): Promise<Response> {
	// Conditional and range reads retain R2's precondition handling.
	if (new URL(request.url).pathname.endsWith('/')) return collectionHead(request, bucket);
	const conditions = ['Range', 'If-Match', 'If-None-Match', 'If-Modified-Since', 'If-Unmodified-Since'];
	if (!conditions.some((name) => request.headers.has(name))) {
		const object = await bucket.head(make_resource_path(request));
		return object ? fileReadResponse(request, object, null) : new Response(null, { status: 404 });
	}
	const response = await handle_get(request, bucket);
	await cancelBody(response.body);
	return new Response(null, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

async function handle_get(request: Request, bucket: R2Bucket): Promise<Response> {
	let resource_path = make_resource_path(request);

	if (new URL(request.url).pathname.endsWith('/')) {
		if (resource_path !== '') {
			let resource = await bucket.head(resource_path);
			if (resource === null || resource.customMetadata?.resourcetype !== '<collection />') {
				return new Response('Not Found', { status: 404 });
			}
		}

		let page = '',
			prefix = `${resource_path}/`;
		if (resource_path !== STORAGE_ROOT) {
			page += `<a href="../">..</a><br>`;
		}

		let objectCount = 0;
		let pageBytes = encoder.encode(page).byteLength;
		for await (const object of listAll(bucket, prefix)) {
			if (object.key === resource_path) {
				continue;
			}
			objectCount += 1;
			if (objectCount > MAX_DAV_LIST_OBJECTS) return new Response('Insufficient Storage', { status: 507 });
			let href = getResourceHref(object.key, object.customMetadata?.resourcetype === '<collection />');
			const row = `<a href="${escapeXml(href)}">${escapeXml(
				object.httpMetadata?.contentDisposition ?? object.key.slice(prefix.length),
			)}</a><br>`;
			const rowBytes = encoder.encode(row).byteLength;
			if (pageBytes + rowBytes > MAX_DAV_RESPONSE_BYTES) return new Response('Insufficient Storage', { status: 507 });
			page += row;
			pageBytes += rowBytes;
		}
		const pageSource = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>R2 Storage</title><style>*{box-sizing:border-box;}body{padding:10px;font-family:'Segoe UI','Circular','Roboto','Lato','Helvetica Neue','Arial Rounded MT Bold','sans-serif';}a{display:inline-block;width:100%;color:#000;text-decoration:none;padding:5px 10px;cursor:pointer;border-radius:5px;}a:hover{background-color:#60C590;color:white;}a[href="../"]{background-color:#cbd5e1;}</style></head><body><h1>R2 Storage</h1><div>${page}</div></body></html>`;

		return new Response(pageSource, {
			status: 200,
			headers: collectionHeaders,
		});
	} else {
		let object = await bucket.get(resource_path, {
			onlyIf: request.headers,
			range: request.headers,
		});

		let isR2ObjectBody = (object: R2Object | R2ObjectBody): object is R2ObjectBody => {
			return 'body' in object;
		};

		if (object === null) {
			return new Response('Not Found', { status: 404 });
		} else if (!isR2ObjectBody(object)) {
			return new Response(failedReadIsNotModified(request) ? null : 'Precondition Failed', {
				status: failedReadIsNotModified(request) ? 304 : 412,
				headers: { ETag: object.httpEtag, 'Last-Modified': object.uploaded.toUTCString() },
			});
		} else {
			return fileReadResponse(request, object, object.body);
		}
	}
}

async function handle_put(request: Request, bucket: R2Bucket): Promise<Response> {
	const reject = async (response: Response): Promise<Response> => {
		await cancelBody(request.body);
		return response;
	};
	if (new URL(request.url).pathname.endsWith('/')) {
		return reject(new Response('Method Not Allowed', { status: 405 }));
	}

	let resource_path = make_resource_path(request);
	let lockResponse = await assertLockPermission(request, bucket, resource_path);
	if (lockResponse !== null) {
		return reject(lockResponse);
	}
	let existing = await bucket.head(resource_path);
	if (existing?.customMetadata?.resourcetype === '<collection />') {
		return reject(new Response('Method Not Allowed', { status: 405 }));
	}
	const contentLength = request.headers.get('Content-Length');
	if (contentLength !== null) {
		if (!/^(?:0|[1-9]\d*)$/.test(contentLength)) return reject(new Response('Bad Request', { status: 400 }));
		const length = Number(contentLength);
		if (!Number.isSafeInteger(length)) return reject(new Response('Bad Request', { status: 400 }));
		if (length > MAX_PUT_BYTES) return reject(new Response('Payload Too Large', { status: 413 }));
	}

	// Check if the parent directory exists
	let dirpath = getParentPath(resource_path);
	if (!(await hasCollectionResource(bucket, dirpath))) {
		return reject(new Response('Conflict', { status: 409 }));
	}

	// Passing the request stream through unchanged preserves Cloudflare's fixed-length
	// metadata, which R2 requires for streamed uploads. R2 also enforces its object-size cap.
	const customMetadata = getPreservedCustomMetadata(existing?.customMetadata);
	delete customMetadata[LOCK_NULL_METADATA_KEY];
	const hasClientPrecondition = ['If-Match', 'If-None-Match', 'If-Unmodified-Since'].some((name) =>
		request.headers.has(name),
	);
	const onlyIf = hasClientPrecondition
		? request.headers
		: existing
			? { etagMatches: existing.etag }
			: new Headers({ 'If-None-Match': '*' });
	let written: R2Object | null;
	try {
		written = await bucket.put(resource_path, request.body ?? new Uint8Array(), {
			onlyIf,
			httpMetadata: request.headers,
			customMetadata,
		});
	} catch (error) {
		await cancelBody(request.body);
		throw error;
	}
	if (written === null) return reject(new Response('Precondition Failed', { status: 412 }));
	return existing === null
		? new Response('', { status: 201, headers: { ETag: written.httpEtag } })
		: new Response(null, { status: 204, headers: { ETag: written.httpEtag } });
}

async function handle_delete(request: Request, bucket: R2Bucket): Promise<Response> {
	let resource_path = make_resource_path(request);
	if (resource_path === STORAGE_ROOT) {
		return new Response('The WebDAV root collection cannot be deleted', { status: 403 });
	}
	let resource = await bucket.head(resource_path);
	const isCollection = resource === null || resource.customMetadata?.resourcetype === '<collection />';
	if (!isCollection) {
		const lockResponse = await assertLockPermission(request, bucket, resource_path);
		if (lockResponse !== null) return lockResponse;
		const precondition = await assertHttpWritePreconditions(request, bucket, resource_path);
		if (precondition !== null) return precondition;
		await bucket.delete(resource_path);
		return new Response(null, { status: 204 });
	}
	const descendants = await collectMutationDescendants(bucket, resource_path);
	if (descendants === null) return new Response('Insufficient Storage', { status: 507 });
	if (resource === null && descendants.length === 0) return new Response('Not Found', { status: 404 });
	const lockResponse = await assertRecursiveDeletePermission(request, bucket, resource_path, descendants);
	if (lockResponse !== null) return lockResponse;
	if (resource !== null) {
		const precondition = await assertHttpWritePreconditions(request, bucket, resource_path);
		if (precondition !== null) return precondition;
	} else if (['If-Match', 'If-None-Match', 'If-Unmodified-Since'].some((name) => request.headers.has(name))) {
		return new Response('Precondition Failed', { status: 412 });
	}
	await deleteObjectBatch(bucket, descendants);
	if (resource !== null) await bucket.delete(resource_path);
	return new Response(null, { status: 204 });
}

async function handle_mkcol(request: Request, bucket: R2Bucket): Promise<Response> {
	const body = await readTextBody(request, 0);
	if (!body.ok || body.value.length > 0) {
		return new Response('Unsupported Media Type', { status: 415 });
	}

	let resource_path = make_resource_path(request);
	let lockResponse = await assertLockPermission(request, bucket, resource_path);
	if (lockResponse !== null) {
		return lockResponse;
	}

	// Check if the resource already exists
	let resource = await bucket.head(resource_path);
	if (resource !== null) {
		return new Response('Method Not Allowed', { status: 405 });
	}

	// Check if the parent directory exists
	let parent_dir = getParentPath(resource_path);
	if (!(await hasCollectionResource(bucket, parent_dir))) {
		return new Response('Conflict', { status: 409 });
	}

	const created = await bucket.put(resource_path, new Uint8Array(), {
		httpMetadata: request.headers,
		customMetadata: { resourcetype: '<collection />' },
	});
	return new Response(null, {
		status: 201,
		headers: { ETag: created.httpEtag, 'Last-Modified': created.uploaded.toUTCString() },
	});
}

function generate_propfind_response(object: R2Object | null, propfindRequest: PropfindRequest): string {
	let href =
		object === null ? '/' : getResourceHref(object.key, object.customMetadata?.resourcetype === '<collection />');
	const live = fromR2Object(object);

	let okProperties: string[] = [];
	let missingProperties: string[] = [];

	switch (propfindRequest.mode) {
		case 'allprop': {
			okProperties = [
				...Object.entries(live).flatMap(([key, value]) => (value === undefined ? [] : [renderDavProperty(key, value)])),
				...getDeadProperties(object?.customMetadata).map(renderPropertyElement),
			];
			break;
		}
		case 'propname': {
			okProperties = [
				...Object.entries(live).flatMap(([key, value]) => (value === undefined ? [] : [renderDavProperty(key, '')])),
				...getDeadProperties(object?.customMetadata).map((property) =>
					renderEmptyPropertyElement({ ...property, valueXml: '' }),
				),
			];
			break;
		}
		case 'prop': {
			for (const property of propfindRequest.properties) {
				const liveValue =
					property.namespaceURI === DAV_NAMESPACE && Object.hasOwn(live, property.localName)
						? live[property.localName as keyof DavProperties]
						: undefined;
				if (liveValue !== undefined) {
					okProperties.push(renderDavProperty(property.localName, liveValue));
					continue;
				}
				let deadProperty = getDeadProperty(object?.customMetadata, property.namespaceURI, property.localName);
				if (deadProperty !== null) {
					okProperties.push(renderPropertyElement(deadProperty));
				} else {
					missingProperties.push(renderEmptyPropertyElement({ ...property, valueXml: '' }));
				}
			}
			break;
		}
	}

	return `
	<response>
		<href>${escapeXml(href)}</href>${renderPropstat('HTTP/1.1 200 OK', okProperties)}${renderPropstat('HTTP/1.1 404 Not Found', missingProperties)}
	</response>`;
}

async function handle_propfind(request: Request, bucket: R2Bucket): Promise<Response> {
	let resource_path = make_resource_path(request);
	const body = await readTextBody(request, MAX_XML_BODY_BYTES);
	if (!body.ok)
		return new Response(body.tooLarge ? 'Payload Too Large' : 'Bad Request', {
			status: body.tooLarge ? 413 : 400,
		});
	let propfindRequest = parsePropfindRequest(body.value);
	if (propfindRequest === null) {
		return new Response('Bad Request', { status: 400 });
	}

	let is_collection: boolean;
	let page = `<?xml version="1.0" encoding="utf-8"?>
<multistatus xmlns="DAV:">`;
	let objectCount = 0;
	let responseBytes = encoder.encode(page).byteLength;
	const appendObject = (object: R2Object | null): boolean => {
		objectCount += 1;
		const response = generate_propfind_response(object, propfindRequest);
		const bytes = encoder.encode(response).byteLength;
		if (objectCount > MAX_DAV_LIST_OBJECTS || responseBytes + bytes > MAX_DAV_RESPONSE_BYTES) return false;
		page += response;
		responseBytes += bytes;
		return true;
	};

	if (resource_path === STORAGE_ROOT) {
		const root = await bucket.head(STORAGE_ROOT);
		if (!appendObject(root)) return new Response('Insufficient Storage', { status: 507 });
		is_collection = true;
	} else {
		let object = await bucket.head(resource_path);
		if (object === null) {
			return new Response('Not Found', { status: 404 });
		}
		is_collection = object.customMetadata?.resourcetype === '<collection />';
		if (!appendObject(object)) return new Response('Insufficient Storage', { status: 507 });
	}

	if (is_collection) {
		let depth = request.headers.get('Depth') ?? 'infinity';
		switch (depth) {
			case '0':
				break;
			case '1':
				{
					let prefix = resource_path + '/';
					for await (let object of listAll(bucket, prefix)) {
						if (!appendObject(object)) return new Response('Insufficient Storage', { status: 507 });
					}
				}
				break;
			case 'infinity':
				{
					let prefix = resource_path + '/';
					for await (let object of listAll(bucket, prefix, true)) {
						if (!appendObject(object)) return new Response('Insufficient Storage', { status: 507 });
					}
				}
				break;
			default: {
				return new Response('Bad Request', { status: 400 });
			}
		}
	}

	page += '\n</multistatus>\n';
	return new Response(page, {
		status: 207,
		headers: {
			'Content-Type': 'application/xml; charset=utf-8',
		},
	});
}

async function handle_proppatch(request: Request, bucket: R2Bucket): Promise<Response> {
	const resource_path = make_resource_path(request);
	let lockResponse = await assertLockPermission(request, bucket, resource_path);
	if (lockResponse !== null) {
		return lockResponse;
	}

	// 检查资源是否存在
	let object = await bucket.head(resource_path);
	if (object === null) {
		return new Response('Not Found', { status: 404 });
	}
	const precondition = await assertHttpWritePreconditions(request, bucket, resource_path);
	if (precondition !== null) return precondition;

	const body = await readTextBody(request, MAX_XML_BODY_BYTES);
	if (!body.ok)
		return new Response(body.tooLarge ? 'Payload Too Large' : 'Bad Request', {
			status: body.tooLarge ? 413 : 400,
		});
	let parsedRequest = parseProppatchRequest(body.value);
	if (parsedRequest === null) {
		return new Response('Bad Request', { status: 400 });
	}
	const { operations } = parsedRequest;

	// 复制原有的自定义元数据
	const customMetadata = getPreservedCustomMetadata(object.customMetadata);
	const successfulSetProperties: DeadProperty[] = [];
	const failedSetProperties: DeadProperty[] = [];
	const successfulRemoveProperties: DeadProperty[] = [];
	const failedRemoveProperties: DeadProperty[] = [];

	// 更新元数据
	for (const operation of operations) {
		if (isProtectedProperty(operation.property)) {
			if (operation.action === 'set') {
				failedSetProperties.push(operation.property);
			} else {
				failedRemoveProperties.push(operation.property);
			}
			continue;
		}
		if (operation.action === 'set') {
			const encoded = JSON.stringify(operation.property);
			const key = getDeadPropertyKey(operation.property.namespaceURI, operation.property.localName);
			const nextMetadata = { ...customMetadata, [key]: encoded };
			if (getCustomMetadataSize(nextMetadata) > MAX_CUSTOM_METADATA_BYTES) {
				failedSetProperties.push(operation.property);
				continue;
			}
			customMetadata[key] = encoded;
			successfulSetProperties.push(operation.property);
		} else {
			delete customMetadata[getDeadPropertyKey(operation.property.namespaceURI, operation.property.localName)];
			successfulRemoveProperties.push(operation.property);
		}
	}

	const hasFailures = failedSetProperties.length > 0 || failedRemoveProperties.length > 0;
	if (!hasFailures) {
		// 更新对象的元数据
		const src = await bucket.get(object.key, { onlyIf: { etagMatches: object.etag } });
		if (src === null) {
			return new Response('Not Found', { status: 404 });
		}
		if (!('body' in src)) return new Response('Precondition Failed', { status: 412 });
		const written = await rewriteDavMetadata(bucket, src, customMetadata);
		if (written === null) return new Response('Precondition Failed', { status: 412 });
	}

	// 构造响应
	let propstats = new Map<string, string[]>();
	const appendPropstat = (property: DeadProperty, status: string) => {
		let props = propstats.get(status) ?? [];
		props.push(renderEmptyPropertyElement({ ...property, valueXml: '' }));
		propstats.set(status, props);
	};
	const successStatus = hasFailures ? 'HTTP/1.1 424 Failed Dependency' : 'HTTP/1.1 200 OK';

	for (const property of successfulSetProperties) {
		appendPropstat(property, successStatus);
	}

	for (const property of successfulRemoveProperties) {
		appendPropstat(property, successStatus);
	}

	for (const property of failedSetProperties) {
		appendPropstat(property, 'HTTP/1.1 403 Forbidden');
	}

	for (const property of failedRemoveProperties) {
		appendPropstat(property, 'HTTP/1.1 403 Forbidden');
	}

	let responseXML = `<?xml version="1.0" encoding="utf-8"?>\n<multistatus xmlns="DAV:">\n\t<response>\n\t\t<href>${escapeXml(getResourceHref(object.key, object.customMetadata?.resourcetype === '<collection />'))}</href>`;
	for (const [status, propNames] of propstats) {
		responseXML += `\n\t\t<propstat>\n\t\t\t<prop>\n${propNames.map((propName) => `\t\t\t\t${propName}`).join('\n')}\n\t\t\t</prop>\n\t\t\t<status>${status}</status>\n\t\t</propstat>`;
	}
	responseXML += '\n\t</response>\n</multistatus>';

	return new Response(responseXML, {
		status: 207,
		headers: {
			'Content-Type': 'application/xml; charset=utf-8',
		},
	});
}

async function handle_copy(request: Request, bucket: R2Bucket): Promise<Response> {
	const resourcePath = make_resource_path(request);
	const destinationHeader = request.headers.get('Destination');
	if (destinationHeader === null) return new Response('Bad Request', { status: 400 });
	const destination = parseDestinationPath(destinationHeader, request.url);
	if (
		destination === null ||
		isSameOrDescendantPath(resourcePath, destination) ||
		isSameOrDescendantPath(destination, resourcePath)
	)
		return new Response('Bad Request', { status: 400 });
	const resource = await bucket.head(resourcePath);
	if (resource === null) return new Response('Not Found', { status: 404 });
	const isDirectory = resource.customMetadata?.resourcetype === '<collection />';
	const depth = isDirectory ? (request.headers.get('Depth') ?? 'infinity') : '0';
	if (depth !== '0' && depth !== 'infinity') return new Response('Bad Request', { status: 400 });
	const descendants = depth === 'infinity' ? await collectMutationDescendants(bucket, resourcePath) : [];
	if (descendants === null) return new Response('Insufficient Storage', { status: 507 });
	if (!hasValidCopyTargets(resourcePath, destination, [resource, ...descendants]))
		return new Response('Destination path is too long', { status: 400 });
	const sourcePrecondition = await assertHttpWritePreconditions(request, bucket, resourcePath);
	if (sourcePrecondition !== null) return sourcePrecondition;
	const lockResponse = await assertLockPermission(request, bucket, destination);
	if (lockResponse !== null) return lockResponse;
	if (!(await hasCollectionResource(bucket, getParentPath(destination))))
		return new Response('Conflict', { status: 409 });
	const destinationObject = await bucket.head(destination);
	const destinationHasDescendants = (await bucket.list({ prefix: `${destination}/`, limit: 1 })).objects.length > 0;
	const destinationExists = destinationObject !== null || destinationHasDescendants;
	if (request.headers.get('Overwrite') === 'F' && destinationExists)
		return new Response('Precondition Failed', { status: 412 });
	const destinationIsCollection =
		destinationHasDescendants || destinationObject?.customMetadata?.resourcetype === '<collection />';
	if (destinationExists && (isDirectory || destinationIsCollection)) {
		return new Response('Atomic overwrite of an existing collection is not supported', { status: 409 });
	}
	const sourceObjects = [resource, ...descendants];
	const destinationEtags = new Map<string, string | null>();
	for (const object of sourceObjects) {
		const target = copyTargetPath(resourcePath, destination, object.key);
		destinationEtags.set(target, target === destination && destinationObject ? destinationObject.etag : null);
	}
	const copied = await copyDavObjects(bucket, resourcePath, destination, sourceObjects, false, destinationEtags);
	if (!copied) return new Response('Source changed during copy', { status: 409 });
	return destinationExists ? new Response(null, { status: 204 }) : createdResponse(destination, isDirectory);
}

async function handle_move(request: Request, bucket: R2Bucket): Promise<Response> {
	const resourcePath = make_resource_path(request);
	const destinationHeader = request.headers.get('Destination');
	if (destinationHeader === null) return new Response('Bad Request', { status: 400 });
	const destination = parseDestinationPath(destinationHeader, request.url);
	if (
		destination === null ||
		isSameOrDescendantPath(resourcePath, destination) ||
		isSameOrDescendantPath(destination, resourcePath)
	)
		return new Response('Bad Request', { status: 400 });
	const resource = await bucket.head(resourcePath);
	if (resource === null) return new Response('Not Found', { status: 404 });
	const isDirectory = resource.customMetadata?.resourcetype === '<collection />';
	if (isDirectory && (request.headers.get('Depth') ?? 'infinity') !== 'infinity')
		return new Response('Bad Request', { status: 400 });
	const descendants = isDirectory ? await collectMutationDescendants(bucket, resourcePath) : [];
	if (descendants === null) return new Response('Insufficient Storage', { status: 507 });
	if (!hasValidCopyTargets(resourcePath, destination, [resource, ...descendants]))
		return new Response('Destination path is too long', { status: 400 });
	const sourceLockResponse = isDirectory
		? await assertRecursiveDeletePermission(request, bucket, resourcePath, descendants)
		: await assertLockPermission(request, bucket, resourcePath);
	if (sourceLockResponse !== null) return sourceLockResponse;
	const sourcePrecondition = await assertHttpWritePreconditions(request, bucket, resourcePath);
	if (sourcePrecondition !== null) return sourcePrecondition;
	const destinationLockResponse = await assertLockPermission(request, bucket, destination);
	if (destinationLockResponse !== null) return destinationLockResponse;
	if (!(await hasCollectionResource(bucket, getParentPath(destination))))
		return new Response('Conflict', { status: 409 });
	const destinationObject = await bucket.head(destination);
	const destinationHasDescendants = (await bucket.list({ prefix: `${destination}/`, limit: 1 })).objects.length > 0;
	const destinationExists = destinationObject !== null || destinationHasDescendants;
	if (request.headers.get('Overwrite') === 'F' && destinationExists)
		return new Response('Precondition Failed', { status: 412 });
	const destinationIsCollection =
		destinationHasDescendants || destinationObject?.customMetadata?.resourcetype === '<collection />';
	if (destinationExists && (isDirectory || destinationIsCollection)) {
		return new Response('Atomic overwrite of an existing collection is not supported', { status: 409 });
	}
	const sourceObjects = [resource, ...descendants];
	const destinationEtags = new Map<string, string | null>();
	for (const object of sourceObjects) {
		const target = copyTargetPath(resourcePath, destination, object.key);
		destinationEtags.set(target, target === destination && destinationObject ? destinationObject.etag : null);
	}
	const copied = await copyDavObjects(bucket, resourcePath, destination, sourceObjects, true, destinationEtags);
	if (!copied) return new Response('Source changed during move', { status: 409 });
	await deleteObjectBatch(bucket, descendants);
	await bucket.delete(resource.key);
	return destinationExists ? new Response(null, { status: 204 }) : createdResponse(destination, isDirectory);
}

async function cleanupLockNullResource(bucket: R2Bucket, created: R2Object): Promise<void> {
	try {
		const current = await bucket.head(created.key);
		if (current?.etag === created.etag && current.customMetadata?.[LOCK_NULL_METADATA_KEY] === '1') {
			await bucket.delete(created.key);
		}
	} catch (error) {
		console.error('Lock-null cleanup failed', error);
	}
}

type ParsedLockRequest = {
	isRefresh: boolean;
	requestedScope: LockDetails['scope'];
	owner: string | undefined;
	timeout: LockDetails['timeout'];
	expiresAt: number;
	depthHeader: string | null;
};

async function parseLockRequest(request: Request): Promise<Response | ParsedLockRequest> {
	const depthHeader = request.headers.get('Depth');
	const { timeout, expiresAt } = parseTimeout(request.headers.get('Timeout'));
	const bodyResult = await readTextBody(request, MAX_LOCK_BODY_BYTES);
	if (!bodyResult.ok) {
		return new Response(bodyResult.tooLarge ? 'Payload Too Large' : 'Bad Request', {
			status: bodyResult.tooLarge ? 413 : 400,
		});
	}
	const body = bodyResult.value.trim();
	if (
		body !== '' &&
		depthHeader !== null &&
		!VALID_LOCK_DEPTHS.includes(depthHeader as (typeof VALID_LOCK_DEPTHS)[number])
	) {
		return new Response('Bad Request', { status: 400 });
	}

	const isRefresh = body === '';
	const lockInfo = isRefresh ? null : parseLockInfo(body);
	if (!isRefresh && lockInfo === null) {
		return new Response('Invalid LOCK body', { status: 400 });
	}

	const requestedScope: LockDetails['scope'] = lockInfo?.scope ?? 'exclusive';
	const requestLockTokens = getRequestLockTokens(request);
	const owner = lockInfo?.owner;

	if (isRefresh && (!request.headers.has('If') || requestLockTokens.length !== 1)) {
		return new Response('A single lock token is required to refresh a lock', { status: 400 });
	}

	return { isRefresh, requestedScope, owner, timeout, expiresAt, depthHeader };
}

type EnsuredResource = {
	resource: R2Object;
	createdLockNullResource: boolean;
	currentLocks: LockDetails[];
};

async function ensureLockableResource(
	bucket: R2Bucket,
	resourcePath: string,
	request: Request,
	refreshTarget: { resource: R2Object; lockDetails: LockDetails } | null,
): Promise<Response | EnsuredResource> {
	let resource = refreshTarget?.resource ?? (await bucket.head(resourcePath));
	let createdLockNullResource = false;

	if (resource === null) {
		if (!(await hasCollectionResource(bucket, getParentPath(resourcePath)))) {
			return new Response('Conflict', { status: 409 });
		}
		if (new URL(request.url).pathname.endsWith('/')) {
			return new Response('Conflict', { status: 409 });
		}

		const created = await bucket.put(resourcePath, new Uint8Array(), {
			onlyIf: new Headers({ 'If-None-Match': '*' }),
			customMetadata: { [LOCK_NULL_METADATA_KEY]: '1' },
		});
		resource = created ?? (await bucket.head(resourcePath));
		createdLockNullResource = created !== null;
	}

	if (resource === null) {
		return new Response('Not Found', { status: 404 });
	}

	const currentLocks = getLockDetails(resource.customMetadata);
	return { resource, createdLockNullResource, currentLocks };
}

async function validateLockCompatibility(
	bucket: R2Bucket,
	resource: R2Object,
	currentLocks: LockDetails[],
	requestedScope: LockDetails['scope'],
	existingLock: LockDetails | undefined,
	depth: (typeof VALID_LOCK_DEPTHS)[number],
): Promise<Response | null> {
	if (existingLock === undefined) {
		if (requestedScope === 'exclusive' && currentLocks.length > 0) {
			return new Response('Locked', { status: 423 });
		}
		if (requestedScope === 'shared' && currentLocks.some((lockDetail) => lockDetail.scope === 'exclusive')) {
			return new Response('Locked', { status: 423 });
		}
		if (currentLocks.length >= MAX_LOCKS_PER_RESOURCE) {
			return new Response('Insufficient Storage', { status: 507 });
		}
	}

	if (
		existingLock === undefined &&
		depth === 'infinity' &&
		resource.customMetadata?.resourcetype === '<collection />'
	) {
		const descendants = await collectMutationDescendants(bucket, resource.key);
		if (descendants === null) return new Response('Insufficient Storage', { status: 507 });
		const conflicts = descendants.filter((object) =>
			getLockDetails(object.customMetadata).some(
				(lock) => requestedScope === 'exclusive' || lock.scope === 'exclusive',
			),
		);
		if (conflicts.length > 0) {
			const responses = conflicts.map(
				(object) =>
					`<d:response><d:href>${escapeXml(getResourceHref(object.key, object.customMetadata?.resourcetype === '<collection />'))}</d:href><d:status>HTTP/1.1 423 Locked</d:status></d:response>`,
			);
			responses.push(
				`<d:response><d:href>${escapeXml(getResourceHref(resource.key, true))}</d:href><d:status>HTTP/1.1 424 Failed Dependency</d:status></d:response>`,
			);
			return new Response(
				`<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses.join('')}</d:multistatus>`,
				{
					status: 207,
					headers: { 'Content-Type': 'application/xml; charset=utf-8' },
				},
			);
		}
	}

	return null;
}

async function handle_lock(request: Request, bucket: R2Bucket): Promise<Response> {
	const resource_path = make_resource_path(request);
	if (resource_path === STORAGE_ROOT) {
		return new Response('The WebDAV root collection cannot be locked', { status: 403 });
	}

	const parsedRequest = await parseLockRequest(request);
	if (parsedRequest instanceof Response) return parsedRequest;

	const { isRefresh, requestedScope, owner, timeout, expiresAt, depthHeader } = parsedRequest;

	if (!isRefresh) {
		const lockResponse = await assertNewLockPermission(request, bucket, resource_path, requestedScope);
		if (lockResponse !== null) return lockResponse;
	}

	const refreshTarget = isRefresh ? await findMatchingLock(request, bucket, resource_path) : null;
	if (isRefresh && (refreshTarget === null || hasAlwaysFalseIfCondition(request))) {
		return new Response('Precondition Failed', { status: 412 });
	}

	const resourceResult = await ensureLockableResource(bucket, resource_path, request, refreshTarget);
	if (resourceResult instanceof Response) return resourceResult;

	const { resource, createdLockNullResource, currentLocks } = resourceResult;
	const existingLock = refreshTarget?.lockDetails;

	const depth: (typeof VALID_LOCK_DEPTHS)[number] =
		existingLock !== undefined && isRefresh
			? existingLock.depth
			: determineLockDepth(
					resource.customMetadata?.resourcetype,
					depthHeader as (typeof VALID_LOCK_DEPTHS)[number] | null,
				);

	const validationError = await validateLockCompatibility(
		bucket,
		resource,
		currentLocks,
		requestedScope,
		existingLock,
		depth,
	);
	if (validationError) return validationError;

	const lockDetails: LockDetails = {
		token: existingLock?.token ?? crypto.randomUUID(),
		owner: owner ?? existingLock?.owner,
		scope: existingLock?.scope ?? requestedScope,
		depth,
		timeout,
		expiresAt,
		root: getResourceHref(resource.key, resource.customMetadata?.resourcetype === '<collection />'),
	};

	const updatedLocks =
		existingLock === undefined
			? [...currentLocks, lockDetails]
			: currentLocks.map((currentLock) => (currentLock.token === existingLock.token ? lockDetails : currentLock));

	const updatedMetadata = withLockMetadata(resource.customMetadata, updatedLocks);
	if (getCustomMetadataSize(updatedMetadata) > MAX_CUSTOM_METADATA_BYTES) {
		if (createdLockNullResource) await cleanupLockNullResource(bucket, resource);
		return new Response('Insufficient Storage', { status: 507 });
	}

	const source = await bucket.get(resource.key, { onlyIf: { etagMatches: resource.etag } });
	if (source === null) {
		if (createdLockNullResource) await cleanupLockNullResource(bucket, resource);
		return new Response('Not Found', { status: 404 });
	}
	if (!('body' in source)) return new Response('Precondition Failed', { status: 412 });

	let written: R2Object | null;
	try {
		written = await rewriteDavMetadata(bucket, source, updatedMetadata);
	} catch (error) {
		if (createdLockNullResource) await cleanupLockNullResource(bucket, resource);
		throw error;
	}
	if (written === null) {
		if (createdLockNullResource) await cleanupLockNullResource(bucket, resource);
		return new Response('Precondition Failed', { status: 412 });
	}

	return new Response(
		`<?xml version="1.0" encoding="utf-8"?>\n<prop xmlns="DAV:"><lockdiscovery>${getLockDiscovery(updatedLocks)}</lockdiscovery></prop>`,
		{
			status: createdLockNullResource ? 201 : 200,
			headers: {
				'Content-Type': 'application/xml; charset=utf-8',
				...(!isRefresh ? { 'Lock-Token': `<urn:uuid:${lockDetails.token}>` } : {}),
				...(createdLockNullResource
					? {
							Location: getResourceHref(resource.key, resource.customMetadata?.resourcetype === '<collection />'),
						}
					: {}),
			},
		},
	);
}

async function handle_unlock(request: Request, bucket: R2Bucket): Promise<Response> {
	let resource_path = make_resource_path(request);
	let resource = await bucket.head(resource_path);
	if (resource === null) {
		return new Response('Not Found', { status: 404 });
	}

	let lockToken = request.headers.get('Lock-Token');
	if (lockToken === null) {
		return new Response('Bad Request', { status: 400 });
	}
	let lockResponse = await assertLockPermission(request, bucket, resource_path);
	if (lockResponse !== null) {
		return lockResponse;
	}

	let lockDetails = getLockDetails(resource.customMetadata);
	let normalizedToken = normalizeLockToken(lockToken);
	if (!lockDetails.some((lockDetail) => lockDetail.token === normalizedToken)) {
		return new Response('Conflict', { status: 409 });
	}
	const remainingLocks = lockDetails.filter((lockDetail) => lockDetail.token !== normalizedToken);
	if (remainingLocks.length === 0 && resource.customMetadata?.[LOCK_NULL_METADATA_KEY] === '1') {
		await bucket.delete(resource.key);
		return new Response(null, { status: 204 });
	}

	let source = await bucket.get(resource.key, { onlyIf: { etagMatches: resource.etag } });
	if (source === null) {
		return new Response('Not Found', { status: 404 });
	}
	if (!('body' in source)) return new Response('Precondition Failed', { status: 412 });
	const written = await rewriteDavMetadata(bucket, source, withLockMetadata(resource.customMetadata, remainingLocks));
	if (written === null) return new Response('Precondition Failed', { status: 412 });

	return new Response(null, { status: 204 });
}

const DAV_CLASS = '1, 2';
const SUPPORT_METHODS = [
	'OPTIONS',
	'PROPFIND',
	'PROPPATCH',
	'MKCOL',
	'GET',
	'HEAD',
	'PUT',
	'DELETE',
	'COPY',
	'MOVE',
	'LOCK',
	'UNLOCK',
];

export async function handleWebDav(request: Request, bucket: R2Bucket, database?: D1Database): Promise<Response> {
	if (!hasValidResourcePath(new URL(request.url).pathname)) {
		await cancelBody(request.body);
		return new Response('Bad Request', { status: 400 });
	}
	const leaseKeys = mutationLeaseKeys(request);
	try {
		switch (request.method) {
			case 'OPTIONS': {
				return new Response(null, {
					status: 200,
					headers: {
						Allow: SUPPORT_METHODS.join(', '),
						DAV: DAV_CLASS,
					},
				});
			}
			case 'HEAD': {
				return await handle_head(request, bucket);
			}
			case 'GET': {
				return await handle_get(request, bucket);
			}
			case 'PUT': {
				return await runDavMutation(
					database,
					leaseKeys,
					() => handle_put(request, bucket),
					() => cancelBody(request.body),
				);
			}
			case 'DELETE': {
				return await runDavMutation(database, leaseKeys, () => handle_delete(request, bucket));
			}
			case 'MKCOL': {
				return await runDavMutation(database, leaseKeys, () => handle_mkcol(request, bucket));
			}
			case 'PROPFIND': {
				return await handle_propfind(request, bucket);
			}
			case 'PROPPATCH': {
				return await runDavMutation(database, leaseKeys, () => handle_proppatch(request, bucket));
			}
			case 'COPY': {
				return await runDavMutation(database, leaseKeys, () => handle_copy(request, bucket));
			}
			case 'MOVE': {
				return await runDavMutation(database, leaseKeys, () => handle_move(request, bucket));
			}
			case 'LOCK': {
				return await runDavMutation(database, leaseKeys, () => handle_lock(request, bucket));
			}
			case 'UNLOCK': {
				return await runDavMutation(database, leaseKeys, () => handle_unlock(request, bucket));
			}
			default: {
				return new Response('Method Not Allowed', {
					status: 405,
					headers: {
						Allow: SUPPORT_METHODS.join(', '),
						DAV: DAV_CLASS,
					},
				});
			}
		}
	} finally {
		// PUT passes its stream to R2, whose promise may settle before Miniflare has
		// detached the input. handle_put releases every pre-upload early return;
		// all other handlers can be cleaned up uniformly here.
		if (request.method !== 'PUT') await cancelBody(request.body);
	}
}
