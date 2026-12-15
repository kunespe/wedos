import { describe, expect, it, vi } from 'vitest';
import { serviceHealth, siteUsage, type Vector } from '../prometheus.ts';
import { usageOf, type UsageRow, type UsageSources } from './usage.ts';

const row = (id: number, over: Partial<UsageRow> = {}): UsageRow => ({ id, kind: 'wp', status: 'active', domain: 'jana.cz', cloudpanelSite: null, ...over });
const mailOf = { mailboxes: 3, quota_bytes: 3 * 1073741824, used_bytes: 812_000_000, full: 1 };
const sources = (over: Partial<UsageSources> = {}): UsageSources => ({
	health: async (ids) => new Map(ids.map((id) => [id, { up: id === 1, uptimePercent: 99.95, uptimeDays: 30, sslDays: 41 }])),
	sites: async (sites) => new Map(sites.map((site) => [site, { diskBytes: site === 'www.jana.cz' ? 7 : 1_250_000_000, backup: { lastAt: new Date('2027-06-09T02:10:00Z') } }])),
	mail: async () => new Map([['jana.cz', mailOf]]),
	...over
});

describe('usage of hosted services for /api/v1', () => {
	it('puts health, the site and the mail domain together per service', async () => {
		const usage = await usageOf([row(1, { domain: 'Jana.cz' })], sources());

		expect(usage.get(1)).toEqual({
			up: true, uptime_percent: 99.95, uptime_days: 30, ssl_days: 41, disk_bytes: 1_250_000_000,
			backup: { last_at: '2027-06-09T02:10:00.000Z' }, mail: mailOf
		});
	});

	it('reads the site by its CloudPanel name, and gives files and mail only to a website that is not cancelled', async () => {
		const usage = await usageOf([
			row(1, { cloudpanelSite: 'www.jana.cz' }),
			row(2, { kind: 'management' }),
			row(3, { status: 'cancelled' }),
			row(4, { kind: 'vps', domain: '' })
		], sources());

		expect(usage.get(1)?.disk_bytes).toBe(7);
		expect(usage.get(2)).toMatchObject({ up: false, disk_bytes: null, backup: null, mail: null });
		expect(usage.get(3)).toEqual({ up: null, uptime_percent: null, uptime_days: null, ssl_days: null, disk_bytes: null, backup: null, mail: null });
		expect(usage.get(4)).toMatchObject({ disk_bytes: null, mail: null });
	});

	it('leaves out a source that fails or is slow instead of failing or holding the answer', async () => {
		const usage = await usageOf([row(1)], sources({
			health: async () => { throw new Error('prometheus down'); },
			mail: () => new Promise(() => {})
		}), 20);

		expect(usage.get(1)).toEqual({ up: null, uptime_percent: null, uptime_days: null, ssl_days: null, disk_bytes: 1_250_000_000, backup: { last_at: '2027-06-09T02:10:00.000Z' }, mail: null });
	});
});

const sample = (labels: Record<string, string>, value: string): Vector[number] => ({ metric: labels, value: [0, value] });

describe('site usage from Prometheus', () => {
	it('asks only for real site names, escaped, binds a backup to the registered owner and tells a missing backup from none', async () => {
		const query = vi.fn(async (q: string) => q.startsWith('max by (site) (servero_site_disk_bytes')
			? [sample({ site: 'jana.cz' }, '52428800')]
			: [sample({ site: 'jana.cz' }, '0'), sample({ site: 'petr.cz' }, '1812000000')]);

		const sites = await siteUsage(['jana.cz', 'PETR.cz', 'x"}|evil', ''], query);

		expect(query).toHaveBeenCalledTimes(2);
		for (const [q] of query.mock.calls) expect(q).toContain('{site=~"jana\\\\.cz|petr\\\\.cz"}');
		expect(query.mock.calls[0][0]).toContain('and on () ((time() - max(servero_site_disk_metrics_generated_timestamp_seconds)) < 172800)');
		expect(query.mock.calls[1][0]).toContain('and on (site, user) servero_site_disk_bytes');
		expect(sites.get('jana.cz')).toEqual({ diskBytes: 52428800, backup: { lastAt: null } });
		expect(sites.get('petr.cz')).toEqual({ diskBytes: null, backup: { lastAt: new Date(1812000000 * 1000) } });
		expect(sites.has('x"}|evil')).toBe(false);
	});
});

describe('service health from Prometheus', () => {
	it('reads up and uptime from the HTTP probe only and says how many days the uptime covers', async () => {
		const now = Date.parse('2027-06-10T12:00:00Z');
		const query = vi.fn(async (q: string) => {
			if (q.includes('timestamp(')) return [sample({ service_id: '12' }, String(now / 1000 - 4.2 * 86400))];
			if (q.includes('avg_over_time')) return [sample({ service_id: '12' }, '0.987654')];
			if (q.includes('ssl')) return [sample({ service_id: '12' }, '9.7')];
			return [sample({ service_id: '12' }, '0')];
		});

		const health = await serviceHealth([12], query, now);

		for (const [q] of query.mock.calls.filter(([q]) => q.includes('probe_success'))) expect(q).toContain('probe_module="http_2xx"');
		expect(health.get(12)).toEqual({ up: false, uptimePercent: 98.77, uptimeDays: 5, sslDays: 9 });
	});
});
