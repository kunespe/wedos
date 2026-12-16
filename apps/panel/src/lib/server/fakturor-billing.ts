import { eq, isNotNull } from 'drizzle-orm';
import type { Db } from './db/client';
import { customers, paymentRequests, services } from './db/schema';
import { billFirstPeriod, fakturorEnabled, listSubscriptions, serviceReference, type FirstPeriod, type Options } from './fakturor';

/**
 * The panel's view of Fakturor's billing, read every ten minutes (hooks.server.ts): for each service linked to a Fakturor
 * subscription, whether that subscription's plan renews it (fakturor_renews; QR renewals stop only then, so a link to a missing
 * or stopped subscription keeps the panel's own requests) and, for a subscription made for this very service (its reference), the
 * date it is paid until.
 */
export async function syncFakturorServices(db: Db, opts: Options = {}): Promise<{ checked: number; changed: number }> {
	if (!fakturorEnabled(opts.config)) return { checked: 0, changed: 0 };
	const linked = await db
		.select({ id: services.id, subscriptionId: services.fakturorSubscriptionId, renews: services.fakturorRenews, expiresAt: services.expiresAt })
		.from(services)
		.where(isNotNull(services.fakturorSubscriptionId));
	if (!linked.length) return { checked: 0, changed: 0 };
	const byId = new Map((await listSubscriptions(opts)).map((subscription) => [subscription.id, subscription]));
	let changed = 0;
	for (const row of linked) {
		const subscription = byId.get(row.subscriptionId as number);
		const renews = subscription?.renews ?? false;
		const expiresAt = subscription && subscription.externalReference === serviceReference(row.id) ? subscription.expiresOn : row.expiresAt;
		if (renews !== row.renews || expiresAt !== row.expiresAt) {
			await db.update(services).set({ fakturorRenews: renews, expiresAt }).where(eq(services.id, row.id));
			changed++;
		}
	}
	return { checked: linked.length, changed };
}

export type BilledOrder = FirstPeriod & { expectedTotal: number };

/**
 * Bills a converted order's service in Fakturor and links it, only once its first document came back (otherwise the button stays
 * and a repeat retries it: the same details give the same subscription). $startsOn is fixed for the order (the day it was
 * converted), so a repeat on a later day is still the same request. $expectedTotal is what the panel itself would charge, to warn
 * when Fakturor's document says otherwise (its VAT settings).
 */
export async function billOrderService(
	db: Db,
	service: typeof services.$inferSelect,
	price: number,
	startsOn: string,
	expectedTotal: number,
	opts: Options = {}
): Promise<BilledOrder> {
	const [customer] = await db.select().from(customers).where(eq(customers.id, service.customerId));
	const billed = await billFirstPeriod(customer, { id: service.id, label: service.label, period: service.period, priceMonthly: price }, startsOn, opts);
	if (billed.document) {
		await db.update(services).set({ fakturorSubscriptionId: billed.subscriptionId, fakturorRenews: billed.renews }).where(eq(services.id, service.id));
	}
	return { ...billed, expectedTotal };
}

/** The service's QR payment requests that are not cancelled: while one exists, the panel bills the period, not Fakturor. */
export async function panelRequestsOf(db: Db, serviceId: number) {
	return (await db.select({ id: paymentRequests.id, status: paymentRequests.status }).from(paymentRequests).where(eq(paymentRequests.serviceId, serviceId))).filter(
		(request) => request.status !== 'cancelled'
	);
}
