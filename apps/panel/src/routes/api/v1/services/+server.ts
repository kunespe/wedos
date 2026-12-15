import { asc, count, gte } from 'drizzle-orm';
import { api, apiError, apiJson, paging, servicesJson } from '#lib/server/api/http.ts';
import { db } from '#lib/server/db/index.ts';
import { services } from '#lib/server/db/schema.ts';
import type { RequestHandler } from './$types';

/** GET /api/v1/services: every service with its state and usage; ?updated_since=ISO limits it to the changed ones (usage changes do not count). */
export const GET: RequestHandler = (event) =>
	api(event, 'services:read', async () => {
		const { page, perPage, offset } = paging(event.url);
		const since = event.url.searchParams.get('updated_since');
		const sinceDate = since ? new Date(since) : null;
		if (sinceDate && Number.isNaN(sinceDate.getTime())) return apiError(422, 'invalid', 'updated_since není datum a čas ve formátu ISO 8601.');
		const where = sinceDate ? gte(services.updatedAt, sinceDate) : undefined;
		const [{ total }] = await db.select({ total: count() }).from(services).where(where);
		const rows = await db.select().from(services).where(where).orderBy(asc(services.id)).limit(perPage).offset(offset);

		return apiJson({ data: await servicesJson(rows), meta: { page, per_page: perPage, total } });
	});
