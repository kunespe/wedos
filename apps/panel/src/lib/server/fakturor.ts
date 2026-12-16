/**
 * Billing through Fakturor. Once the order is converted, the order page's "Vystavit zálohovou fakturu ve Fakturoru" finds or adds
 * the customer in Fakturor, makes the subscription with its billing plan under the service's reference (serveros:service:<id>)
 * and issues its first proforma there, instead of the panel's own QR payment request; renewals are then Fakturor's plan
 * (fakturor-sync.ts records which services it renews). The key (FAKTUROR_API_TOKEN, profile Hostingový panel) stays on the
 * server; requests go over HTTPS only, follow no redirect, and errors never carry the key.
 */
import { FAKTUROR_API_TOKEN, FAKTUROR_API_URL } from '$app/env/private';
import { periodTotal } from '../format';

export type FakturorConfig = { url: string; token: string };
export type Options = { config?: FakturorConfig; fetch?: typeof fetch; timeoutMs?: number };

export class FakturorError extends Error {}

export const fakturorConfig = (): FakturorConfig => ({ url: FAKTUROR_API_URL.trim(), token: FAKTUROR_API_TOKEN.trim() });
export const fakturorEnabled = (config = fakturorConfig()) => Boolean(config.url && config.token);

/** Whether Fakturor bills a service's renewals: connected, and its plan renews the service (as the last sync found). */
export const billedByFakturor = (service: { fakturorRenews: boolean }) => fakturorEnabled() && service.fakturorRenews;

/** The reference Fakturor keeps for a panel service: one subscription per service, however often it is asked. */
export const serviceReference = (serviceId: number) => `serveros:service:${serviceId}`;

/** How long an admin action may wait (it issues and e-mails a document) and how long a client page waits. */
const ADMIN_TIMEOUT_MS = 30_000;
export const CLIENT_TIMEOUT_MS = 4_000;

function base(config: FakturorConfig): URL {
	if (!fakturorEnabled(config)) throw new FakturorError('Fakturor není připojený: chybí adresa API nebo klíč.');
	if (!/^fak_\S+$/.test(config.token)) throw new FakturorError('Klíč Fakturoru má nečekaný tvar (začíná fak_ a nemá mezery).');
	try {
		const url = new URL(config.url.replace(/\/?$/, '/'));
		if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error();
		return url;
	} catch {
		throw new FakturorError('Adresa API Fakturoru musí být HTTPS bez přihlašovacích údajů.');
	}
}

async function call(method: 'GET' | 'POST', path: string, body: unknown, opts: Options): Promise<Response> {
	const config = opts.config ?? fakturorConfig();
	const url = new URL(path, base(config));
	const timeoutMs = opts.timeoutMs ?? ADMIN_TIMEOUT_MS;
	try {
		return await (opts.fetch ?? fetch)(url, {
			method,
			headers: { Authorization: `Bearer ${config.token}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
			body: body === undefined ? undefined : JSON.stringify(body),
			redirect: 'error',
			signal: AbortSignal.timeout(timeoutMs)
		});
	} catch (e) {
		if (e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')) throw new FakturorError(`Fakturor neodpověděl do ${timeoutMs / 1000} sekund.`);
		throw new FakturorError('Spojení s Fakturorem selhalo. Je-li adresa správně (končí /api/v1), zkuste to znovu za chvíli.');
	}
}

/** The answer's JSON, or a FakturorError with Fakturor's own message (never the request or the key). */
async function json<T>(response: Response): Promise<T> {
	if (response.status >= 300 && response.status < 400) throw new FakturorError('Adresa API Fakturoru přesměrovává: zadejte základ …/api/v1.');
	const body = (await response.json().catch(() => null)) as { message?: unknown; errors?: Record<string, string[]> } | null;
	if (!response.ok) {
		const first = body?.errors ? Object.values(body.errors).flat()[0] : undefined;
		const message = typeof first === 'string' ? first : typeof body?.message === 'string' ? body.message : 'nečekaná odpověď';
		throw new FakturorError(`Fakturor odpověděl ${response.status}: ${message.slice(0, 300)}`);
	}
	return body as T;
}

/** A one-line Czech address ("Hlavní 1, 110 00 Praha") as Fakturor's fields; what does not fit stays the street. */
export function splitAddress(address: string): { street: string; postal_code?: string; city?: string } {
	const match = /^(.+?),\s*(\d{3})\s?(\d{2})\s+(.+)$/.exec(address.trim());
	return match ? { street: match[1].trim(), postal_code: `${match[2]} ${match[3]}`, city: match[4].trim() } : { street: address.trim() };
}

export type PanelCustomer = { name: string; company: string; ico: string; dic: string; address: string; email: string; phone: string };

/** Fakturor's names of a customer card's fields, in Czech for the team. */
const FIELD = { name: 'název', ico: 'IČO', dic: 'DIČ', street: 'ulice', city: 'město', postal_code: 'PSČ', country: 'země', email: 'e-mail', phone: 'telefon' } as const;

/**
 * The customer's id in Fakturor: found by its details or added (POST /customers creates a card when none matches). A card that
 * differs keeps Fakturor's details; the differing fields are named in Czech.
 */
async function findOrAddCustomer(customer: PanelCustomer, opts: Options): Promise<{ id: number; conflict: string[] | null }> {
	const body = Object.fromEntries(
		Object.entries({
			name: customer.company || customer.name,
			ico: customer.ico,
			dic: customer.dic,
			...(customer.address ? splitAddress(customer.address) : {}),
			email: customer.email,
			phone: customer.phone,
			country: 'CZ'
		}).filter(([, value]) => value !== '' && value !== undefined)
	);
	const response = await call('POST', 'customers', body, opts);
	if (response.status === 422) {
		const answer = (await response.clone().json().catch(() => null)) as { code?: string; customer_id?: number; conflicts?: Record<string, unknown> } | null;
		if (answer?.code === 'customer_billing_conflict' && Number.isInteger(answer.customer_id)) {
			return { id: answer.customer_id as number, conflict: Object.keys(answer.conflicts ?? {}).map((field) => FIELD[field as keyof typeof FIELD] ?? field) };
		}
	}
	const { data } = await json<{ data: { id: number } }>(response);
	return { id: data.id, conflict: null };
}

export type FakturorDocument = {
	id: number;
	number: string;
	type: string;
	/** Still to pay (what partial payments and credit notes left), in haléře. */
	remainingMinor: number;
	totalMinor: number;
	dueOn: string | null;
	variableSymbol: string | null;
	bankAccount: string | null;
	iban: string | null;
	qrPayload: string | null;
};

type RawDocument = {
	id: number;
	number: string;
	type: string;
	total_minor: number;
	remaining_minor?: number | null;
	due_on?: string | null;
	variable_symbol?: string | null;
	bank_account?: string | null;
	iban?: string | null;
	qr_payload?: string | null;
};

const document = (d: RawDocument): FakturorDocument => ({
	id: d.id,
	number: d.number,
	type: d.type,
	remainingMinor: d.remaining_minor ?? d.total_minor,
	totalMinor: d.total_minor,
	dueOn: d.due_on ?? null,
	variableSymbol: d.variable_symbol ?? null,
	bankAccount: d.bank_account ?? null,
	iban: d.iban ?? null,
	qrPayload: d.qr_payload ?? null
});

export type FakturorSubscription = { id: number; externalReference: string | null; expiresOn: string; renews: boolean; unpaid: FakturorDocument[]; lastPaid: FakturorDocument | null };

type RawSubscription = {
	id: number;
	external_reference?: string | null;
	expires_on: string;
	renewal: { automatic: boolean } | null;
	unpaid_documents: RawDocument[];
	latest_paid_document: RawDocument | null;
};

const subscription = (s: RawSubscription): FakturorSubscription => ({
	id: s.id,
	externalReference: s.external_reference ?? null,
	expiresOn: s.expires_on,
	renews: s.renewal?.automatic === true,
	unpaid: s.unpaid_documents.map(document).filter((d) => d.remainingMinor > 0),
	lastPaid: s.latest_paid_document ? document(s.latest_paid_document) : null
});

/** A subscription, or null when Fakturor has none under the id. */
export async function readSubscription(id: number, opts: Options = {}): Promise<FakturorSubscription | null> {
	const response = await call('GET', `subscriptions/${Number(id)}`, undefined, opts);
	if (response.status === 404) return null;
	return subscription((await json<{ data: RawSubscription }>(response)).data);
}

/**
 * The service's own subscription: only one Fakturor made for this panel service (its reference), so a link typed by hand to
 * another customer's subscription never shows that customer's documents.
 */
export async function ownSubscription(serviceId: number, subscriptionId: number, opts: Options = {}): Promise<FakturorSubscription | null> {
	const found = await readSubscription(subscriptionId, opts);
	return found && found.externalReference === serviceReference(serviceId) ? found : null;
}

export type FirstPeriod = {
	subscriptionId: number;
	renews: boolean;
	customerConflict: string[] | null;
	document: FakturorDocument | null;
	documentError: string | null;
};

/**
 * Bills a service's first period in Fakturor: the customer, the subscription (paid until $startsOn, renewed by its plan) and its
 * first proforma. Repeating it with the same details returns the same subscription and proforma. When Fakturor already has the
 * service's subscription with other details (409), that one is taken: it carries this service's reference.
 */
export async function billFirstPeriod(
	customer: PanelCustomer,
	service: { id: number; label: string; period: 'month' | 'year'; priceMonthly: number },
	startsOn: string,
	opts: Options = {}
): Promise<FirstPeriod> {
	const { id, conflict } = await findOrAddCustomer(customer, opts);
	const response = await call(
		'POST',
		'subscriptions',
		{
			customer_id: id,
			name: service.label,
			description: service.label,
			period_months: service.period === 'year' ? 12 : 1,
			price: String(periodTotal(service.priceMonthly, service.period)),
			expires_on: startsOn,
			document_type: 'proforma',
			external_reference: serviceReference(service.id),
			issue_first: true
		},
		opts
	);
	if (response.status === 409) {
		const taken = (await response.clone().json().catch(() => null)) as { subscription_id?: number } | null;
		const existing = Number.isInteger(taken?.subscription_id) ? await ownSubscription(service.id, taken!.subscription_id as number, opts) : null;
		if (!existing) await json(response);
		const first = existing!.unpaid[0] ?? existing!.lastPaid;
		return { subscriptionId: existing!.id, renews: existing!.renews, customerConflict: conflict, document: first, documentError: first ? null : 'Předplatné existuje, ale první doklad v něm není.' };
	}
	const answer = await json<{ data: RawSubscription; first_document: RawDocument | null; first_document_error: string | null }>(response);

	return {
		subscriptionId: answer.data.id,
		renews: answer.data.renewal?.automatic === true,
		customerConflict: conflict,
		document: answer.first_document ? document(answer.first_document) : null,
		documentError: answer.first_document_error
	};
}

/** Every subscription Fakturor lists for the key's company, page by page (for the sync). */
export async function listSubscriptions(opts: Options = {}): Promise<FakturorSubscription[]> {
	const all: FakturorSubscription[] = [];
	for (let page = 1; page <= 50; page++) {
		const answer = await json<{ data: RawSubscription[]; meta?: { last_page?: number } }>(await call('GET', `subscriptions?per_page=100&page=${page}`, undefined, opts));
		all.push(...answer.data.map(subscription));
		if (!answer.meta?.last_page || page >= answer.meta.last_page) break;
	}
	return all;
}

/** A document's archived PDF from Fakturor; the caller checks that the document is the customer's own. */
export async function fakturorDocumentPdf(documentId: number, opts: Options = {}): Promise<{ body: ArrayBuffer; filename: string }> {
	const response = await call('GET', `documents/${Number(documentId)}/pdf`, undefined, opts);
	if (!response.ok) throw new FakturorError(`Fakturor odpověděl ${response.status}: PDF dokladu není k dispozici.`);
	const filename = /filename="?([^";]+)"?/.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? `doklad-${documentId}.pdf`;

	return { body: await response.arrayBuffer(), filename };
}

/** Whether a Fakturor document belongs to the subscription (its service_id), so a client never opens another customer's. */
export async function documentOfSubscription(documentId: number, subscriptionId: number, opts: Options = {}): Promise<boolean> {
	const response = await call('GET', `documents/${Number(documentId)}`, undefined, opts);
	if (response.status === 404) return false;
	const { data } = await json<{ data: { service_id: number | null } }>(response);

	return data.service_id === subscriptionId;
}
