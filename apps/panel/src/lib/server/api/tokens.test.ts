import { migrate } from 'drizzle-orm/mysql2/migrator';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDb } from '../db/client';
import { apiTokens } from '../db/schema';
import { addressAllowed, ApiAuthError, authenticate, createApiToken, revokeApiToken, validAllowlistEntry } from './tokens';

describe('token addresses', () => {
	it('accepts exact addresses and IPv4 ranges, also as IPv4-mapped IPv6', () => {
		expect(addressAllowed('203.0.113.7', ['203.0.113.7'])).toBe(true);
		expect(addressAllowed('::ffff:203.0.113.7', ['203.0.113.0/24'])).toBe(true);
		expect(addressAllowed('203.0.114.7', ['203.0.113.0/24'])).toBe(false);
		expect(addressAllowed('2001:db8::1', ['2001:db8::1'])).toBe(true);
		expect(addressAllowed('2001:db8::2', ['2001:db8::1', '203.0.113.0/24'])).toBe(false);
		expect(addressAllowed('2001:0db8:0000::0001', ['2001:db8::1'])).toBe(true);
		expect(addressAllowed('2001:db8:5::1', ['2001:db8::/32'])).toBe(true);
		expect(addressAllowed('198.51.100.1', [])).toBe(false);
	});

	it('takes only addresses and IPv4 ranges into the allowlist', () => {
		expect(['203.0.113.7', '203.0.113.0/24', '2001:db8::1', '2001:db8::/32'].every(validAllowlistEntry)).toBe(true);
		expect(['fakturor.cz', '203.0.113.0/33', '2001:db8::/129', ''].some(validAllowlistEntry)).toBe(false);
	});
});

const url = process.env.TEST_DATABASE_URL;
const { db, pool } = url ? createDb(url) : ({} as ReturnType<typeof createDb>);

describe.skipIf(!url)('token authentication', () => {
	beforeAll(async () => {
		await migrate(db, { migrationsFolder: new URL('../../../../drizzle', import.meta.url).pathname });
	});
	afterAll(() => pool.end());
	beforeEach(async () => {
		await db.delete(apiTokens);
	});

	it('lets a live token in from its address with its scope, and nothing else', async () => {
		const { id, token } = await createApiToken(db, { name: 'Fakturor', ipAllowlist: ['203.0.113.7'], scopes: ['services:read'], createdById: null });
		expect(token).toMatch(/^srv_/);
		expect((await authenticate(db, `Bearer ${token}`, '203.0.113.7', 'services:read')).id).toBe(id);

		const refused = async (header: string | null, address: string, scope: 'services:read' | 'services:write') =>
			authenticate(db, header, address, scope).then(
				() => null,
				(e: ApiAuthError) => e.code
			);
		expect(await refused(null, '203.0.113.7', 'services:read')).toBe('missing_token');
		expect(await refused('Bearer srv_wrong', '203.0.113.7', 'services:read')).toBe('invalid_token');
		expect(await refused(`Bearer ${token}`, '198.51.100.1', 'services:read')).toBe('address_not_allowed');
		expect(await refused(`Bearer ${token}`, '203.0.113.7', 'services:write')).toBe('scope_missing');

		expect(await revokeApiToken(db, id)).toBe(true);
		expect(await refused(`Bearer ${token}`, '203.0.113.7', 'services:read')).toBe('invalid_token');
		expect(await revokeApiToken(db, id)).toBe(false);
	});
});
