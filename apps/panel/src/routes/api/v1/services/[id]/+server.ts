import { eq } from 'drizzle-orm';
import { api, apiError, apiJson, nodesById, serviceJson } from '#lib/server/api/http.ts';
import { db } from '#lib/server/db/index.ts';
import { services } from '#lib/server/db/schema.ts';
import type { RequestHandler } from './$types';

/** GET /api/v1/services/{id}. */
export const GET: RequestHandler = (event) =>
	api(event, 'services:read', async () => {
		const [service] = await db.select().from(services).where(eq(services.id, Number(event.params.id) || 0));

		if (!service) return apiError(404, 'not_found', 'Služba neexistuje.');

		return apiJson({ data: serviceJson(service, service.nodeId ? ((await nodesById()).get(service.nodeId) ?? null) : null) });
	});
