import { expect, test } from '@playwright/test';
import { loginAdmin } from './helpers';

// Fakturor's side of the panel: a token made in Administrace → Integrace reads services and suspends one for billing.
test('an integration token reads services and suspends and resumes one for billing, within its scope and address', async ({ page, request }) => {
	await loginAdmin(page);
	await page.goto('/admin/integrace');
	await page.getByLabel('Integrace').fill('Fakturor');
	await page.getByLabel('Adresy, ze kterých volá').fill('127.0.0.1, ::1');
	await page.getByRole('button', { name: 'Vytvořit token' }).click();
	const token = (await page.locator('code').first().textContent())?.trim() ?? '';
	expect(token).toMatch(/^srv_/);
	const auth = { Authorization: `Bearer ${token}` };

	expect((await request.get('/api/v1/services')).status()).toBe(401);
	const list = await request.get('/api/v1/services', { headers: auth });
	expect(list.status()).toBe(200);
	expect(list.headers()['cache-control']).toBe('no-store');
	const site = ((await list.json()).data as { id: number; cloudpanel_site: string; usage: unknown }[]).find((s) => s.cloudpanel_site === 'centrumarete.cz');
	expect(site).toBeTruthy();
	// Without Prometheus and Mailcow every part of the usage is unknown, and the list still answers.
	expect(site!.usage).toEqual({ up: null, uptime_percent: null, uptime_days: null, ssl_days: null, disk_bytes: null, backup: null, mail: null });

	const notice = { reason: 'billing', message: 'Faktura FA-2027-0042 není uhrazená.', invoice: 'FA-2027-0042', pay_url: 'https://fakturor.cz/d/abc' };
	const suspended = await request.post(`/api/v1/services/${site!.id}/suspend`, { headers: auth, data: notice });
	expect(suspended.status()).toBe(200);
	expect(await suspended.json()).toMatchObject({ applied: true, changed: true, data: { status: 'suspended', suspended_reason: 'billing' } });
	expect((await request.post(`/api/v1/services/${site!.id}/suspend`, { headers: auth, data: { ...notice, reason: 'manual' } })).status()).toBe(422);
	// A notice may only send visitors to Fakturor.
	expect((await request.post(`/api/v1/services/${site!.id}/suspend`, { headers: auth, data: { ...notice, pay_url: 'https://evil.example/pay' } })).status()).toBe(422);

	const resumed = await request.post(`/api/v1/services/${site!.id}/resume`, { headers: auth, data: { reason: 'billing' } });
	expect(await resumed.json()).toMatchObject({ changed: true, data: { status: 'active', suspended_reason: null } });

	// Revoked, the token does nothing.
	await page.reload();
	await page.getByRole('button', { name: 'Zrušit token Fakturor' }).click();
	await page.getByRole('button', { name: 'Zrušit token' }).click();
	await expect(page.getByText('Token zrušen')).toBeVisible();
	expect((await request.get('/api/v1/services', { headers: auth })).status()).toBe(401);
});
