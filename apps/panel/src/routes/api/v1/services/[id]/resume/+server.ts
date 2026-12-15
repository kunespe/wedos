import { z } from 'zod';
import { api, stateResponse } from '#lib/server/api/http.ts';
import { serverOps } from '#lib/server/server-ops.ts';
import { db } from '#lib/server/db/index.ts';
import { resumeService } from '#lib/server/service-state.ts';
import type { RequestHandler } from './$types';

const body = z.object({ reason: z.literal('billing') });

/** POST /api/v1/services/{id}/resume: lifts a billing suspension once the invoice is paid; a manual or abuse one stays (409). */
export const POST: RequestHandler = (event) =>
	api(event, 'services:write', async (token) => {
		const { reason } = body.parse(await event.request.json().catch(() => ({})));

		return stateResponse(event, token, await resumeService(db, serverOps, Number(event.params.id) || 0, reason), 'api_service_resume', 'neuhrazená faktura zaplacena');
	});
