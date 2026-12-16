import { error } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.ts';
import { services } from '#lib/server/db/schema.ts';
import { documentOfSubscription, fakturorDocumentPdf, fakturorEnabled, FakturorError, ownSubscription } from '#lib/server/fakturor.ts';
import { requireClient } from '#lib/server/guards.ts';
import type { RequestHandler } from './$types';

/**
 * GET /app/faktury/doklad/{id}?sluzba={serviceId}: the PDF of a Fakturor document of the client's own service. The service must be
 * the client's, its subscription one Fakturor made for that very service (its reference, so a link typed by hand to another
 * customer's subscription opens nothing), and the document that subscription's.
 */
export const GET: RequestHandler = async (event) => {
	const user = requireClient(event);
	const [service] = await db
		.select({ subscriptionId: services.fakturorSubscriptionId })
		.from(services)
		.where(and(eq(services.id, Number(event.url.searchParams.get('sluzba')) || 0), eq(services.customerId, user.customerId)));
	const documentId = Number(event.params.id) || 0;
	if (!service?.subscriptionId || !fakturorEnabled()) error(404, 'Doklad nenalezen.');
	const serviceId = Number(event.url.searchParams.get('sluzba')) || 0;
	try {
		const own = await ownSubscription(serviceId, service.subscriptionId);
		if (!own || !(await documentOfSubscription(documentId, own.id))) error(404, 'Doklad nenalezen.');
		const pdf = await fakturorDocumentPdf(documentId);
		const filename = pdf.filename.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || `doklad-${documentId}.pdf`;

		return new Response(pdf.body, {
			headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${filename}"`, 'Cache-Control': 'private, no-store' }
		});
	} catch (e) {
		if (e instanceof FakturorError) error(503, 'Fakturační systém teď doklad nevydal. Zkuste to prosím později.');
		throw e;
	}
};
