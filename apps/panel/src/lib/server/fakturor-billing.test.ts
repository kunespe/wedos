import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/mysql2/migrator';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from './db/client';
import { customers, domains, invites, nodes, orders, paymentRequests, plans, services, ticketMessages, tickets, users } from './db/schema';
import { billOrderService, syncFakturorServices } from './fakturor-billing';

const url = process.env.TEST_DATABASE_URL;
const { db, pool } = url ? createDb(url) : ({} as ReturnType<typeof createDb>);
const config = { url: 'https://fakturor.example/api/v1', token: 'fak_secretkey' };
const fakturor = (answers: Record<string, () => Response>) =>
	vi.fn(async (url: URL, init?: RequestInit) => answers[`${init?.method ?? 'GET'} ${url.pathname}`]?.() ?? Response.json({ message: 'Nenalezeno.' }, { status: 404 })) as unknown as typeof fetch;
const subscription = (id: number, reference: string | null, automatic: boolean, expiresOn = '2028-06-10') => ({
	id, external_reference: reference, expires_on: expiresOn, renewal: { automatic }, unpaid_documents: [], latest_paid_document: null
});

describe.skipIf(!url)('billing through Fakturor', () => {
	let customerId = 0;
	const service = async (values: Partial<typeof services.$inferInsert> = {}) =>
		(await db.insert(services).values({ customerId, kind: 'wp', label: 'WP Provoz · jana.cz', status: 'active', cloudpanelSite: 'jana.cz', period: 'year', ...values }).$returningId())[0].id;
	const row = async (id: number) => (await db.select().from(services).where(eq(services.id, id)))[0];

	beforeAll(async () => {
		await migrate(db, { migrationsFolder: new URL('../../../drizzle', import.meta.url).pathname });
	});
	afterAll(() => pool.end());
	beforeEach(async () => {
		for (const t of [paymentRequests, ticketMessages, tickets, invites, services, domains, orders, users, customers, nodes, plans]) await db.delete(t);
		[{ id: customerId }] = await db.insert(customers).values({ name: 'Jana', email: 'jana@example.cz' }).$returningId();
	});

	it('records which services Fakturor renews, and the paid-until date only from the service\'s own subscription', async () => {
		const own = await service({ fakturorSubscriptionId: 7, expiresAt: '2027-06-10' });
		const handLinked = await service({ fakturorSubscriptionId: 8, expiresAt: '2027-01-31' });
		const stopped = await service({ fakturorSubscriptionId: 9, fakturorRenews: true });
		const orphan = await service({ fakturorSubscriptionId: 10, fakturorRenews: true });
		const fetch = fakturor({
			'GET /api/v1/subscriptions': () =>
				Response.json({ data: [subscription(7, `serveros:service:${own}`, true), subscription(8, null, true), subscription(9, `serveros:service:${stopped}`, false)], meta: { last_page: 1 } })
		});

		expect(await syncFakturorServices(db, { config, fetch })).toEqual({ checked: 4, changed: 4 });
		expect([await row(own), await row(handLinked), await row(stopped), await row(orphan)].map((r) => [r.fakturorRenews, r.expiresAt])).toEqual([
			[true, '2028-06-10'],
			[true, '2027-01-31'],
			[false, '2028-06-10'],
			[false, null]
		]);
	});

	it('links the service only once its first document came back', async () => {
		const id = await service();
		const subscribed = (document: unknown) =>
			fakturor({
				'POST /api/v1/customers': () => Response.json({ data: { id: 5 } }, { status: 201 }),
				'POST /api/v1/subscriptions': () => Response.json({ data: subscription(7, `serveros:service:${id}`, true), first_document: document, first_document_error: document ? null : 'Plán nevystavil.' }, { status: 201 })
			});

		const failed = await billOrderService(db, await row(id), 199, '2027-06-10', 1990, { config, fetch: subscribed(null) });
		expect([failed.documentError, (await row(id)).fakturorSubscriptionId]).toEqual(['Plán nevystavil.', null]);

		const billed = await billOrderService(db, await row(id), 199, '2027-06-10', 1990, {
			config,
			fetch: subscribed({ id: 91, number: 'PF2027001', type: 'proforma', total_minor: 199000 })
		});
		expect([billed.document?.number, (await row(id)).fakturorSubscriptionId, (await row(id)).fakturorRenews]).toEqual(['PF2027001', 7, true]);
	});
});
