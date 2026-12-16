import { and, eq, isNotNull, ne } from 'drizzle-orm';
import QRCode from 'qrcode';
import type { Db } from './db/client';
import { services } from './db/schema';
import { CLIENT_TIMEOUT_MS, fakturorEnabled, ownSubscription, type FakturorDocument, type Options } from './fakturor';

export type ClientDocument = FakturorDocument & { serviceId: number; service: string; qr: string | null };
export type ClientDocuments = { documents: ClientDocument[]; failed: boolean };

const KEPT_MS = 5 * 60 * 1000;
const FAILED_KEPT_MS = 60 * 1000;
const cache = new Map<number, { until: number; value: ClientDocuments }>();

/**
 * A client's unpaid Fakturor documents (what is still to pay, with the payment QR code), from the subscriptions made for its own
 * services only (their reference). Kept five minutes per customer (a failure one minute), and each read waits a few seconds at
 * most, so the client's pages never hang on Fakturor; `failed` says some could not be read.
 */
export async function clientFakturorDocuments(db: Db, customerId: number, opts: Options = {}): Promise<ClientDocuments> {
	if (!fakturorEnabled(opts.config)) return { documents: [], failed: false };
	const kept = cache.get(customerId);
	if (kept && Date.now() < kept.until) return kept.value;
	const linked = await db
		.select({ id: services.id, label: services.label, subscriptionId: services.fakturorSubscriptionId })
		.from(services)
		.where(and(eq(services.customerId, customerId), isNotNull(services.fakturorSubscriptionId), ne(services.status, 'cancelled')));
	const read = await Promise.all(
		linked.map((service) =>
			ownSubscription(service.id, service.subscriptionId as number, { timeoutMs: CLIENT_TIMEOUT_MS, ...opts }).then(
				(subscription) => (subscription?.unpaid ?? []).map((document) => ({ ...document, serviceId: service.id, service: service.label })),
				() => null
			)
		)
	);
	const documents = await Promise.all(
		read
			.flatMap((list) => list ?? [])
			.sort((a, b) => (a.dueOn ?? '').localeCompare(b.dueOn ?? ''))
			.map(async (document) => ({
				...document,
				qr: document.qrPayload ? await QRCode.toString(document.qrPayload, { type: 'svg', margin: 0, errorCorrectionLevel: 'M' }) : null
			}))
	);
	const value = { documents, failed: read.includes(null) };
	cache.set(customerId, { until: Date.now() + (value.failed ? FAILED_KEPT_MS : KEPT_MS), value });

	return value;
}
