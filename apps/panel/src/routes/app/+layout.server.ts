import { and, eq, sql } from 'drizzle-orm';
import { clientFakturorDocuments } from '#lib/server/client-fakturor.ts';
import { requireClient } from '#lib/server/guards.ts';
import { db } from '#lib/server/db/index.ts';
import { paymentRequests, tickets } from '#lib/server/db/schema.ts';
import type { LayoutServerLoad } from './$types';

export const load: LayoutServerLoad = async (event) => {
	const user = requireClient(event);
	const [[w], [p], fakturor] = await Promise.all([
		db
			.select({ n: sql<number>`count(*)` })
			.from(tickets)
			.where(and(eq(tickets.customerId, user.customerId), eq(tickets.status, 'waiting'))),
		db
			.select({ n: sql<number>`count(*)` })
			.from(paymentRequests)
			.where(and(eq(paymentRequests.customerId, user.customerId), eq(paymentRequests.status, 'unpaid'))),
		// Fakturor's documents count too (kept five minutes, a few seconds' wait at most).
		clientFakturorDocuments(db, user.customerId).catch(() => ({ documents: [] }))
	]);
	return { user: { name: user.name, email: user.email }, badges: { waiting: Number(w.n), unpaid: Number(p.n) + fakturor.documents.length } };
};
