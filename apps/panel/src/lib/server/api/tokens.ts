import { and, eq, isNull } from 'drizzle-orm';
import { BlockList, isIP } from 'node:net';
import type { ApiScope } from '../../constants.ts';
import { hashToken, randomToken } from '../auth/tokens';
import type { Db } from '../db/client';
import { apiTokens } from '../db/schema';

export class ApiAuthError extends Error {
	constructor(
		readonly status: 401 | 403,
		readonly code: 'missing_token' | 'invalid_token' | 'address_not_allowed' | 'scope_missing',
		message: string,
		/** The live token that was refused for its address or scope: worth an audit record, it may have leaked. */
		readonly tokenId: number | null = null
	) {
		super(message);
	}
}

/** Prefix of every machine token, so one pasted in the wrong place is recognisable. */
export const TOKEN_PREFIX = 'srv_';

/** Whether a line of the allowlist is an address or a range ("203.0.113.0/24", "2001:db8::/48"). */
export function validAllowlistEntry(entry: string): boolean {
	const [address, bits] = entry.split('/');
	const family = isIP(address);
	if (family === 0) return false;
	if (bits === undefined) return true;

	return /^\d{1,3}$/.test(bits) && Number(bits) <= (family === 4 ? 32 : 128);
}

/** Whether a client address is on the allowlist; IPv6 compares in its canonical form, IPv4-mapped addresses as IPv4. */
export function addressAllowed(address: string, allowlist: readonly string[]): boolean {
	const client = address.toLowerCase().startsWith('::ffff:') && isIP(address.slice(7)) === 4 ? address.slice(7) : address;
	const family = isIP(client);
	if (family === 0) return false;
	const list = new BlockList();
	for (const entry of allowlist.filter(validAllowlistEntry)) {
		const [base, bits] = entry.split('/');
		const type = isIP(base) === 4 ? 'ipv4' : 'ipv6';
		if (bits === undefined) list.addAddress(base, type);
		else list.addSubnet(base, Number(bits), type);
	}

	return list.check(client, family === 4 ? 'ipv4' : 'ipv6');
}

/** Creates a token for an integration; the token itself is returned once and never stored. */
export async function createApiToken(db: Db, input: { name: string; ipAllowlist: string[]; scopes: ApiScope[]; createdById: number | null }) {
	const token = TOKEN_PREFIX + randomToken();
	const [{ id }] = await db
		.insert(apiTokens)
		.values({ name: input.name, tokenHash: hashToken(token), ipAllowlist: input.ipAllowlist, scopes: input.scopes, createdById: input.createdById })
		.$returningId();

	return { id, token };
}

export async function revokeApiToken(db: Db, id: number): Promise<boolean> {
	const [result] = await db.update(apiTokens).set({ revokedAt: new Date() }).where(and(eq(apiTokens.id, id), isNull(apiTokens.revokedAt)));

	return result.affectedRows > 0;
}

/**
 * The token a request carries, if it is live, comes from an allowed address and may do what is asked. Its last use is noted at
 * most once a minute.
 */
export async function authenticate(db: Db, authorization: string | null, address: string, scope: ApiScope) {
	const token = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
	if (!token) throw new ApiAuthError(401, 'missing_token', 'Chybí token v hlavičce Authorization: Bearer.');
	if (!token.startsWith(TOKEN_PREFIX)) throw new ApiAuthError(401, 'invalid_token', 'Token není platný.');
	const [row] = await db.select().from(apiTokens).where(eq(apiTokens.tokenHash, hashToken(token)));
	if (!row || row.revokedAt !== null) throw new ApiAuthError(401, 'invalid_token', 'Token není platný.');
	if (!addressAllowed(address, row.ipAllowlist)) throw new ApiAuthError(403, 'address_not_allowed', `Z adresy ${address} token používat nelze.`, row.id);
	if (!row.scopes.includes(scope)) throw new ApiAuthError(403, 'scope_missing', `Token nemá oprávnění ${scope}.`, row.id);
	if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000) {
		await db.update(apiTokens).set({ lastUsedAt: new Date() }).where(eq(apiTokens.id, row.id));
	}

	return row;
}
