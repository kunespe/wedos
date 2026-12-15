import { z } from 'zod';
import { api, noticeSchema, stateResponse } from '#lib/server/api/http.ts';
import { serverOps } from '#lib/server/broker.ts';
import { db } from '#lib/server/db/index.ts';
import { suspendService } from '#lib/server/service-state.ts';
import type { RequestHandler } from './$types';

/** An integration suspends for billing only: manual and abuse suspensions are the team's. */
const body = noticeSchema.extend({ reason: z.literal('billing') });

/**
 * POST /api/v1/services/{id}/suspend: suspends an unpaid service and tells its visitors why. Repeating it changes nothing but the
 * notice; a service on manual hold or suspended by the team stays as it is.
 */
export const POST: RequestHandler = (event) =>
	api(event, 'services:write', async (token) => {
		const { reason, ...notice } = body.parse(await event.request.json().catch(() => ({})));
		const result = await suspendService(db, serverOps, Number(event.params.id) || 0, reason, notice);

		return stateResponse(event, token, result, 'api_service_suspend', `${result.reason}${notice.invoice ? `, faktura ${notice.invoice}` : ''}`);
	});
