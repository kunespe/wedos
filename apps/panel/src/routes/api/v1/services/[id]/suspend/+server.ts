import { z } from 'zod';
import { api, noticeSchema, stateResponse } from '#lib/server/api/http.ts';
import { serverOps } from '#lib/server/server-ops.ts';
import { db } from '#lib/server/db/index.ts';
import { suspendService } from '#lib/server/service-state.ts';
import type { RequestHandler } from './$types';

/** An integration suspends for billing only: manual and abuse suspensions are the team's. */
const body = noticeSchema.extend({
	reason: z.literal('billing'),
	// Addresses the customer is told at (Fakturor's recipients): kept open so the notice and the invoice can be read.
	keep_open: z.array(z.email().max(254)).max(20).optional()
});

/**
 * POST /api/v1/services/{id}/suspend: suspends an unpaid service, tells its visitors why and shuts the logins of its domain's
 * mailboxes except keep_open and the customer's contact address. Repeating it changes nothing but the notice (and shuts mailboxes
 * opened since); a service on manual hold or suspended by the team stays as it is.
 */
export const POST: RequestHandler = (event) =>
	api(event, 'services:write', async (token) => {
		const { reason, keep_open: keepOpen, ...notice } = body.parse(await event.request.json().catch(() => ({})));
		const result = await suspendService(db, serverOps, Number(event.params.id) || 0, reason, notice, keepOpen ?? []);

		return stateResponse(event, token, result, 'api_service_suspend', `${result.reason}${notice.invoice ? `, faktura ${notice.invoice}` : ''}`);
	});
