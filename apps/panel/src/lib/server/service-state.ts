import { and, eq, isNotNull, ne } from 'drizzle-orm';
import { WEB_KINDS, type ServiceStatus, type SuspensionReason } from '../constants.ts';
import { SUSPENSION_REASON_LABEL } from '../format.ts';
import { BrokerError, type BrokerNotice } from './broker';
import type { Db } from './db/client';
import { customers, services, type MailSuspension, type SuspensionNotice } from './db/schema';
import { mailDomain } from './mailcow';

export type ServiceStateCode = 'not_found' | 'manual_hold' | 'not_active' | 'other_reason' | 'broker_refused' | 'broker_unavailable';

export class ServiceStateError extends Error {
	constructor(
		readonly code: ServiceStateCode,
		message: string
	) {
		super(message);
	}
}

/**
 * What a suspension or resume did. `applied`: the broker changed the website in this call (false when only the record changed, for
 * a service outside CloudPanel, or when nothing needed doing); `mailChanged`: logins of the domain's mailboxes were shut or opened in
 * Mailcow in this call; `mailError`: the mail step did not go through, the website change stands and the mail step is retried
 * (retryMail); `changed`: the state or the reason changed; `noticeChanged`: what visitors are told changed.
 */
export type StateChange = {
	serviceId: number;
	status: ServiceStatus;
	reason: SuspensionReason | null;
	applied: boolean;
	mailChanged: boolean;
	mailError: string | null;
	changed: boolean;
	noticeChanged: boolean;
};

/** What suspending needs of the server and of Mailcow (server-ops.ts); injected so the rules can be tested without either. */
export type ServerOps = {
	webState(domain: string, suspend: boolean, notice: BrokerNotice | null): Promise<void>;
	heldBySite(domain: string): Promise<boolean>;
	mailEnabled(): boolean;
	/** The domain's open mailboxes, except those to keep open. */
	mailToShut(domain: string, keepOpen: string[]): Promise<string[]>;
	/** Of the recorded mailboxes, those still shut. */
	mailToReopen(domain: string, recorded: string[]): Promise<string[]>;
	shutMail(addresses: string[]): Promise<void>;
	reopenMail(addresses: string[]): Promise<void>;
};

type Service = typeof services.$inferSelect;

/** What the team and Fakturor read when a mail step failed; Mailcow's own text goes to the server log only. */
export const MAIL_ERROR = 'Poštovní server teď změnu schránek nepřijal; web je změněný a schránky se zkusí znovu.';

/** The stronger of two reasons: abuse over manual over billing, so a billing call never weakens a suspension. */
const STRENGTH: Record<SuspensionReason, number> = { billing: 1, manual: 2, abuse: 3 };

/**
 * One state change at a time: per service, so a resume cannot overtake a suspension of the same service, and in all, because the
 * broker is single-threaded and every change reloads nginx for the whole node. The panel runs as one Node process.
 */
let queue: Promise<unknown> = Promise.resolve();
function serially<T>(work: () => Promise<T>): Promise<T> {
	const run = queue.then(work, work);
	queue = run.catch(() => undefined);

	return run;
}

async function onServer(ops: ServerOps, domain: string, suspend: boolean, notice: SuspensionNotice | null): Promise<void> {
	try {
		await ops.webState(domain, suspend, notice ? { message: notice.message, invoice: notice.invoice, pay_url: notice.pay_url } : null);
	} catch (e) {
		if (e instanceof BrokerError && e.refused) throw new ServiceStateError('broker_refused', e.message);
		throw new ServiceStateError('broker_unavailable', e instanceof Error ? e.message : 'Provozní služba není dostupná.');
	}
}

/** Two notices alike; MySQL hands JSON objects back with their keys reordered, so they compare with sorted keys. */
const canonical = (notice: SuspensionNotice | null) =>
	notice === null ? 'null' : JSON.stringify(Object.fromEntries(Object.entries(notice).filter(([, value]) => value !== undefined).sort(([a], [b]) => a.localeCompare(b))));
const sameNotice = (a: SuspensionNotice | null, b: SuspensionNotice | null) => canonical(a ?? null) === canonical(b ?? null);

/**
 * The domain whose mail a suspension of this service shuts, or null. Only a website whose CloudPanel site is that domain (or its
 * www.), so a domain typed into an order never reaches mail the service does not run; and not while a service of another customer
 * that is not cancelled names the same domain.
 */
export async function mailDomainOf(db: Db, ops: ServerOps, service: Service): Promise<string | null> {
	if (!(WEB_KINDS as readonly string[]).includes(service.kind) || !ops.mailEnabled()) return null;
	const parsed = mailDomain.safeParse(service.domain);
	if (!parsed.success) return null;
	const site = service.cloudpanelSite.toLowerCase();
	if (site !== parsed.data && site !== `www.${parsed.data}`) return null;
	const [other] = await db
		.select({ id: services.id })
		.from(services)
		.where(and(eq(services.domain, service.domain), ne(services.customerId, service.customerId), ne(services.status, 'cancelled')))
		.limit(1);

	return other ? null : parsed.data;
}

const record = (db: Db, id: number, mailSuspension: MailSuspension | null) => db.update(services).set({ mailSuspension }).where(eq(services.id, id));

const failed = (where: string, service: Service, e: unknown) => {
	console.error(`[mail-suspension] ${where} failed for service ${service.id}:`, e instanceof Error ? e.message : e);
	return { changed: false, error: MAIL_ERROR };
};

/**
 * Shuts the logins of the website's mailboxes, except the customer's own contact address and those to keep open. The list is
 * recorded before Mailcow is asked, so a change applied but not confirmed is still undone by the resume. A failure is recorded and
 * retried; it never undoes the website step.
 */
async function shutMailOf(db: Db, ops: ServerOps, service: Service, keepOpen: string[]): Promise<{ changed: boolean; error: string | null }> {
	const domain = await mailDomainOf(db, ops, service);
	const kept = service.mailSuspension;
	// The service's domain changed while suspended: the old record stays, the resume reopens it.
	if (!domain || (kept && kept.domain !== domain)) return { changed: false, error: null };
	let addresses = kept?.addresses ?? [];
	try {
		const [customer] = await db.select({ email: customers.email }).from(customers).where(eq(customers.id, service.customerId));
		const shut = await ops.mailToShut(domain, [...keepOpen, customer?.email ?? '']);
		addresses = [...new Set([...addresses, ...shut])];
		await record(db, service.id, { domain, addresses, error: null });
		await ops.shutMail(shut);

		return { changed: shut.length > 0, error: null };
	} catch (e) {
		await record(db, service.id, { domain, addresses, error: MAIL_ERROR });
		return failed('shut', service, e);
	}
}

/**
 * Lets back in the recorded mailboxes that are still shut. While another suspended website of the same domain needs them shut,
 * they move to its record instead. A failure is recorded and retried; it never holds the website.
 */
async function reopenMailOf(db: Db, ops: ServerOps, service: Service): Promise<{ changed: boolean; error: string | null }> {
	const kept = service.mailSuspension;
	if (!kept) return { changed: false, error: null };
	try {
		if (!ops.mailEnabled()) throw new Error('Mailcow není připojený.');
		const siblings = await db
			.select()
			.from(services)
			.where(and(eq(services.domain, service.domain), eq(services.status, 'suspended'), ne(services.id, service.id)));
		for (const sibling of siblings) {
			if ((await mailDomainOf(db, ops, sibling)) !== kept.domain) continue;
			const theirs = sibling.mailSuspension;
			await record(db, sibling.id, { domain: kept.domain, addresses: [...new Set([...(theirs?.addresses ?? []), ...kept.addresses])], error: theirs?.error ?? null });
			await record(db, service.id, null);

			return { changed: false, error: null };
		}
		const back = await ops.mailToReopen(kept.domain, kept.addresses);
		await ops.reopenMail(back);
		await record(db, service.id, null);

		return { changed: back.length > 0, error: null };
	} catch (e) {
		await record(db, service.id, { ...kept, error: MAIL_ERROR });
		return failed('reopen', service, e);
	}
}

/**
 * Suspends a service for a reason. A billing suspension is refused for a service on manual hold (the panel's flag or the site's
 * exception in the broker, which must answer) and for a service that is not running; a service already suspended keeps the
 * stronger reason and takes the new notice only for the same reason. A service with a CloudPanel site is suspended by the broker
 * (which refuses apps it cannot stop); other services are suspended in the record only. Then the logins of the website's mailboxes
 * are shut (shutMailOf), except `keepOpen` and the customer's own contact address.
 */
export function suspendService(
	db: Db,
	ops: ServerOps,
	serviceId: number,
	reason: SuspensionReason,
	notice: SuspensionNotice | null,
	keepOpen: string[] = []
): Promise<StateChange> {
	return serially(async () => {
		const [service] = await db.select().from(services).where(eq(services.id, serviceId));
		if (!service) throw new ServiceStateError('not_found', 'Služba neexistuje.');
		if (reason === 'billing') {
			if (service.status !== 'active' && service.status !== 'suspended') throw new ServiceStateError('not_active', 'Kvůli platbám lze pozastavit jen běžící službu.');
			const held =
				service.manualHold ||
				(service.cloudpanelSite !== '' &&
					(await ops.heldBySite(service.cloudpanelSite).catch(() => {
						throw new ServiceStateError('broker_unavailable', 'Provozní služba neodpověděla, zda web nemá ruční výjimku.');
					})));
			if (held) throw new ServiceStateError('manual_hold', 'Služba má ruční výjimku: kvůli platbám se nepozastavuje.');
		}
		const current = service.status === 'suspended' ? (service.suspendedReason ?? 'manual') : null;
		const kept: SuspensionReason = current !== null && STRENGTH[current] > STRENGTH[reason] ? current : reason;
		const nextNotice = current === null || kept === reason ? notice : service.suspensionNotice;
		const changed = current === null || kept !== current;
		const noticeChanged = !sameNotice(nextNotice, service.suspensionNotice);
		// A new suspension, or a new notice for one already in place: the broker rewrites the page visitors see.
		const applied = service.cloudpanelSite !== '' && (current === null || noticeChanged);
		if (applied) await onServer(ops, service.cloudpanelSite, true, nextNotice);
		await db
			.update(services)
			.set({ status: 'suspended', suspendedReason: kept, suspendedAt: current === null ? new Date() : service.suspendedAt, suspensionNotice: nextNotice ?? null })
			.where(eq(services.id, serviceId));
		const mail = await shutMailOf(db, ops, service, keepOpen);

		return { serviceId, status: 'suspended', reason: kept, applied, mailChanged: mail.changed, mailError: mail.error, changed, noticeChanged };
	});
}

/**
 * Resumes a service. A billing resume lifts only a billing suspension (a manual or abuse one stays); an admin lifts any. Resuming a
 * running service changes nothing. The mailboxes are let back in first, so a paying customer has mail even while the website waits
 * for a retry; `reopenMail: false` keeps them shut (a service the team cancels).
 */
export function resumeService(
	db: Db,
	ops: ServerOps,
	serviceId: number,
	reason: SuspensionReason | 'admin',
	opts: { reopenMail?: boolean } = {}
): Promise<StateChange> {
	return serially(async () => {
		const [service] = await db.select().from(services).where(eq(services.id, serviceId));
		if (!service) throw new ServiceStateError('not_found', 'Služba neexistuje.');
		if (service.status !== 'suspended') {
			return { serviceId, status: service.status, reason: null, applied: false, mailChanged: false, mailError: null, changed: false, noticeChanged: false };
		}
		const current = service.suspendedReason ?? 'manual';
		if (reason !== 'admin' && current !== reason) {
			throw new ServiceStateError('other_reason', `Služba je pozastavená z jiného důvodu (${SUSPENSION_REASON_LABEL[current]}) a obnovit ji může jen správce.`);
		}
		const mail = opts.reopenMail === false ? { changed: false, error: null } : await reopenMailOf(db, ops, service);
		const applied = service.cloudpanelSite !== '';
		if (applied) await onServer(ops, service.cloudpanelSite, false, null);
		await db.update(services).set({ status: 'active', suspendedReason: null, suspendedAt: null, suspensionNotice: null }).where(eq(services.id, serviceId));

		return {
			serviceId,
			status: 'active',
			reason: null,
			applied,
			mailChanged: mail.changed,
			mailError: mail.error,
			changed: true,
			noticeChanged: service.suspensionNotice !== null
		};
	});
}

/**
 * The mail step again for one service: shut for a suspended website whose last mail step failed, reopened for a running one that
 * still has shut mailboxes on record (a cancelled or pending service keeps them).
 */
export function retryMailOf(db: Db, ops: ServerOps, serviceId: number): Promise<{ changed: boolean; error: string | null }> {
	return serially(async () => {
		const [service] = await db.select().from(services).where(eq(services.id, serviceId));
		if (!service?.mailSuspension) return { changed: false, error: null };
		if (service.status === 'suspended') return service.mailSuspension.error ? shutMailOf(db, ops, service, []) : { changed: false, error: null };
		if (service.status === 'active') return reopenMailOf(db, ops, service);

		return { changed: false, error: null };
	});
}

/** Every pending mail step (retryMailOf), for hooks.server.ts to run every ten minutes. */
export async function retryMail(db: Db, ops: ServerOps): Promise<number> {
	if (!ops.mailEnabled()) return 0;
	const rows = await db.select({ id: services.id }).from(services).where(isNotNull(services.mailSuspension));
	let changed = 0;
	for (const { id } of rows) if ((await retryMailOf(db, ops, id)).changed) changed++;

	return changed;
}
