import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/mysql2/migrator';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrokerError } from './broker';
import { createDb } from './db/client';
import { customers, domains, invites, nodes, orders, paymentRequests, plans, services, ticketMessages, tickets, users } from './db/schema';
import { resumeService, ServiceStateError, suspendService, type ServerOps } from './service-state';

const url = process.env.TEST_DATABASE_URL;
const { db, pool } = url ? createDb(url) : ({} as ReturnType<typeof createDb>);

describe.skipIf(!url)('suspending and resuming a service', () => {
	let customerId = 0;
	let calls: { domain: string; suspend: boolean; notice: unknown }[] = [];
	let heldSites: string[] = [];
	let refuse: string | null = null;
	const ops: ServerOps = {
		async webState(domain, suspend, notice) {
			if (refuse) throw new BrokerError(refuse, true);
			calls.push({ domain, suspend, notice });
		},
		async heldBySite(domain) {
			return heldSites.includes(domain);
		}
	};
	const service = async (values: Partial<typeof services.$inferInsert> = {}) =>
		(
			await db
				.insert(services)
				.values({ customerId, kind: 'wp', label: 'WP Provoz · jana.cz', status: 'active', cloudpanelSite: 'jana.cz', ...values })
				.$returningId()
		)[0].id;
	const row = async (id: number) => (await db.select().from(services).where(eq(services.id, id)))[0];
	const code = (promise: Promise<unknown>) => promise.then(() => null, (e: ServiceStateError) => e.code);

	beforeAll(async () => {
		await migrate(db, { migrationsFolder: new URL('../../../drizzle', import.meta.url).pathname });
	});
	afterAll(() => pool.end());
	beforeEach(async () => {
		calls = [];
		heldSites = [];
		refuse = null;
		for (const t of [paymentRequests, ticketMessages, tickets, invites, services, domains, orders, users, customers, nodes, plans]) await db.delete(t);
		[{ id: customerId }] = await db.insert(customers).values({ name: 'Jana', email: 'jana@example.cz' }).$returningId();
	});

	it('suspends a site for an unpaid invoice once, takes a new notice, and a billing resume lifts it', async () => {
		const id = await service();
		const notice = { message: 'Faktura není uhrazená.', invoice: 'FA-2027-0042', pay_url: 'https://fakturor.cz/d/abc' };
		expect(await suspendService(db, ops, id, 'billing', notice)).toMatchObject({ status: 'suspended', reason: 'billing', applied: true, changed: true, noticeChanged: true });
		expect(calls).toEqual([{ domain: 'jana.cz', suspend: true, notice }]);
		expect(await row(id)).toMatchObject({ status: 'suspended', suspendedReason: 'billing', suspensionNotice: notice });
		expect(await suspendService(db, ops, id, 'billing', notice)).toMatchObject({ applied: false, changed: false, noticeChanged: false });
		expect(await suspendService(db, ops, id, 'billing', { ...notice, invoice: 'FA-2027-0043' })).toMatchObject({ noticeChanged: true, applied: true });
		expect(calls.at(-1)).toMatchObject({ domain: 'jana.cz', suspend: true, notice: { invoice: 'FA-2027-0043' } });

		expect(await resumeService(db, ops, id, 'billing')).toMatchObject({ status: 'active', applied: true, changed: true });
		expect(calls.at(-1)).toEqual({ domain: 'jana.cz', suspend: false, notice: null });
		expect(await row(id)).toMatchObject({ status: 'active', suspendedReason: null, suspendedAt: null, suspensionNotice: null });
	});

	it('never lets billing weaken or lift the team’s own suspension, nor touch a held service', async () => {
		const id = await service();
		await suspendService(db, ops, id, 'manual', { message: 'Kontrola.' });
		expect((await suspendService(db, ops, id, 'billing', { message: 'Neuhrazeno.' })).reason).toBe('manual');
		expect((await row(id)).suspensionNotice).toEqual({ message: 'Kontrola.' });
		expect(await code(resumeService(db, ops, id, 'billing'))).toBe('other_reason');
		expect((await resumeService(db, ops, id, 'admin')).status).toBe('active');

		expect(await code(suspendService(db, ops, await service({ manualHold: true, cloudpanelSite: 'drzeno.cz' }), 'billing', { message: 'x' }))).toBe('manual_hold');
		heldSites = ['vyjimka.cz'];
		expect(await code(suspendService(db, ops, await service({ cloudpanelSite: 'vyjimka.cz' }), 'billing', { message: 'x' }))).toBe('manual_hold');
		expect(await code(suspendService(db, ops, await service({ status: 'pending', cloudpanelSite: '' }), 'billing', { message: 'x' }))).toBe('not_active');
		// The team may suspend a service in any state, as before.
		expect((await suspendService(db, ops, await service({ status: 'pending', cloudpanelSite: '' }), 'manual', null)).status).toBe('suspended');
	});

	it('records a suspension of a service outside CloudPanel, and keeps the record when the broker refuses', async () => {
		const id = await service({ kind: 'vps', cloudpanelSite: '' });
		expect(await suspendService(db, ops, id, 'billing', { message: 'Neuhrazeno.' })).toMatchObject({ applied: false, changed: true });
		expect(calls).toEqual([]);
		expect((await row(id)).status).toBe('suspended');

		refuse = 'Pozastavení aplikace vyžaduje nejdřív připojení její běžící služby.';
		const app = await service({ kind: 'app', cloudpanelSite: 'api.jana.cz' });
		expect(await code(suspendService(db, ops, app, 'billing', { message: 'Neuhrazeno.' }))).toBe('broker_refused');
		expect((await row(app)).status).toBe('active');
	});
});
