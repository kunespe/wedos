import { asc, count } from 'drizzle-orm';
import { api, apiJson, paging } from '#lib/server/api/http.ts';
import { db } from '#lib/server/db/index.ts';
import { customers } from '#lib/server/db/schema.ts';
import type { RequestHandler } from './$types';

/** GET /api/v1/customers: the customers, for matching them to Fakturor's contacts (IČO, e-mail). */
export const GET: RequestHandler = (event) =>
	api(event, 'customers:read', async () => {
		const { page, perPage, offset } = paging(event.url);
		const [{ total }] = await db.select({ total: count() }).from(customers);
		const rows = await db.select().from(customers).orderBy(asc(customers.id)).limit(perPage).offset(offset);

		return apiJson({
			data: rows.map((c) => ({ id: c.id, name: c.name, company: c.company, ico: c.ico, dic: c.dic, email: c.email, phone: c.phone, updated_at: c.updatedAt.toISOString() })),
			meta: { page, per_page: perPage, total }
		});
	});
