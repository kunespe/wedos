import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/mysql2/migrator';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BrokerError } from './broker';
import { createDb } from './db/client';
import { customers, domains, invites, nodes, orders, paymentRequests, plans, services, ticketMessages, tickets, users } from './db/schema';
import { MAIL_ERROR, resumeService, retryMail, ServiceStateError, suspendService, type ServerOps } from './service-state';

const url = process.env.TEST_DATABASE_URL;
const { db, pool } = url ? createDb(url) : ({} as ReturnType<typeof createDb>);

describe.skipIf(!url)('suspending and resuming a service', () => {
	let customerId = 0;
	let calls: { domain: string; suspend: boolean; notice: unknown }[] = [];
	let heldSites: string[] = [];
	let refuse: string | null = null;
	let mailboxes: Record<string, number> = {};
	/** 'write': Mailcow lists but does not confirm a change; true: it does not answer at all. */
	let mailDown: boolean | 'write' = false;
	let shutRequests: string[][] = [];
	const ops: ServerOps = {
		async webState(domain, suspend, notice) {
			if (refuse) throw new BrokerError(refuse, true);
			calls.push({ domain, suspend, notice });
		},
		async heldBySite(domain) {
			return heldSites.includes(domain);
		},
		mailEnabled: () => true,
		async mailToShut(domain, keepOpen) {
			if (mailDown === true) throw new Error('Spojení s Mailcow API selhalo.');
			return Object.keys(mailboxes).filter((address) => address.endsWith('@' + domain) && mailboxes[address] === 1 && !keepOpen.includes(address));
		},
		async mailToReopen(domain, recorded) {
			if (mailDown === true) throw new Error('Spojení s Mailcow API selhalo.');
			return recorded.filter((address) => mailboxes[address] === 2);
		},
		async shutMail(addresses) {
			shutRequests.push(addresses);
			if (mailDown) throw new Error('Mailcow neodpověděl do 15 sekund.');
			for (const address of addresses) mailboxes[address] = 2;
		},
		async reopenMail(addresses) {
			if (mailDown) throw new Error('Spojení s Mailcow API selhalo.');
			for (const address of addresses) mailboxes[address] = 1;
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
		mailboxes = {};
		mailDown = false;
		shutRequests = [];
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

	it('shuts the website first, then the mailboxes except the customer\'s own, and a resume lets back in only those still shut', async () => {
		mailboxes = { 'info@jana.cz': 1, 'eshop@jana.cz': 1, 'jana@example.cz': 1, 'old@jana.cz': 0, 'petr@petr.cz': 1 };
		await db.update(customers).set({ email: 'eshop@jana.cz' }).where(eq(customers.id, customerId));
		const id = await service({ domain: 'jana.cz' });
		expect(await suspendService(db, ops, id, 'billing', { message: 'Neuhrazeno.' }, ['jana@example.cz'])).toMatchObject({ applied: true, mailChanged: true, mailError: null });
		expect(mailboxes).toEqual({ 'info@jana.cz': 2, 'eshop@jana.cz': 1, 'jana@example.cz': 1, 'old@jana.cz': 0, 'petr@petr.cz': 1 });
		expect((await row(id)).mailSuspension).toEqual({ domain: 'jana.cz', addresses: ['info@jana.cz'], error: null });

		// The team disables the mailbox meanwhile: the resume leaves it so.
		mailboxes['info@jana.cz'] = 0;
		expect(await resumeService(db, ops, id, 'billing')).toMatchObject({ applied: true, mailChanged: false, status: 'active' });
		expect([mailboxes['info@jana.cz'], (await row(id)).mailSuspension]).toEqual([0, null]);
	});

	it('suspends the website when Mailcow fails, keeps what it meant to shut, and the retry finishes it', async () => {
		mailboxes = { 'info@jana.cz': 1 };
		const id = await service({ domain: 'jana.cz' });
		mailDown = 'write';
		const result = await suspendService(db, ops, id, 'abuse', { message: 'Zneužití.' });
		expect([result.applied, result.mailError, (await row(id)).status]).toEqual([true, MAIL_ERROR, 'suspended']);
		// Mailcow may have applied the change it did not confirm: the list is on record either way.
		expect((await row(id)).mailSuspension).toEqual({ domain: 'jana.cz', addresses: ['info@jana.cz'], error: MAIL_ERROR });

		mailDown = false;
		expect(await retryMail(db, ops)).toBe(1);
		expect([mailboxes['info@jana.cz'], (await row(id)).mailSuspension?.error]).toEqual([2, null]);

		// A resume while Mailcow is down still brings the website back; the mailboxes follow with the retry.
		mailDown = true;
		expect(await resumeService(db, ops, id, 'admin')).toMatchObject({ status: 'active', applied: true, mailError: MAIL_ERROR });
		mailDown = false;
		await retryMail(db, ops);
		expect([mailboxes['info@jana.cz'], (await row(id)).mailSuspension]).toEqual([1, null]);
	});

	it('leaves alone the mail of a VPS, of an app on another site, and of a domain another customer also names', async () => {
		mailboxes = { 'info@jana.cz': 1 };
		const vps = await service({ kind: 'vps', cloudpanelSite: '', domain: 'jana.cz' });
		const app = await service({ kind: 'app', cloudpanelSite: 'api.jana.cz', domain: 'jana.cz' });
		await suspendService(db, ops, vps, 'manual', { message: 'Pozastaveno.' });
		await suspendService(db, ops, app, 'manual', { message: 'Pozastaveno.' });
		const [{ id: other }] = await db.insert(customers).values({ name: 'Jiný', email: 'jiny@example.cz' }).$returningId();
		const site = await service({ domain: 'jana.cz' });
		await db.insert(services).values({ customerId: other, kind: 'web', label: 'Cizí jana.cz', status: 'pending', domain: 'jana.cz', cloudpanelSite: '' });
		await suspendService(db, ops, site, 'manual', { message: 'Pozastaveno.' });
		expect([mailboxes['info@jana.cz'], shutRequests]).toEqual([1, []]);
	});

	it('keeps the mailboxes shut while another suspended website of the domain needs them, and when the service is cancelled', async () => {
		mailboxes = { 'info@jana.cz': 1 };
		const first = await service({ domain: 'jana.cz' });
		const second = await service({ domain: 'jana.cz', cloudpanelSite: 'www.jana.cz', label: 'Web · www.jana.cz' });
		await suspendService(db, ops, first, 'billing', { message: 'Neuhrazeno.' });
		await suspendService(db, ops, second, 'manual', { message: 'Pozastaveno.' });
		await resumeService(db, ops, first, 'billing');
		expect([mailboxes['info@jana.cz'], (await row(first)).mailSuspension, (await row(second)).mailSuspension?.addresses]).toEqual([2, null, ['info@jana.cz']]);

		await resumeService(db, ops, second, 'admin', { reopenMail: false });
		await retryMail(db, ops);
		await db.update(services).set({ status: 'cancelled' }).where(eq(services.id, second));
		await retryMail(db, ops);
		expect(mailboxes['info@jana.cz']).toBe(1);
	});
});
