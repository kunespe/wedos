import { error } from '@sveltejs/kit';
import { and, asc, eq, ne } from 'drizzle-orm';
import { requireClient } from '#lib/server/guards.ts';
import { db } from '#lib/server/db/index.ts';
import { customers, plans, services } from '#lib/server/db/schema.ts';
import { clientPayments } from '#lib/server/client-payments.ts';
import { clientFakturorDocuments } from '#lib/server/client-fakturor.ts';
import { billedByFakturor } from '#lib/server/fakturor.ts';
import { paymentQr, supplier } from '#lib/server/payments.ts';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async (event) => {
	const user = requireClient(event);
	const [[billing], subscriptions, payments] = await Promise.all([
		db
			.select({
				name: customers.name,
				company: customers.company,
				ico: customers.ico,
				dic: customers.dic,
				address: customers.address,
				email: customers.email,
				phone: customers.phone
			})
			.from(customers)
			.where(eq(customers.id, user.customerId)),
		db
			.select({
				id: services.id,
				label: services.label,
				status: services.status,
				period: services.period,
				priceMonthly: services.priceMonthly,
				expiresAt: services.expiresAt,
				plan: plans.name,
				fakturorRenews: services.fakturorRenews
			})
			.from(services)
			.leftJoin(plans, eq(services.planCode, plans.code))
			.where(and(eq(services.customerId, user.customerId), ne(services.status, 'cancelled')))
			.orderBy(asc(services.expiresAt)),
		clientPayments(user.customerId)
	]);
	if (!billing) error(404, 'Zákazník nenalezen.');
	const unpaid = await Promise.all(
		payments
			.filter((p) => p.status === 'unpaid')
			.sort((a, b) => a.dueDate.localeCompare(b.dueDate))
			.map(async (p) => ({ ...p, qr: await paymentQr(p) }))
	);
	const { account, iban } = supplier();
	return {
		billing,
		subscriptions: subscriptions.map(({ fakturorRenews, ...s }) => ({ ...s, billedByFakturor: billedByFakturor({ fakturorRenews }) })),
		unpaid,
		// Documents of the services Fakturor bills, streamed: the page renders at once and fills them in (a few seconds at most).
		fakturor: clientFakturorDocuments(db, user.customerId),
		history: payments.filter((p) => p.status === 'paid'),
		bank: { account, iban }
	};
};
