import { fail } from '@sveltejs/kit';
import { desc } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '#lib/server/audit.ts';
import { createApiToken, revokeApiToken, validAllowlistEntry } from '#lib/server/api/tokens.ts';
import { db } from '#lib/server/db/index.ts';
import { apiTokens } from '#lib/server/db/schema.ts';
import { requireAdmin } from '#lib/server/guards.ts';
import { API_SCOPES } from '#lib/constants.ts';
import type { Actions, PageServerLoad } from './$types';

/** Administrace → Integrace: machine tokens for /api/v1 (Fakturor), each limited to its addresses and scopes. */
export const load: PageServerLoad = async (event) => {
	requireAdmin(event);
	const rows = await db.select().from(apiTokens).orderBy(desc(apiTokens.createdAt));

	// The hash never leaves the server.
	return { tokens: rows.map(({ tokenHash, ...row }) => row), scopes: API_SCOPES };
};

const createSchema = z.object({
	name: z.string().trim().min(2, 'Pojmenujte integraci.').max(80),
	ips: z
		.string()
		.transform((text) => [...new Set(text.split(/[\s,]+/).map((entry) => entry.trim()).filter(Boolean))])
		.pipe(
			z
				.array(z.string().refine(validAllowlistEntry, { error: (issue) => `„${String(issue.input)}“ není IP adresa ani rozsah (například 203.0.113.0/24 nebo 2001:db8::/48).` }))
				.min(1, 'Zadejte aspoň jednu adresu, ze které integrace volá.')
				.max(20, 'Nejvýše 20 adres nebo rozsahů.')
		),
	scopes: z.array(z.enum(API_SCOPES)).min(1, 'Vyberte aspoň jedno oprávnění.')
});

export const actions: Actions = {
	create: async (event) => {
		const me = requireAdmin(event);
		const form = await event.request.formData();
		const parsed = createSchema.safeParse({ name: form.get('name'), ips: String(form.get('ips') ?? ''), scopes: form.getAll('scopes').map(String) });
		if (!parsed.success) return fail(400, { error: parsed.error.issues[0]?.message ?? 'Neplatné údaje.', values: { name: String(form.get('name') ?? ''), ips: String(form.get('ips') ?? '') } });
		const { id, token } = await createApiToken(db, { name: parsed.data.name, ipAllowlist: parsed.data.ips, scopes: parsed.data.scopes, createdById: me.id });
		await audit(event, 'api_token_create', `token #${id}`, `${parsed.data.name}: ${parsed.data.scopes.join(', ')} z ${parsed.data.ips.join(', ')}`);

		return { created: { name: parsed.data.name, token } };
	},
	revoke: async (event) => {
		requireAdmin(event);
		const id = Number((await event.request.formData()).get('id')) || 0;
		if (!(await revokeApiToken(db, id))) return fail(400, { error: 'Token už je zrušený, nebo neexistuje.' });
		await audit(event, 'api_token_revoke', `token #${id}`);

		return { message: 'Token zrušen: integrace s ním už nic neudělá.' };
	}
};
