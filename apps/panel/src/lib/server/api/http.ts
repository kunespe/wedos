import type { RequestEvent } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { ApiScope } from '../../constants.ts';
import { audit } from '../audit';
import { db } from '../db';
import { nodes, services, type apiTokens, type SuspensionNotice } from '../db/schema';
import { refreshProbes } from '../probes';
import { rateLimiter } from '../public-api';
import { ServiceStateError, type StateChange } from '../service-state';
import { ApiAuthError, authenticate } from './tokens';
import { usageOf, type ServiceUsage } from './usage';

type Token = typeof apiTokens.$inferSelect;

/** Requests per address and minute, behind nginx's own limit; writes reload nginx on the node, so they have their own. */
const overLimit = rateLimiter(120, 60_000);
const overWriteLimit = rateLimiter(30, 60_000);
/** A refused live token is audited at most once a minute, so a misconfigured caller cannot flood the history. */
const refusalNoted = rateLimiter(1, 60_000);

const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };

export const apiJson = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers });

export const apiError = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) =>
	apiJson({ error: { code, message, ...extra } }, status);

const STATE_STATUS: Record<ServiceStateError['code'], number> = {
	not_found: 404,
	manual_hold: 409,
	not_active: 409,
	other_reason: 409,
	broker_refused: 409,
	broker_unavailable: 503
};

/**
 * Runs a /api/v1 handler for a token that may do `scope`: no session or layout guards these routes, so each one passes here.
 * Errors come back as JSON with a code; nothing is cached. A live token refused for its address or scope, and a refused state
 * change, leave a record in Historie.
 */
export async function api(event: RequestEvent, scope: ApiScope, handler: (token: Token) => Promise<Response>): Promise<Response> {
	const address = event.getClientAddress();
	if (overLimit(address)) return apiError(429, 'rate_limited', 'Příliš mnoho požadavků, zkuste to za minutu.');
	let token: Token | null = null;
	try {
		token = await authenticate(db, event.request.headers.get('authorization'), address, scope);
		if (scope === 'services:write' && overWriteLimit(`token:${token.id}`)) return apiError(429, 'rate_limited', 'Příliš mnoho změn služeb, zkuste to za minutu.');

		return await handler(token);
	} catch (e) {
		if (e instanceof ApiAuthError) {
			if (e.tokenId !== null && !refusalNoted(`token:${e.tokenId}`)) await audit(event, 'api_token_refused', `token #${e.tokenId}`, e.message);
			return apiError(e.status, e.code, e.message);
		}
		if (e instanceof ServiceStateError) {
			if (token) await auditApi(event, token, 'api_service_refused', `služba ${event.params.id ?? ''}`, `${e.code}: ${e.message}`);
			return apiError(STATE_STATUS[e.code], e.code, e.message);
		}
		if (e instanceof z.ZodError) return apiError(422, 'invalid', 'Neplatný požadavek.', { issues: e.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })) });
		throw e;
	}
}

/** Records what a token did; the actor is the integration, named first in the details. */
export const auditApi = (event: RequestEvent, token: Token, action: string, subject: string, details = '') =>
	audit(event, action, subject, `token ${token.name} (#${token.id})${details ? `: ${details}` : ''}`);

/** Paging of a list: ?page=1&per_page=100 (at most 200). */
export function paging(url: URL): { page: number; perPage: number; offset: number } {
	const page = Math.max(1, Math.min(10_000, Number.parseInt(url.searchParams.get('page') ?? '1', 10) || 1));
	const perPage = Math.max(1, Math.min(200, Number.parseInt(url.searchParams.get('per_page') ?? '100', 10) || 100));

	return { page, perPage, offset: (page - 1) * perPage };
}

/** Where a pay link in a notice may lead: Fakturor's public document pages only, so a notice cannot send visitors elsewhere. */
const PAY_URL_HOSTS = ['fakturor.cz', 'www.fakturor.cz'];

/** Control and bidirectional characters out, lines joined: the notice ends up on a page the root broker writes. */
const plainLine = (max: number) =>
	z
		.string()
		.transform((text) => text.replace(/[\p{Cc}‎‏‪-‮⁦-⁩]+/gu, ' ').replace(/\s+/g, ' ').trim())
		.pipe(z.string().min(1, 'Nesmí být prázdné.').max(max, `Nejvýše ${max} znaků.`));

/** A billing suspension's notice: the message, the invoice number and Fakturor's page to pay it. */
export const noticeSchema = z.object({
	message: plainLine(500),
	invoice: z
		.string()
		.trim()
		.regex(/^[A-Za-z0-9/._-]{1,60}$/, 'Číslo faktury smí mít jen písmena, číslice a znaky / . _ -.')
		.optional(),
	pay_url: z
		.string()
		.trim()
		.max(300)
		.transform((text, context) => {
			const parsed = URL.canParse(text) ? new URL(text) : null;
			if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password || !PAY_URL_HOSTS.includes(parsed.hostname)) {
				context.addIssue({ code: 'custom', message: `Odkaz na platbu musí vést na https://${PAY_URL_HOSTS[0]}.` });
				return z.NEVER;
			}
			return parsed.toString();
		})
		.optional()
});

/** A service as the API shows it, with the node it runs on and how it runs (usageOf). */
export function serviceJson(service: typeof services.$inferSelect, node: { id: number; name: string; host: string } | null, usage: ServiceUsage | null = null) {
	return {
		id: service.id,
		customer_id: service.customerId,
		kind: service.kind,
		label: service.label,
		domain: service.domain,
		node: node ? { id: node.id, name: node.name, host: node.host } : null,
		status: service.status,
		period: service.period,
		price_monthly: service.priceMonthly,
		cloudpanel_site: service.cloudpanelSite,
		fakturor_subscription_id: service.fakturorSubscriptionId,
		expires_at: service.expiresAt,
		manual_hold: service.manualHold,
		suspended_reason: service.suspendedReason,
		suspended_at: service.suspendedAt?.toISOString() ?? null,
		suspension_notice: service.suspensionNotice satisfies SuspensionNotice | null,
		usage,
		updated_at: service.updatedAt.toISOString()
	};
}

/** Services as the API lists them: each with its node and usage (the sources are read once for all of them). */
export async function servicesJson(rows: (typeof services.$inferSelect)[]) {
	const [byId, usage] = await Promise.all([nodesById(), usageOf(rows)]);

	return rows.map((service) => serviceJson(service, service.nodeId ? (byId.get(service.nodeId) ?? null) : null, usage.get(service.id) ?? null));
}

/** The nodes by id, for serviceJson (a handful of rows). */
export async function nodesById(): Promise<Map<number, { id: number; name: string; host: string }>> {
	const rows = await db.select({ id: nodes.id, name: nodes.name, host: nodes.host }).from(nodes);

	return new Map(rows.map((node) => [node.id, node]));
}

/**
 * The answer to a suspend or resume: audited and probes refreshed when something changed; the service itself only for a token that
 * may read services.
 */
export async function stateResponse(event: RequestEvent, token: Token, result: StateChange, action: string, details: string): Promise<Response> {
	if (result.changed || result.noticeChanged || result.mailChanged || result.mailError) {
		const server = result.applied || result.mailChanged ? '' : ', na serveru beze změny';
		const mail = result.mailChanged ? ', schránky domény změněny' : result.mailError ? ', schránky se zkusí znovu' : '';
		await auditApi(event, token, action, `služba ${result.serviceId}`, `${details}${server}${mail}`);
		refreshProbes();
	}
	const body: Record<string, unknown> = {
		status: result.status,
		reason: result.reason,
		applied: result.applied,
		changed: result.changed,
		notice_changed: result.noticeChanged,
		mail: { changed: result.mailChanged, error: result.mailError }
	};
	if (token.scopes.includes('services:read')) {
		const [service] = await db.select().from(services).where(eq(services.id, result.serviceId));
		// Without usage: a write answers as soon as the server changed, and Fakturor reads usage from the next sync.
		body.data = serviceJson(service, service.nodeId ? ((await nodesById()).get(service.nodeId) ?? null) : null);
	}

	return apiJson(body);
}
