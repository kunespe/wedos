import { error, fail } from '@sveltejs/kit';
import { and, asc, eq } from 'drizzle-orm';
import { ORIGIN, VAT_RATE } from '$app/env/private';
import { inviteUrl } from '#lib/server/auth/invites.ts';
import { audit } from '#lib/server/audit.ts';
import { db } from '#lib/server/db/index.ts';
import { customers, nodes, orderNotes, orders, paymentRequests, plans, services, users } from '#lib/server/db/schema.ts';
import { checkDomain, type DomainCheck } from '#lib/server/domain-check.ts';
import { convertOrder, FulfilmentError } from '#lib/server/fulfilment.ts';
import { requireAdmin } from '#lib/server/guards.ts';
import { sendMail } from '#lib/server/mail.ts';
import { paymentRows, todayPrague } from '#lib/server/payment-ops.ts';
import { billedByFakturor, fakturorEnabled, FakturorError } from '#lib/server/fakturor.ts';
import { billOrderService, panelRequestsOf } from '#lib/server/fakturor-billing.ts';
import { createPaymentRequest, PaymentError } from '#lib/server/payments.ts';
import { czkMinor, periodTotal } from '#lib/format.ts';
import { nextCoverage, withVat } from '#lib/payments.ts';
import { ORDER_STATUSES, type OrderStatus } from '#lib/constants.ts';
import { canTransition, ORDER_STATUS_LABEL } from '#lib/orders.ts';
import type { Actions, PageServerLoad } from './$types';

/** The order's first service and the price it is billed at, or why it cannot be billed yet. */
async function firstServiceOfOrder(order: typeof orders.$inferSelect): Promise<{ service: typeof services.$inferSelect; price: number } | { error: string }> {
	const [service] = await db.select().from(services).where(eq(services.orderId, order.id)).orderBy(asc(services.id)).limit(1);
	if (!order.customerId || !service) return { error: 'Nejdřív převeďte objednávku na zákazníka a službu.' };
	const price = service.priceMonthly ?? order.priceMonthly;
	if (price == null) return { error: 'Služba nemá cenu; doplňte ji v detailu služby.' };
	return { service, price };
}

async function getOrder(id: number) {
	const [row] = await db.select().from(orders).where(eq(orders.id, id));
	if (!row) error(404, 'Objednávka neexistuje.');
	return row;
}

export const load: PageServerLoad = async ({ params }) => {
	const order = await getOrder(Number(params.id));
	const [[plan], notes, admins, nodeRows, linked, customer] = await Promise.all([
		db.select().from(plans).where(eq(plans.code, order.planCode)),
		db
			.select({ id: orderNotes.id, body: orderNotes.body, createdAt: orderNotes.createdAt, author: users.name })
			.from(orderNotes)
			.leftJoin(users, eq(orderNotes.authorId, users.id))
			.where(eq(orderNotes.orderId, order.id))
			.orderBy(asc(orderNotes.createdAt)),
		db.select({ id: users.id, name: users.name }).from(users).where(eq(users.role, 'admin')),
		db.select({ id: nodes.id, name: nodes.name, host: nodes.host }).from(nodes),
		db
			.select({
				id: services.id,
				label: services.label,
				status: services.status,
				fakturorSubscriptionId: services.fakturorSubscriptionId,
				fakturorRenews: services.fakturorRenews,
				priceMonthly: services.priceMonthly,
				period: services.period
			})
			.from(services)
			.where(eq(services.orderId, order.id)),
		order.customerId ? db.select().from(customers).where(eq(customers.id, order.customerId)).then((r) => r[0]) : null
	]);
	const payments = linked.length ? await paymentRows(eq(paymentRequests.serviceId, linked[0].id)).limit(10) : [];
	// Live availability of the basket, streamed so a slow registry never holds the page (RDAP answers are cached 10 min).
	const availability: Promise<Record<string, DomainCheck>> = Promise.all(order.domains.map((d) => checkDomain(d.name))).then((r) =>
		Object.fromEntries(r.map((c, i) => [order.domains[i].name, c.body]))
	);
	// With Fakturor connected, the first period is billed there instead of a QR request: the amount the panel would charge is shown first.
	const first = linked[0];
	const price = first ? (first.priceMonthly ?? order.priceMonthly) : null;
	const expectedTotal = first && price != null ? withVat(periodTotal(price, first.period), VAT_RATE) : null;
	return { order, plan, notes, admins, nodes: nodeRows, linked, customer, payments, availability, fakturor: fakturorEnabled(), expectedTotal };
};

export const actions: Actions = {
	status: async (event) => {
		const order = await getOrder(Number(event.params.id));
		const to = String((await event.request.formData()).get('status')) as OrderStatus;
		if (!ORDER_STATUSES.includes(to) || !canTransition(order.status, to))
			return fail(400, { error: `Z „${ORDER_STATUS_LABEL[order.status]}“ nejde přejít na „${ORDER_STATUS_LABEL[to] ?? to}“.` });
		await db.update(orders).set({ status: to }).where(eq(orders.id, order.id));
		await db.insert(orderNotes).values({
			orderId: order.id,
			authorId: event.locals.user!.id,
			body: `Stav: ${ORDER_STATUS_LABEL[order.status]} → ${ORDER_STATUS_LABEL[to]}`
		});
		await audit(event, 'order_status', `#${order.id}`, `${order.status} → ${to}`);
		return { message: `Stav změněn na „${ORDER_STATUS_LABEL[to]}“.` };
	},
	assign: async (event) => {
		const order = await getOrder(Number(event.params.id));
		const raw = String((await event.request.formData()).get('assignee') ?? '');
		const assigneeId = raw ? Number(raw) : null;
		await db.update(orders).set({ assigneeId }).where(eq(orders.id, order.id));
		await audit(event, 'order_assign', `#${order.id}`, String(assigneeId ?? 'nikdo'));
		return { message: 'Řešitel uložen.' };
	},
	note: async (event) => {
		const order = await getOrder(Number(event.params.id));
		const body = String((await event.request.formData()).get('body') ?? '').trim();
		if (!body) return fail(400, { error: 'Poznámka je prázdná.' });
		if (body.length > 4000) return fail(400, { error: 'Poznámka je příliš dlouhá.' });
		await db.insert(orderNotes).values({ orderId: order.id, authorId: event.locals.user!.id, body });
		return { message: 'Poznámka přidána.' };
	},
	fakturorFirst: async (event) => {
		requireAdmin(event);
		const order = await getOrder(Number(event.params.id));
		const first = await firstServiceOfOrder(order);
		if ('error' in first) return fail(400, { error: first.error });
		const { service, price } = first;
		if (!fakturorEnabled()) return fail(400, { error: 'Fakturor není připojený.' });
		if (service.fakturorSubscriptionId != null) return fail(400, { error: `Služba už je propojená s předplatným #${service.fakturorSubscriptionId} ve Fakturoru.` });
		if ((await panelRequestsOf(db, service.id)).length) return fail(400, { error: 'Služba už má výzvu z panelu; první období fakturuje panel.' });
		// The day the order was converted: the same for every retry, so Fakturor recognises a repeat of the same request.
		const startsOn = order.convertedAt ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Prague' }).format(order.convertedAt) : todayPrague();
		const expectedTotal = withVat(periodTotal(price, service.period), VAT_RATE);
		let billed;
		try {
			billed = await billOrderService(db, service, price, startsOn, expectedTotal);
		} catch (e) {
			if (e instanceof FakturorError) return fail(400, { error: e.message });
			throw e;
		}
		const document = billed.document;
		await audit(event, 'fakturor_first', `služba ${service.id}`, `předplatné ${billed.subscriptionId}${document ? `, ${document.number}` : ', bez dokladu'}, objednávka #${order.id}`);
		const conflict = billed.customerConflict?.length
			? ` Odběratel ve Fakturoru už existuje s jinými údaji (${billed.customerConflict.join(', ')}); doklad nese údaje z karty ve Fakturoru, opravte je tam.`
			: '';
		if (!document) {
			return fail(400, { error: `Ve Fakturoru vzniklo předplatné #${billed.subscriptionId}, ale první doklad se nevystavil: ${billed.documentError ?? 'neznámý důvod'}. Opravte příčinu a zkuste to znovu.${conflict}` });
		}
		const differs = document.totalMinor !== expectedTotal * 100
			? ` Pozor: doklad zní na ${czkMinor(document.totalMinor)}, panel by účtoval ${czkMinor(expectedTotal * 100)} (DPH ve Fakturoru).`
			: '';
		return { message: `Zálohová faktura ${document.number} na ${czkMinor(document.totalMinor)} je vystavená ve Fakturoru a odchází zákazníkovi. Obnovy fakturuje Fakturor.${differs}${conflict}` };
	},
	firstPayment: async (event) => {
		const admin = requireAdmin(event);
		const order = await getOrder(Number(event.params.id));
		const first = await firstServiceOfOrder(order);
		if ('error' in first) return fail(400, { error: first.error });
		const { service: s, price } = first;
		if (billedByFakturor(s) || (fakturorEnabled() && s.fakturorSubscriptionId != null)) return fail(400, { error: 'Tuto službu fakturuje Fakturor.' });
		const [open] = await db
			.select({ vs: paymentRequests.vs })
			.from(paymentRequests)
			.where(and(eq(paymentRequests.serviceId, s.id), eq(paymentRequests.status, 'unpaid')));
		if (open) return fail(400, { error: `Služba už má nezaplacenou výzvu ${open.vs}.` });
		const coversUntil = nextCoverage(null, s.period);
		try {
			const { id, vs } = await createPaymentRequest(db, {
				customerId: s.customerId,
				serviceId: s.id,
				description: `${s.label}, první období do ${coversUntil.split('-').reverse().join('. ')}`,
				net: periodTotal(price, s.period),
				coversUntil,
				createdById: admin.id
			});
			await audit(event, 'payment_create', `výzva ${vs}`, `objednávka #${order.id}, služba ${s.id}`);
			return { message: `Výzva ${vs} za první období vystavena.`, paymentId: id };
		} catch (e) {
			if (e instanceof PaymentError) return fail(400, { error: e.message });
			throw e;
		}
	},
	convert: async (event) => {
		const order = await getOrder(Number(event.params.id));
		const form = await event.request.formData();
		const nodeId = form.get('node') ? Number(form.get('node')) : null;
		const send = form.get('send') === 'on';
		try {
			const result = await convertOrder(db, order.id, nodeId);
			const doms = result.createdDomains.length ? `, domény ${result.createdDomains.join(', ')}` : '';
			await audit(event, 'order_convert', `#${order.id}`, `zákazník ${result.customerId}, služba ${result.serviceId ?? 'žádná'}${doms}`);
			const link = result.inviteToken ? inviteUrl(ORIGIN, result.inviteToken) : null;
			let mailed = false;
			if (link && send) {
				mailed = await sendMail(
					order.email,
					'SERVEROS: přístup do klientské zóny',
					`Dobrý den,\n\n${result.serviceId == null ? 'zařizujeme vaše domény. V klientské zóně uvidíte jejich stav' : 'zakládáme vaši službu. V klientské zóně uvidíte její stav'}, faktury a podporu.\nHeslo si nastavíte tady (odkaz platí 7 dní):\n\n${link}\n\nTým SERVEROS`
				);
			}
			const skipped = result.skippedDomains.length ? ` Domény ${result.skippedDomains.join(', ')} už v evidenci jsou, přeskočeno.` : '';
			const what =
				result.serviceId == null
					? result.createdCustomer
						? 'Zákazník a domény založeny.'
						: 'Domény přidány k existujícímu zákazníkovi.'
					: result.createdCustomer
						? 'Zákazník a služba založeni.'
						: 'Služba přidána k existujícímu zákazníkovi.';
			return {
				message: what + skipped,
				invite: link,
				mailed,
				serviceId: result.serviceId
			};
		} catch (e) {
			if (e instanceof FulfilmentError) return fail(400, { error: e.message });
			throw e;
		}
	}
};
