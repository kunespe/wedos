import { eq } from 'drizzle-orm';
import type { ServiceStatus, SuspensionReason } from '../constants.ts';
import { SUSPENSION_REASON_LABEL } from '../format.ts';
import { BrokerError, type BrokerNotice } from './broker';
import type { Db } from './db/client';
import { services, type SuspensionNotice } from './db/schema';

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
 * What a suspension or resume did. `applied`: the broker changed the server in this call (false when only the record changed, for a
 * service outside CloudPanel, or when nothing needed doing); `changed`: the state or the reason changed; `noticeChanged`: what
 * visitors are told changed.
 */
export type StateChange = { serviceId: number; status: ServiceStatus; reason: SuspensionReason | null; applied: boolean; changed: boolean; noticeChanged: boolean };

/** What suspending needs of the server (broker.ts serverOps); injected so the rules can be tested without the root broker. */
export type ServerOps = {
	webState(domain: string, suspend: boolean, notice: BrokerNotice | null): Promise<void>;
	heldBySite(domain: string): Promise<boolean>;
};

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
 * Suspends a service for a reason. A billing suspension is refused for a service on manual hold (the panel's flag or the site's
 * exception in the broker) and for a service that is not running; a service already suspended keeps the stronger reason and takes
 * the new notice only for the same reason. A service with a CloudPanel site is suspended by the broker (which refuses apps it
 * cannot stop); other services are suspended in the record only.
 */
export function suspendService(db: Db, ops: ServerOps, serviceId: number, reason: SuspensionReason, notice: SuspensionNotice | null): Promise<StateChange> {
	return serially(async () => {
		const [service] = await db.select().from(services).where(eq(services.id, serviceId));
		if (!service) throw new ServiceStateError('not_found', 'Služba neexistuje.');
		if (reason === 'billing') {
			if (service.status !== 'active' && service.status !== 'suspended') throw new ServiceStateError('not_active', 'Kvůli platbám lze pozastavit jen běžící službu.');
			const held = service.manualHold || (service.cloudpanelSite !== '' && (await ops.heldBySite(service.cloudpanelSite).catch(() => false)));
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

		return { serviceId, status: 'suspended', reason: kept, applied, changed, noticeChanged };
	});
}

/**
 * Resumes a service. A billing resume lifts only a billing suspension (a manual or abuse one stays); an admin lifts any. Resuming a
 * running service changes nothing.
 */
export function resumeService(db: Db, ops: ServerOps, serviceId: number, reason: SuspensionReason | 'admin'): Promise<StateChange> {
	return serially(async () => {
		const [service] = await db.select().from(services).where(eq(services.id, serviceId));
		if (!service) throw new ServiceStateError('not_found', 'Služba neexistuje.');
		if (service.status !== 'suspended') return { serviceId, status: service.status, reason: null, applied: false, changed: false, noticeChanged: false };
		const current = service.suspendedReason ?? 'manual';
		if (reason !== 'admin' && current !== reason) {
			throw new ServiceStateError('other_reason', `Služba je pozastavená z jiného důvodu (${SUSPENSION_REASON_LABEL[current]}) a obnovit ji může jen správce.`);
		}
		const applied = service.cloudpanelSite !== '';
		if (applied) await onServer(ops, service.cloudpanelSite, false, null);
		await db.update(services).set({ status: 'active', suspendedReason: null, suspendedAt: null, suspensionNotice: null }).where(eq(services.id, serviceId));

		return { serviceId, status: 'active', reason: null, applied, changed: true, noticeChanged: service.suspensionNotice !== null };
	});
}
