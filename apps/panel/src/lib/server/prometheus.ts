import { PROMETHEUS_URL } from '$app/env/private';

export const metricsEnabled = () => PROMETHEUS_URL !== '';

export type Vector = { metric: Record<string, string>; value: [number, string] }[];

async function instant(query: string): Promise<Vector> {
	if (!PROMETHEUS_URL) return [];
	try {
		const url = `${PROMETHEUS_URL.replace(/\/$/, '')}/api/v1/query?query=${encodeURIComponent(query)}`;
		const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
		if (!res.ok) return [];
		const body = (await res.json()) as { data?: { result?: Vector } };
		return body.data?.result ?? [];
	} catch {
		return [];
	}
}

/** Calls fn with each sample's number and the value from `into` keyed by the sample's label; samples without one are skipped. */
function each<K, T>(vector: Vector, label: string, key: (raw: string) => K, into: Map<K, T>, fn: (item: T, n: number) => void) {
	for (const r of vector) {
		const item = into.get(key(r.metric[label] ?? ''));
		const n = Number(r.value[1]);
		if (item && Number.isFinite(n)) fn(item, n);
	}
}

export interface ProbeHealth {
	up: boolean | null;
	uptime30d: number | null;
	latencyMs: number | null;
	sslDays: number | null;
}

/**
 * Health per service id. Only ids passed in are queried, so a client never sees another customer's targets.
 */
export async function probeHealth(serviceIds: number[]): Promise<Map<number, ProbeHealth>> {
	const out = new Map<number, ProbeHealth>();
	for (const id of serviceIds) out.set(id, { up: null, uptime30d: null, latencyMs: null, sslDays: null });
	if (!serviceIds.length || !metricsEnabled()) return out;
	const sel = `{service_id=~"${serviceIds.map(Number).join('|')}"}`;
	const [up, uptime, latency, ssl] = await Promise.all([
		instant(`max by (service_id) (probe_success${sel})`),
		instant(`avg by (service_id) (avg_over_time(probe_success${sel}[30d]))`),
		instant(`max by (service_id) (probe_duration_seconds${sel})`),
		instant(`min by (service_id) ((probe_ssl_earliest_cert_expiry${sel} - time()) / 86400)`)
	]);
	each(up, 'service_id', Number, out, (h, n) => (h.up = n === 1));
	each(uptime, 'service_id', Number, out, (h, n) => (h.uptime30d = n * 100));
	each(latency, 'service_id', Number, out, (h, n) => (h.latencyMs = Math.round(n * 1000)));
	each(ssl, 'service_id', Number, out, (h, n) => (h.sslDays = Math.floor(n)));
	return out;
}

/** How a website answers, for /api/v1: the HTTP probe alone (a TLS handshake answers even when the site errors). */
export interface ServiceHealth {
	up: boolean | null;
	uptimePercent: number | null;
	/** Days the uptime covers: 30 at most, fewer for a service probed for less. */
	uptimeDays: number | null;
	sslDays: number | null;
}

export async function serviceHealth(serviceIds: number[], query: (q: string) => Promise<Vector> = instant, now = Date.now()): Promise<Map<number, ServiceHealth>> {
	const out = new Map<number, ServiceHealth>(serviceIds.map((id) => [id, { up: null, uptimePercent: null, uptimeDays: null, sslDays: null }]));
	if (!serviceIds.length) return out;
	const ids = serviceIds.map(Number).join('|');
	const http = `{service_id=~"${ids}",probe_module="http_2xx"}`;
	const [up, uptime, since, ssl] = await Promise.all([
		query(`max by (service_id) (probe_success${http})`),
		query(`avg by (service_id) (avg_over_time(probe_success${http}[30d]))`),
		query(`min by (service_id) (min_over_time(timestamp(probe_success${http})[30d:1h]))`),
		query(`min by (service_id) ((probe_ssl_earliest_cert_expiry{service_id=~"${ids}"} - time()) / 86400)`)
	]);
	each(up, 'service_id', Number, out, (h, n) => (h.up = n === 1));
	each(uptime, 'service_id', Number, out, (h, n) => (h.uptimePercent = Math.round(n * 10000) / 100));
	each(since, 'service_id', Number, out, (h, n) => (h.uptimeDays = Math.min(30, Math.max(1, Math.ceil((now / 1000 - n) / 86400)))));
	each(ssl, 'service_id', Number, out, (h, n) => (h.sslDays = Math.floor(n)));
	return out;
}

export interface SiteUsage {
	diskBytes: number | null;
	/** Null when the site is not backed up (only WordPress sites are); lastAt null when it is but has no successful backup yet. */
	backup: { lastAt: Date | null } | null;
}

/** A CloudPanel site label as the exporters write it: a lower-case domain name and nothing a regex could read otherwise. */
const SITE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;

/** The disk figure is measured daily; older than this it is not passed on as current. */
const DISK_FRESH_SECONDS = 48 * 3600;

/**
 * Disk taken by each CloudPanel site's files (servero_site_disk_bytes, measured daily, only sites CloudPanel registered) and its
 * newest successful backup (servero_backup_last_success_timestamp_seconds, WordPress sites; 0 means none yet), by site. A backup
 * series counts only when its site and user match a registered site's, so a directory a customer names after another site never
 * speaks for it.
 */
export async function siteUsage(sites: string[], query: (q: string) => Promise<Vector> = instant): Promise<Map<string, SiteUsage>> {
	const wanted = [...new Set(sites.map((site) => site.toLowerCase()).filter((site) => SITE.test(site)))];
	const out = new Map<string, SiteUsage>(wanted.map((site) => [site, { diskBytes: null, backup: null }]));
	if (!wanted.length) return out;
	const sel = `{site=~"${wanted.map((site) => site.replaceAll('.', '\\\\.')).join('|')}"}`;
	const [disk, backup] = await Promise.all([
		query(`max by (site) (servero_site_disk_bytes${sel}) and on () ((time() - max(servero_site_disk_metrics_generated_timestamp_seconds)) < ${DISK_FRESH_SECONDS})`),
		query(`max by (site) (servero_backup_last_success_timestamp_seconds${sel} and on (site, user) servero_site_disk_bytes${sel})`)
	]);
	const site = (raw: string) => raw;
	each(disk, 'site', site, out, (s, n) => (s.diskBytes = n >= 0 ? Math.round(n) : null));
	each(backup, 'site', site, out, (s, n) => (s.backup = { lastAt: n > 0 ? new Date(n * 1000) : null }));
	return out;
}
