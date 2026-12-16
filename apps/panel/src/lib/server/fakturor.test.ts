import { describe, expect, it, vi } from 'vitest';
import { billFirstPeriod, documentOfSubscription, fakturorDocumentPdf, ownSubscription, splitAddress } from './fakturor.ts';

const config = { url: 'https://fakturor.example/api/v1', token: 'fak_secretkey' };
type Call = { method: string; path: string; body: unknown; headers: Record<string, string> };
/** A Fakturor answering by method and path; records every call. */
const fakturor = (answers: Record<string, () => Response>) => {
	const calls: Call[] = [];
	const fetch = vi.fn(async (url: URL, init?: RequestInit) => {
		calls.push({ method: init?.method ?? 'GET', path: url.pathname + url.search, body: init?.body ? JSON.parse(String(init.body)) : null, headers: init?.headers as Record<string, string> });
		const answer = answers[`${init?.method ?? 'GET'} ${url.pathname}`];
		return answer ? answer() : Response.json({ message: 'Nenalezeno.' }, { status: 404 });
	}) as unknown as typeof globalThis.fetch;
	return { fetch, calls };
};
const customer = { name: 'Jana Nováková', company: 'Jana s.r.o.', ico: '27074358', dic: '', address: 'Hlavní 1, 110 00 Praha', email: 'jana@example.cz', phone: '' };
const service = { id: 42, label: 'WP Provoz · jana.cz', period: 'year' as const, priceMonthly: 199 };
const proforma = { id: 91, number: 'PF2027001', type: 'proforma', total_minor: 199000, remaining_minor: 199000, due_on: '2027-06-24', variable_symbol: '2027001', bank_account: '123/0100', iban: 'CZ65', qr_payload: 'SPD*1.0' };
const subscriptionOf = (reference: string, unpaid = [proforma]) => ({ id: 7, external_reference: reference, expires_on: '2027-06-10', renewal: { automatic: true }, unpaid_documents: unpaid, latest_paid_document: null });

describe('billing a converted order in Fakturor', () => {
	it('finds or adds the customer, then makes the subscription with its first proforma under the service reference', async () => {
		const { fetch, calls } = fakturor({
			'POST /api/v1/customers': () => Response.json({ data: { id: 5 } }, { status: 201 }),
			'POST /api/v1/subscriptions': () => Response.json({ data: subscriptionOf('serveros:service:42'), first_document: proforma, first_document_error: null }, { status: 201 })
		});

		const result = await billFirstPeriod(customer, service, '2027-06-10', { config, fetch });

		expect([result.subscriptionId, result.renews, result.customerConflict, result.document?.number, result.document?.remainingMinor]).toEqual([7, true, null, 'PF2027001', 199000]);
		expect(calls[0].body).toEqual({ name: 'Jana s.r.o.', ico: '27074358', street: 'Hlavní 1', postal_code: '110 00', city: 'Praha', email: 'jana@example.cz', country: 'CZ' });
		expect(calls[1].body).toEqual({ customer_id: 5, name: 'WP Provoz · jana.cz', description: 'WP Provoz · jana.cz', period_months: 12, price: '1990', expires_on: '2027-06-10',
			document_type: 'proforma', external_reference: 'serveros:service:42', issue_first: true });
		expect(calls[0].headers.Authorization).toBe('Bearer fak_secretkey');
	});

	it('bills the card Fakturor has when the details differ, naming them in Czech, and takes the service\'s own subscription on a 409', async () => {
		const { fetch, calls } = fakturor({
			'POST /api/v1/customers': () => Response.json({ code: 'customer_billing_conflict', customer_id: 3, conflicts: { email: {}, postal_code: {} } }, { status: 422 }),
			'POST /api/v1/subscriptions': () => Response.json({ message: 'Předplatné s touto referencí už existuje s jinými údaji.', subscription_id: 7 }, { status: 409 }),
			'GET /api/v1/subscriptions/7': () => Response.json({ data: subscriptionOf('serveros:service:42') })
		});

		const result = await billFirstPeriod(customer, service, '2027-06-10', { config, fetch });

		expect([result.customerConflict, (calls[1].body as { customer_id: number }).customer_id, result.subscriptionId, result.document?.id]).toEqual([['e-mail', 'PSČ'], 3, 7, 91]);
	});

	it('never takes a subscription made for another service', async () => {
		const { fetch } = fakturor({
			'POST /api/v1/customers': () => Response.json({ data: { id: 5 } }, { status: 201 }),
			'POST /api/v1/subscriptions': () => Response.json({ message: 'Předplatné s touto referencí už existuje s jinými údaji.', subscription_id: 7 }, { status: 409 }),
			'GET /api/v1/subscriptions/7': () => Response.json({ data: subscriptionOf('serveros:service:99') })
		});

		await expect(billFirstPeriod(customer, service, '2027-06-10', { config, fetch })).rejects.toThrow('409');
	});
});

describe('a client\'s documents', () => {
	it('shows a subscription only when it was made for that very service, and only what is still to pay', async () => {
		const paid = { ...proforma, id: 92, remaining_minor: 0 };
		const { fetch } = fakturor({ 'GET /api/v1/subscriptions/7': () => Response.json({ data: subscriptionOf('serveros:service:42', [proforma, paid]) }) });

		expect((await ownSubscription(42, 7, { config, fetch }))?.unpaid.map((d) => d.id)).toEqual([91]);
		expect(await ownSubscription(43, 7, { config, fetch })).toBeNull();
		expect(await ownSubscription(42, 8, { config, fetch })).toBeNull();
	});

	it('opens a document only of the subscription, and says so when Fakturor errs', async () => {
		const { fetch } = fakturor({
			'GET /api/v1/documents/91': () => Response.json({ data: { service_id: 7 } }),
			'GET /api/v1/documents/93': () => Response.json({ data: { service_id: 8 } }),
			'GET /api/v1/documents/94': () => Response.json({ message: 'Chyba.' }, { status: 500 })
		});

		expect(await documentOfSubscription(91, 7, { config, fetch })).toBe(true);
		expect(await documentOfSubscription(93, 7, { config, fetch })).toBe(false);
		expect(await documentOfSubscription(95, 7, { config, fetch })).toBe(false);
		await expect(documentOfSubscription(94, 7, { config, fetch })).rejects.toThrow('500');
	});
});

describe('the connection', () => {
	it('refuses an address that is not HTTPS or a key of another shape, follows no redirect and never puts the key into an error', async () => {
		const { fetch } = fakturor({});
		await expect(billFirstPeriod(customer, service, '2027-06-10', { config: { ...config, url: 'http://fakturor.example/api/v1' }, fetch })).rejects.toThrow('HTTPS');
		await expect(billFirstPeriod(customer, service, '2027-06-10', { config: { ...config, token: 'fak_ with space' }, fetch })).rejects.toThrow('tvar');
		const refused = fakturor({ 'POST /api/v1/customers': () => Response.json({ message: 'Klíč nemá oprávnění.' }, { status: 403 }) });
		const error = await billFirstPeriod(customer, service, '2027-06-10', { config, fetch: refused.fetch }).catch((e: Error) => e.message);
		expect(error).toContain('403');
		expect(error).not.toContain('fak_secretkey');
		await fakturorDocumentPdf(91, { config, fetch: refused.fetch }).catch(() => undefined);
		expect(refused.fetch).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ redirect: 'error' }));
	});

	it('tells a timeout from a connection that failed', async () => {
		const timeout = vi.fn(async () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); }) as unknown as typeof fetch;
		const broken = vi.fn(async () => { throw new TypeError('redirect'); }) as unknown as typeof fetch;
		await expect(ownSubscription(42, 7, { config, fetch: timeout, timeoutMs: 4000 })).rejects.toThrow('4 sekund');
		await expect(ownSubscription(42, 7, { config, fetch: broken })).rejects.toThrow('/api/v1');
	});

	it('splits a one-line Czech address into street, postal code and city when it can', () => {
		expect(splitAddress('Hlavní 1, 110 00 Praha')).toEqual({ street: 'Hlavní 1', postal_code: '110 00', city: 'Praha' });
		expect(splitAddress('Na Kopci 5, 60200 Brno-střed')).toEqual({ street: 'Na Kopci 5', postal_code: '602 00', city: 'Brno-střed' });
		expect(splitAddress('Někde v Praze')).toEqual({ street: 'Někde v Praze' });
	});
});
