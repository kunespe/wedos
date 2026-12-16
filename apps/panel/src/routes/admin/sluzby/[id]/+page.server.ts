import { error, fail } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { audit } from '#lib/server/audit.ts';
import { brokerEnabled } from '#lib/server/broker.ts';
import { billedByFakturor, fakturorEnabled } from '#lib/server/fakturor.ts';
import { serverOps } from '#lib/server/server-ops.ts';
import { allPlans } from '#lib/server/catalog.ts';
import { db } from '#lib/server/db/index.ts';
import { customers, nodes, orders, paymentRequests, services } from '#lib/server/db/schema.ts';
import { checkbox, optionalDate, optionalInt, parseForm } from '#lib/server/forms.ts';
import { requireAdmin } from '#lib/server/guards.ts';
import { paymentRows } from '#lib/server/payment-ops.ts';
import { createRenewalRequest, PaymentError } from '#lib/server/payments.ts';
import { notifyServiceActive } from '#lib/server/notify-service.ts';
import { probeHealth } from '#lib/server/prometheus.ts';
import { refreshProbes } from '#lib/server/probes.ts';
import { mailDomainOf, resumeService, retryMailOf, ServiceStateError, suspendService } from '#lib/server/service-state.ts';
import { clientInfoSchema } from '#lib/client-info.ts';
import { SERVICE_STATUSES } from '#lib/constants.ts';
import type { Actions, PageServerLoad } from './$types';

async function getService(id: number) {
	const [s] = await db.select().from(services).where(eq(services.id, id));
	if (!s) error(404, 'Služba neexistuje.');
	return s;
}

export const load: PageServerLoad = async (event) => {
	requireAdmin(event);
	const service = await getService(Number(event.params.id));
	const [[customer], plans, nodeRows, health, [order], payments] = await Promise.all([
		db.select().from(customers).where(eq(customers.id, service.customerId)),
		allPlans(),
		db.select({ id: nodes.id, name: nodes.name, host: nodes.host, local: nodes.local }).from(nodes),
		probeHealth([service.id]),
		service.orderId ? db.select({ id: orders.id, createdAt: orders.createdAt }).from(orders).where(eq(orders.id, service.orderId)) : [undefined],
		paymentRows(eq(paymentRequests.serviceId, service.id)).limit(20)
	]);
	// The domain whose mailboxes a suspension shuts (null: mail is left alone), for the confirmation.
	const mailDomain = await mailDomainOf(db, serverOps, service);

	return { service, customer, plans, nodes: nodeRows, health: health.get(service.id)!, order, payments, brokerEnabled: brokerEnabled(), mailDomain, fakturorBills: billedByFakturor(service),
		// Linked, but Fakturor's plan does not renew it (missing or stopped): the panel's own requests go on.
		fakturorIdle: fakturorEnabled() && service.fakturorSubscriptionId != null && !service.fakturorRenews
	};
};

const serviceSchema = z.object({
	label: z.string().trim().min(2, 'Vyplňte název.').max(160),
	planCode: z.string().trim().max(40).transform((v) => v || null),
	domain: z
		.string()
		.trim()
		.toLowerCase()
		.regex(/^((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,})?$/, 'Neplatná doména.'),
	status: z.enum(SERVICE_STATUSES),
	period: z.enum(['month', 'year']),
	priceMonthly: optionalInt,
	nodeId: optionalInt,
	cloudpanelSite: z.string().trim().toLowerCase().max(253),
	fakturorSubscriptionId: optionalInt,
	expiresAt: optionalDate,
	manualHold: checkbox,
	monitored: checkbox,
	note: z.string().trim().max(4000).transform((v) => v || null)
});

export const actions: Actions = {
	renew: async (event) => {
		const admin = requireAdmin(event);
		const service = await getService(Number(event.params.id));
		try {
			const { id, vs } = await createRenewalRequest(db, service.id, admin.id);
			await audit(event, 'payment_create', `výzva ${vs}`, `služba ${service.id}`);
			return { message: `Výzva ${vs} vystavena.`, paymentId: id };
		} catch (e) {
			if (e instanceof PaymentError) return fail(400, { error: e.message });
			throw e;
		}
	},
	update: async (event) => {
		requireAdmin(event);
		const service = await getService(Number(event.params.id));
		const form = await event.request.formData();
		const { data, errors } = parseForm(serviceSchema, form);
		if (!data) return fail(400, { errors });
		// The status the page was loaded with: unchanged, it is not written, so a suspension Fakturor made meanwhile stays.
		const { status, ...fields } = data;
		const statusChanged = status !== String(form.get('loadedStatus') ?? service.status) && status !== service.status;
		if (data.fakturorSubscriptionId) {
			const [taken] = await db.select({ id: services.id }).from(services).where(eq(services.fakturorSubscriptionId, data.fakturorSubscriptionId));
			if (taken && taken.id !== service.id) return fail(400, { errors: { fakturorSubscriptionId: `Předplatné už má služba #${taken.id}.` } });
		}
		if (statusChanged && (status === 'suspended' || service.status === 'suspended')) {
			// Into or out of a suspension only through its rules, so the server, the reason and the notice follow.
			try {
				if (status === 'suspended') await suspendService(db, serverOps, service.id, 'manual', { message: 'Služba je dočasně pozastavená.' });
				// Cancelling a suspended service keeps its mailboxes shut; only a return to running opens them.
				else await resumeService(db, serverOps, service.id, 'admin', { reopenMail: status !== 'cancelled' });
			} catch (e) {
				if (e instanceof ServiceStateError) return fail(400, { error: e.message });
				throw e;
			}
		}
		// Out of a suspension the record takes the chosen status (running, or cancelled); into one, the rules already set it.
		const write = statusChanged && status !== 'suspended' ? { ...fields, status } : fields;
		await db.update(services).set(write).where(eq(services.id, service.id));
		const changed = Object.entries({ ...fields, ...(statusChanged ? { status } : {}) })
			.filter(([k, v]) => String(service[k as keyof typeof service] ?? '') !== String(v ?? ''))
			.map(([k]) => k);
		await audit(event, 'service_update', `služba ${service.id}`, changed.join(', '));
		refreshProbes();
		// First activation: the customer learns their service is live (manual provisioning is done).
		if (service.status === 'pending' && statusChanged && status === 'active') {
			const sent = await notifyServiceActive(service.id);
			return { message: sent ? 'Služba běží. Zákazník dostal e-mail s detaily.' : 'Služba běží. E-mail zákazníkovi se neodeslal (SMTP není nastavené), dejte mu vědět sami.' };
		}
		return { message: 'Služba uložena.' };
	},
	webState: async (event) => {
		requireAdmin(event);
		const service = await getService(Number(event.params.id));
		const form = await event.request.formData();
		const suspend = form.get('suspend') === '1';
		const reason = form.get('reason') === 'abuse' ? 'abuse' : 'manual';
		if (!service.cloudpanelSite) return fail(400, { error: 'Služba nemá přiřazený web v CloudPanelu.' });
		let result;
		try {
			// The team's own suspension: only a person lifts it, a billing resume from Fakturor does not.
			result = suspend
				? await suspendService(db, serverOps, service.id, reason, { message: 'Služba je dočasně pozastavená.' })
				: await resumeService(db, serverOps, service.id, 'admin');
		} catch (e) {
			if (e instanceof ServiceStateError) return fail(400, { error: e.message });
			throw e;
		}
		await audit(event, suspend ? 'web_suspend' : 'web_resume', service.cloudpanelSite, `služba ${service.id}${suspend ? `, ${reason}` : ''}`);
		refreshProbes();
		const mail = result.mailError ? ` ${result.mailError}` : result.mailChanged ? (suspend ? ' Přihlášení do schránek domény je zakázané, pošta dál chodí.' : ' Schránky domény jsou zase otevřené.') : '';
		if (suspend) return { message: (result.applied ? 'Web pozastaven, návštěvníci vidí chybu 503.' : 'Služba je vedená jako pozastavená; web už pozastavený byl.') + mail };
		return { message: 'Web znovu běží.' + mail };
	},
	mailRetry: async (event) => {
		requireAdmin(event);
		const service = await getService(Number(event.params.id));
		const result = await retryMailOf(db, serverOps, service.id);
		await audit(event, 'mail_retry', `služba ${service.id}`, result.error ? 'nepovedlo se' : result.changed ? 'schránky změněny' : 'beze změny');
		if (result.error) return fail(400, { error: result.error });
		return { message: result.changed ? 'Schránky jsou ve stavu, který služba potřebuje.' : 'Schránky byly v pořádku.' };
	},
	clientInfo: async (event) => {
		requireAdmin(event);
		const service = await getService(Number(event.params.id));
		const form = await event.request.formData();
		const labels = form.getAll('infoLabel').map(String);
		const values = form.getAll('infoValue').map(String);
		const parsed = clientInfoSchema.safeParse(labels.map((label, i) => ({ label, value: values[i] ?? '' })));
		if (!parsed.success) return fail(400, { error: parsed.error.issues[0]?.message ?? 'Neplatné údaje.' });
		await db.update(services).set({ clientInfo: parsed.data.length ? parsed.data : null }).where(eq(services.id, service.id));
		await audit(event, 'service_client_info', `služba ${service.id}`, parsed.data.map((r) => r.label).join(', '));
		return { message: 'Přístupové údaje pro zákazníka uloženy.' };
	}
};
