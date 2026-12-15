<script lang="ts">
	import { enhance } from '$app/forms';
	import { keepResult } from '#lib/forms.ts';
	import Button from '#lib/components/Button.svelte';
	import Field from '#lib/components/Field.svelte';
	import FormMessage from '#lib/components/FormMessage.svelte';
	import PageHeader from '#lib/components/PageHeader.svelte';
	import Panel from '#lib/components/Panel.svelte';
	import Pill from '#lib/components/Pill.svelte';
	import SecretValue from '#lib/components/SecretValue.svelte';
	import { ago, dateTime } from '#lib/format.ts';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
	let confirming = $state<number | null>(null);
	let creating = $state(false);
	let createdSection = $state<HTMLElement | null>(null);
	// The new token appears at the top: move there, so it is seen and read out.
	$effect(() => {
		if (created && createdSection) {
			createdSection.scrollIntoView({ block: 'nearest' });
			createdSection.focus();
		}
	});
	const created = $derived(form && 'created' in form ? form.created : null);
	const values = $derived(form && 'values' in form ? form.values : null);
	const scopeLabels: Record<string, string> = {
		'services:read': 'Číst služby',
		'services:write': 'Pozastavit a obnovit služby kvůli platbám',
		'customers:read': 'Číst zákazníky'
	};
	const done = keepResult({ onDone: () => (confirming = null) });
</script>

<PageHeader title="Integrace">
	{#snippet meta()}Tokeny, kterými jiné systémy (Fakturor) volají API panelu na /api/v1. Každý platí jen z uvedených adres a jen na vybraná oprávnění.{/snippet}
</PageHeader>

<FormMessage {form} />

{#if created}
	<section bind:this={createdSection} tabindex="-1" role="status" class="mb-5 rounded-[6px] border border-accent/30 bg-info-bg p-4 outline-none" aria-labelledby="token-title">
		<h2 id="token-title" class="text-sm font-bold">Token pro {created.name}</h2>
		<p class="mt-1 mb-3 text-sm text-muted">Zobrazí se jen teď: vložte ho do integrace. Panel si nechává jen jeho otisk.</p>
		<SecretValue label="Token" value={created.token} />
	</section>
{/if}

<div class="grid gap-5 [&>*]:min-w-0 xl:grid-cols-[1fr_340px]">
	<Panel title="Tokeny" flush>
		{#if data.tokens.length === 0}
			<p class="px-4 py-6 text-sm text-muted">Zatím žádný token.</p>
		{:else}
			<div class="overflow-x-auto">
				<table class="w-full text-sm">
					<thead>
						<tr class="bg-surface-2 text-left text-xs text-muted">
							<th class="h-9 px-4 font-semibold">Integrace</th>
							<th class="h-9 px-4 font-semibold">Oprávnění</th>
							<th class="h-9 px-4 font-semibold">Adresy</th>
							<th class="h-9 px-4 font-semibold">Naposledy</th>
							<th class="relative h-9 px-4 font-semibold"><span class="sr-only">Akce</span></th>
						</tr>
					</thead>
					<tbody>
						{#each data.tokens as t (t.id)}
							<tr class="border-t border-line align-top {t.revokedAt ? 'text-muted' : ''}">
								<td class="px-4 py-2.5">
									<div class="font-semibold">{t.name}</div>
									<div class="text-xs text-muted">vytvořen {dateTime(t.createdAt)}</div>
								</td>
								<td class="px-4 py-2.5 text-xs">{t.scopes.map((s) => scopeLabels[s] ?? s).join(', ')}</td>
								<td class="px-4 py-2.5 font-mono text-xs">{t.ipAllowlist.join(', ')}</td>
								<td class="px-4 py-2.5 text-xs whitespace-nowrap" title={t.lastUsedAt ? dateTime(t.lastUsedAt) : undefined}>
									{t.lastUsedAt ? ago(t.lastUsedAt) : 'Nikdy'}
								</td>
								<td class="px-4 py-2 text-right whitespace-nowrap">
									{#if t.revokedAt}
										<Pill tone="bad">Zrušený</Pill>
									{:else if confirming === t.id}
										<form method="POST" action="?/revoke" use:enhance={done} class="flex flex-wrap items-center justify-end gap-3">
											<input type="hidden" name="id" value={t.id} />
											<span class="text-xs font-semibold text-bad" role="alert">{t.name} přestane fungovat.</span>
											<Button type="submit" variant="danger">Zrušit token</Button>
											<Button variant="ghost" onclick={() => (confirming = null)}>Ponechat</Button>
										</form>
									{:else}
										<Button size="sm" aria-label="Zrušit token {t.name}" onclick={() => (confirming = t.id)}>Zrušit</Button>
									{/if}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
	</Panel>

	<Panel title="Nový token">
		<form
			method="POST"
			action="?/create"
			onsubmit={() => (creating = true)}
			use:enhance={keepResult({ reset: true, onDone: () => (creating = false) })}
			class="flex flex-col gap-3"
		>
			<Field label="Integrace" id="tok-name">
				<input id="tok-name" name="name" class="input" required minlength="2" maxlength="80" autocomplete="off" value={values?.name ?? 'Fakturor'} />
			</Field>
			<Field label="Adresy, ze kterých volá" id="tok-ips" hint="IP adresy nebo rozsahy IPv4, oddělené čárkou nebo řádkem.">
				<textarea id="tok-ips" name="ips" class="input min-h-20 font-mono" required autocomplete="off">{values?.ips ?? ''}</textarea>
			</Field>
			<fieldset class="flex flex-col gap-2">
				<legend class="label">Oprávnění</legend>
				{#each data.scopes as scope (scope)}
					<label class="flex items-center gap-2 text-sm">
						<input type="checkbox" name="scopes" value={scope} checked class="size-4 accent-[var(--accent)]" />
						{scopeLabels[scope] ?? scope}
					</label>
				{/each}
			</fieldset>
			<Button type="submit" variant="primary" disabled={creating}>{creating ? 'Vytvářím…' : 'Vytvořit token'}</Button>
		</form>
	</Panel>
</div>
