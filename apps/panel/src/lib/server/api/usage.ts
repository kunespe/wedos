import { WEB_KINDS } from '../../constants.ts';
import { mailcowSnapshot, mailcowStatus } from '../mailcow.ts';
import { serviceHealth, siteUsage, type ServiceHealth, type SiteUsage } from '../prometheus.ts';

/** A mail domain's mailboxes in Mailcow that receive mail (open, or login disallowed for a suspension): how many, their quotas and use summed, and how many are at 90 % of their own quota. */
export interface MailTotals {
	mailboxes: number;
	quota_bytes: number;
	used_bytes: number;
	full: number;
}

/** What /api/v1 tells about how a service runs: each part null when its source is off, slow, failed or has nothing for it. */
export interface ServiceUsage {
	up: boolean | null;
	uptime_percent: number | null;
	uptime_days: number | null;
	ssl_days: number | null;
	disk_bytes: number | null;
	backup: { last_at: string | null } | null;
	mail: MailTotals | null;
}

/** The service fields usage depends on. */
export interface UsageRow {
	id: number;
	kind: string;
	status: string;
	domain: string;
	cloudpanelSite: string | null;
}

export interface UsageSources {
	health(ids: number[]): Promise<Map<number, ServiceHealth>>;
	sites(sites: string[]): Promise<Map<string, SiteUsage>>;
	mail(): Promise<Map<string, MailTotals> | null>;
}

/** Each source has this long; Fakturor allows 15 s for a whole page. */
export const SOURCE_BUDGET_MS = 4000;
const HOSTING = new Set<string>(WEB_KINDS);
/** Statuses whose probes say something about the service now. */
const PROBED = new Set(['active', 'suspended']);

const MAIL_TTL_MS = 5 * 60 * 1000;
const MAIL_FAILURE_TTL_MS = 60 * 1000;
let mailCache: { until: number; totals: Map<string, MailTotals> | null } | null = null;
let mailReading: Promise<Map<string, MailTotals> | null> | null = null;

async function readMail(): Promise<Map<string, MailTotals> | null> {
	const snapshot = await mailcowSnapshot();
	const totals = new Map<string, MailTotals>();
	for (const mailbox of snapshot.mailboxes) {
		// A suspended service's mailboxes still receive mail (state 2), so they count, and can still fill up.
		if (mailbox.state === 0) continue;
		const domain = mailbox.domain.toLowerCase();
		const total = totals.get(domain) ?? { mailboxes: 0, quota_bytes: 0, used_bytes: 0, full: 0 };
		total.mailboxes++;
		total.quota_bytes += mailbox.quotaBytes;
		total.used_bytes += mailbox.usedBytes;
		if (mailbox.quotaBytes > 0 && mailbox.usedBytes >= mailbox.quotaBytes * 0.9) total.full++;
		totals.set(domain, total);
	}
	return totals;
}

/** Mailcow's domains with their active mailboxes summed; one read at a time, kept five minutes (a failure one minute). */
async function mailTotals(): Promise<Map<string, MailTotals> | null> {
	if (!mailcowStatus().configured) return null;
	if (mailCache && Date.now() < mailCache.until) return mailCache.totals;
	mailReading ??= readMail()
		.then((totals) => ((mailCache = { until: Date.now() + MAIL_TTL_MS, totals }), totals))
		.catch(() => ((mailCache = { until: Date.now() + MAIL_FAILURE_TTL_MS, totals: null }), null))
		.finally(() => (mailReading = null));
	return mailReading;
}

export const liveSources: UsageSources = { health: (ids) => serviceHealth(ids), sites: (sites) => siteUsage(sites), mail: mailTotals };

/** A source that fails or takes longer than its budget gives nothing; the API answer never fails or waits for it. */
async function within<T>(read: () => Promise<T>, budgetMs: number): Promise<T | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), budgetMs)));
	try {
		return await Promise.race([read().catch(() => null), late]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Usage of each service by id. Probes by service id for a running or suspended service; files and backup by its CloudPanel site
 * (the domain when it has none) and mail by its domain, only for a website that is not cancelled.
 */
export async function usageOf(rows: UsageRow[], sources: UsageSources = liveSources, budgetMs = SOURCE_BUDGET_MS): Promise<Map<number, ServiceUsage>> {
	const hosting = (row: UsageRow) => HOSTING.has(row.kind) && row.status !== 'cancelled';
	const siteOf = (row: UsageRow) => (row.cloudpanelSite || row.domain).toLowerCase();
	const probed = rows.filter((row) => PROBED.has(row.status));
	const sites = rows.filter(hosting).map(siteOf).filter(Boolean);
	const [health, siteRows, mail] = await Promise.all([
		probed.length ? within(() => sources.health(probed.map((row) => row.id)), budgetMs) : null,
		sites.length ? within(() => sources.sites(sites), budgetMs) : null,
		rows.some(hosting) ? within(() => sources.mail(), budgetMs) : null
	]);
	const out = new Map<number, ServiceUsage>();
	for (const row of rows) {
		const probe = PROBED.has(row.status) ? health?.get(row.id) : undefined;
		const site = hosting(row) ? siteRows?.get(siteOf(row)) : undefined;
		const domain = row.domain.toLowerCase();
		out.set(row.id, {
			up: probe?.up ?? null,
			uptime_percent: probe?.uptimePercent ?? null,
			uptime_days: probe?.uptimePercent == null ? null : (probe.uptimeDays ?? null),
			ssl_days: probe?.sslDays ?? null,
			disk_bytes: site?.diskBytes ?? null,
			backup: site?.backup ? { last_at: site.backup.lastAt?.toISOString() ?? null } : null,
			mail: (hosting(row) && domain && mail?.get(domain)) || null
		});
	}
	return out;
}
