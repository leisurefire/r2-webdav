const LEASE_MS = 60_000;
const LEASE_RENEW_MS = 20_000;
const leaseInitializations = new WeakMap<D1Database, Promise<void>>();

export type MutationLeaseResult<T> = { acquired: true; value: T } | { acquired: false };

export class MutationLeaseLostError extends Error {
	constructor() {
		super('Mutation lease ownership was lost');
		this.name = 'MutationLeaseLostError';
	}
}

async function ensureLeaseTable(database: D1Database): Promise<void> {
	const existing = leaseInitializations.get(database);
	if (existing) return existing;
	const initialization = database
		.prepare(
			`CREATE TABLE IF NOT EXISTS r2_webdav_metadata_leases (
				resource_key TEXT PRIMARY KEY,
				lease_token TEXT NOT NULL,
				expires_at INTEGER NOT NULL
			)`,
		)
		.run()
		.then(() => undefined)
		.catch((error) => {
			leaseInitializations.delete(database);
			throw error;
		});
	leaseInitializations.set(database, initialization);
	return initialization;
}

function shortDelay(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Serialize a small mutation critical section across Worker isolates. A short
 * renewable lease recovers automatically if an isolate terminates mid-write.
 */
export async function withMutationLease<T>(
	database: D1Database,
	resourceKey: string,
	operation: () => Promise<T>,
): Promise<MutationLeaseResult<T>> {
	await ensureLeaseTable(database);
	const token = crypto.randomUUID();
	for (let attempt = 0; attempt < 12; attempt += 1) {
		const now = Date.now();
		const acquired = await database
			.prepare(
				`INSERT INTO r2_webdav_metadata_leases (resource_key, lease_token, expires_at)
				 VALUES (?, ?, ?)
				 ON CONFLICT(resource_key) DO UPDATE SET
					lease_token = excluded.lease_token,
					expires_at = excluded.expires_at
				 WHERE r2_webdav_metadata_leases.expires_at <= ?`,
			)
			.bind(resourceKey, token, now + LEASE_MS, now)
			.run();
		if ((acquired.meta.changes ?? 0) > 0) {
			let lost = false;
			let renewalChain = Promise.resolve();
			const renew = async () => {
				if (lost) return;
				try {
					const result = await database
						.prepare('UPDATE r2_webdav_metadata_leases SET expires_at = ? WHERE resource_key = ? AND lease_token = ?')
						.bind(Date.now() + LEASE_MS, resourceKey, token)
						.run();
					if (!(result.meta.changes ?? 0)) lost = true;
				} catch (error) {
					lost = true;
					console.error('Mutation lease renewal failed', error);
				}
			};
			const renewalTimer = setInterval(() => {
				renewalChain = renewalChain.then(renew);
			}, LEASE_RENEW_MS);
			try {
				const value = await operation();
				await renewalChain;
				await renew();
				if (lost) throw new MutationLeaseLostError();
				return { acquired: true, value };
			} finally {
				clearInterval(renewalTimer);
				try {
					await database
						.prepare('DELETE FROM r2_webdav_metadata_leases WHERE resource_key = ? AND lease_token = ?')
						.bind(resourceKey, token)
						.run();
				} catch (error) {
					console.error('Mutation lease release failed', error);
				}
			}
		}
		await shortDelay(Math.min(5 + attempt * 3, 30));
	}
	return { acquired: false };
}
