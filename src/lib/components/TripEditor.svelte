<script lang="ts">
	import { countryName } from '#lib/data/countries.js';
	import { useI18n } from '#lib/i18n/index.js';
	import type { Trip } from '#lib/types.js';
	import PlaceSearch, { type Place } from './PlaceSearch.svelte';
	import Sheet from './Sheet.svelte';

	let { trip, onsave, onclose }: { trip: Trip; onsave: (patch: Record<string, unknown>) => Promise<unknown>; onclose: () => void } = $props();
	const i18n = useI18n();
	const { t } = i18n;

	// initial values only – the sheet is recreated each time it opens
	const init = () => ({ ...trip });
	const start0 = init();
	let name = $state(start0.name);
	const iso = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
	// a trip without dates starts with a suggestion in the fields, in case they are set now
	let start = $state(start0.start_date || iso(14));
	let end = $state(start0.end_date || iso(21));
	let noDates = $state(!start0.start_date);
	let query = $state(start0.destination);
	let country = $state(start0.country ?? '');
	let place = $state<Place | null>(null);
	let placeTouched = $state(false);
	let saving = $state(false);

	async function save() {
		saving = true;
		const patch: Record<string, unknown> = { op: 'editTrip', name, start: noDates ? '' : start, end: noDates ? '' : end };
		if (placeTouched || country !== (start0.country ?? '')) {
			// a chosen place, else typed text, else (only the country was switched) the country's name
			patch.destination = place
				? [place.name, place.admin1].filter(Boolean).join(', ')
				: placeTouched && query.trim()
					? query.trim()
					: country
						? countryName(country, i18n.locale)
						: '';
			patch.country = country || null;
			patch.lat = place?.lat ?? null;
			patch.lon = place?.lon ?? null;
		}
		await onsave(patch);
		saving = false;
		onclose();
	}
</script>

<Sheet title={t('trip.edit_trip')} {onclose}>
	<div class="field">
		<label for="tname">{t('wizard.name')}</label>
		<input id="tname" bind:value={name} />
	</div>
	<PlaceSearch bind:place bind:country bind:query onchange={() => (placeTouched = true)} />
	{#if !placeTouched && trip.lat != null}
		<p class="tiny muted">📍 {t('trip.edit_place_kept')}</p>
	{/if}
	{#if !noDates}
		<div class="grid-2">
			<div class="field">
				<label for="tstart">{t('wizard.start')}</label>
				<input id="tstart" type="date" bind:value={start} onchange={() => end < start && (end = start)} />
			</div>
			<div class="field">
				<label for="tend">{t('wizard.end')}</label>
				<input id="tend" type="date" bind:value={end} min={start} />
			</div>
		</div>
	{/if}
	<label class="check field"><input type="checkbox" bind:checked={noDates} /> 📅 {t('wizard.undated')}</label>
	{#if noDates}
		<p class="small muted">ℹ️ {t('wizard.undated_hint')}</p>
	{:else if !trip.start_date}
		<p class="small muted">ℹ️ {t('trip.first_dates_hint')}</p>
	{:else}
		<p class="small muted">ℹ️ {t('trip.edit_hint')}</p>
	{/if}

	{#snippet footer()}
		<div class="row between">
			<button class="btn" onclick={onclose}>{t('common.back')}</button>
			<button class="btn primary" onclick={save} disabled={saving || (!noDates && (!start || !end))}>{saving ? t('common.saving') : t('common.save')}</button>
		</div>
	{/snippet}
</Sheet>
