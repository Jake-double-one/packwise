import { error } from '@sveltejs/kit';
import { canEditTemplate, householdsFor, parseCollapsed, type AppHousehold, type SessionUser } from './auth';
import { config } from './config';
import { all, get, newId, now, run, tx } from './db';
import { publish } from './realtime';
import {
	asPhase,
	deleteTodoTemplate,
	deleteTripTodo,
	getTodoTemplate,
	getTripTodo,
	insertTodoTemplate,
	insertTripTodo,
	listTodoTemplates,
	listTripTodos,
	updateTodoTemplate,
	updateTripTodo,
	deleteTemplateNode,
	deleteTripItem,
	getTemplateNode,
	getTrip,
	getTripItem,
	insertTemplateNode,
	insertTripItem,
	isTripGuest,
	listBags,
	listPersons,
	listTemplate,
	listTripItems,
	logActivity,
	templateDepth,
	touchTrip,
	updateTemplateNode,
	updateTripItem
} from './repo';
import { sanitizeItemPatch } from './sanitize';
import { baseQty, computeQty, generate, generateTodos, undated, type GenerateInput } from '#lib/generate.js';
import { regionOf } from '#lib/data/countries.js';
import { classifyClimate, seasonOf, tripLength } from '#lib/weather.js';
import { weatherFor } from './weather';
import { translate } from '#lib/i18n/index.js';
import { messagesFor } from './i18n';
import { MAX_GROUP_DEPTH, ancestors } from '#lib/tree.js';
import { NOTE_KINDS, SECTIONS, type NoteKind, type Section, type TemplateNode, type Trip, type TodoTemplate, type TripItem, type TripNote, type TripPhase, type TripSettings, type TripTodo, type WeatherSummary } from '#lib/types.js';
import { DIMENSION_MAP } from '#lib/context.js';
import { COUNTRIES } from '#lib/data/countries.js';

/**
 * Who may open a trip: members of its household – and, with accounts, guests
 * invited to just this trip (role 'guest': full access to the trip, but not to
 * the household's template, travellers or bags).
 */
export function tripAccessFor(user: SessionUser | null, id: string): { trip: Trip; hh: AppHousehold } | null {
	const trip = getTrip(id);
	if (!trip) return null;
	const hh = householdsFor(user).find((h) => h.id === trip.household_id);
	if (hh) return { trip, hh };
	if (config.authMode === 'accounts' && user && isTripGuest(trip.id, user.id)) {
		const host = get<{ id: string; name: string; home_country: string | null; home_place: string | null; home_lat: number | null; home_lon: number | null; collapsed: string }>(
			'SELECT id, name, home_country, home_place, home_lat, home_lon, collapsed FROM households WHERE id = ?',
			trip.household_id
		);
		if (host) return { trip, hh: { ...host, collapsed: parseCollapsed(host.collapsed), role: 'guest' } };
	}
	return null;
}

export function tripAccess(locals: App.Locals, id: string) {
	const access = tripAccessFor(locals.user, id);
	if (!access) error(404, 'trip.not_found');
	return access;
}

// ── Creation ─────────────────────────────────────────────────────────────────

export interface CreateTripInput {
	name: string;
	destination: string;
	country: string | null;
	lat: number | null;
	lon: number | null;
	start: string;
	end: string;
	settings: TripSettings;
	weather: WeatherSummary | null;
	forceInclude: string[];
	forceExclude: string[];
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const validDates = (start: string, end: string) => DATE.test(start) && DATE.test(end) && end >= start;

export function sanitizeCreate(body: Record<string, any>, hh: AppHousehold): CreateTripInput {
	const start = String(body.start ?? '');
	const end = String(body.end ?? '');
	// no dates yet: both empty – quantities per day / night and the weather follow once they are set
	const open = !start && !end;
	if (!open && !validDates(start, end)) error(400, 'trip.err.dates');
	const persons = new Set(listPersons(hh.id).map((p) => p.id));
	const ctx: Record<string, string[]> = {};
	for (const [dim, values] of Object.entries((body.settings?.context ?? {}) as Record<string, unknown>)) {
		const def = DIMENSION_MAP[dim];
		if (!def || !Array.isArray(values)) continue;
		ctx[dim] = values.filter((v): v is string => typeof v === 'string' && def.values.includes(v));
	}
	const w = body.weather;
	const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
	const weather: WeatherSummary | null =
		!open && w && typeof w === 'object'
			? {
					source: w.source === 'forecast' ? 'forecast' : 'climate',
					days: num(w.days),
					avgMax: num(w.avgMax),
					avgMin: num(w.avgMin),
					maxMax: num(w.maxMax),
					minMin: num(w.minMin),
					rainShare: num(w.rainShare),
					precipProb: typeof w.precipProb === 'number' ? w.precipProb : null,
					snowPerDay: num(w.snowPerDay),
					...(w.years ? { years: num(w.years) } : {})
				}
			: null;
	const country = typeof body.country === 'string' && COUNTRIES[body.country.toUpperCase()] ? body.country.toUpperCase() : null;
	const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
	return {
		name: String(body.name ?? '').trim().slice(0, 120) || String(body.destination ?? '').trim() || 'Trip',
		destination: String(body.destination ?? '').trim().slice(0, 200),
		country,
		lat: typeof body.lat === 'number' ? body.lat : null,
		lon: typeof body.lon === 'number' ? body.lon : null,
		start,
		end,
		settings: {
			persons: ids(body.settings?.persons).filter((p) => persons.has(p)),
			context: ctx,
			laundryDays: Math.max(0, Math.min(60, Math.round(Number(body.settings?.laundryDays) || 0))),
			todos: !!body.settings?.todos
		},
		weather,
		forceInclude: ids(body.forceInclude),
		forceExclude: ids(body.forceExclude)
	};
}

export function createTrip(hh: AppHousehold, user: SessionUser | null, input: CreateTripInput, locale: string) {
	const messages = messagesFor(locale);
	const genInput: GenerateInput = {
		nodes: listTemplate(hh.id),
		persons: listPersons(hh.id),
		bags: listBags(hh.id),
		settings: input.settings,
		startDate: input.start,
		endDate: input.end,
		homeCountry: hh.home_country,
		destCountry: input.country,
		weather: input.weather,
		forceInclude: input.forceInclude,
		forceExclude: input.forceExclude,
		locale,
		t: (k, p) => translate(messages, k, p)
	};
	const result = generate(genInput);
	const id = newId(12);
	tx(() => {
		run(
			`INSERT INTO trips (id, household_id, name, destination, country, lat, lon, start_date, end_date, settings, weather, weather_at, warnings, todos_enabled, created_by, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id,
			hh.id,
			input.name,
			input.destination,
			input.country,
			input.lat,
			input.lon,
			input.start,
			input.end,
			JSON.stringify(input.settings),
			input.weather ? JSON.stringify(input.weather) : null,
			input.weather ? now() : null,
			JSON.stringify(result.warnings),
			input.settings.todos ? 1 : 0,
			user?.id ?? null,
			now(),
			now()
		);
		const keyToId = new Map<string, string>();
		for (const it of result.items) {
			const itemId = newId();
			keyToId.set(it.key, itemId);
			insertTripItem(
				id,
				{
					parent_id: it.parentKey ? (keyToId.get(it.parentKey) ?? null) : null,
					kind: it.kind,
					name: it.name,
					sort: it.sort,
					template_id: it.template_id,
					origin: it.origin,
					reason: it.reason,
					bag_id: it.bag_id,
					person_id: it.person_id,
					qty: it.qty,
					needs_power: it.needs_power,
					consumable: it.consumable,
					note: it.note
				},
				itemId
			);
		}
		if (input.settings.todos) {
			for (const td of generateTodos(listTodoTemplates(hh.id), input.settings)) insertTripTodo(id, { ...td, origin: 'template' });
		}
		logActivity(id, user?.id ?? null, user?.name ?? '?', 'created', input.name);
	});
	return id;
}

// ── Live operations ─────────────────────────────────────────────────────────

export type TripOp =
	| { op: 'check'; id: string; checked: boolean }
	| { op: 'update'; id: string; patch: Record<string, unknown> }
	| { op: 'add'; id?: string; parent_id: string | null; kind?: 'group' | 'item'; name: string; patch?: Record<string, unknown> }
	| { op: 'delete'; id: string; alsoTemplate?: boolean }
	| { op: 'promote'; id: string }
	| { op: 'syncTemplate'; id: string }
	| { op: 'rename'; name: string }
	| { op: 'move'; id: string; parent_id: string | null }
	| { op: 'noteAdd'; id?: string; kind: string; label: string; value: string }
	| { op: 'noteUpdate'; id: string; patch: Record<string, unknown> }
	| { op: 'noteDelete'; id: string }
	| { op: 'return'; id: string; returned: boolean }
	| { op: 'phase'; phase: TripPhase }
	| { op: 'resetReturn' }
	| { op: 'todos'; enabled: boolean }
	| { op: 'collapse'; section: Section; collapsed: boolean }
	| { op: 'todoCheck'; id: string; done: boolean }
	| { op: 'todoAdd'; id?: string; name: string; days_before?: number; phase?: TripPhase; person_id?: string | null }
	| { op: 'todoFromTemplate'; phase: TripPhase }
	| { op: 'todoUpdate'; id: string; patch: Record<string, unknown> }
	| { op: 'todoDelete'; id: string; alsoTemplate?: boolean }
	| { op: 'todoPromote'; id: string }
	| { op: 'restore'; items: Record<string, unknown>[] };

export interface OpResult {
	upsert: TripItem[];
	removed: string[];
	activity?: ReturnType<typeof logActivity>;
	template?: { upsert: TemplateNode[]; removed: string[] };
	trip?: { name?: string; phase?: TripPhase; todos_enabled?: boolean; notes?: TripNote[]; reload?: boolean };
	todos?: { upsert: TripTodo[]; removed: string[] };
	todoTemplate?: { upsert: TodoTemplate[]; removed: string[] };
	/** the household's folded sections changed */
	collapsed?: Section[];
}

/** Client-generated ids (offline mode) must look like ours. */
const CLIENT_ID = /^[0-9A-Za-z]{16}$/;

export function applyTripOp(tripId: string, hh: AppHousehold, user: SessionUser | null, op: TripOp): OpResult {
	const actor = user?.name ?? '?';
	const uid = user?.id ?? null;
	const ids = { bags: new Set(listBags(hh.id).map((b) => b.id)), persons: new Set(listPersons(hh.id).map((p) => p.id)) };
	const item = (id: string) => {
		const it = getTripItem(tripId, id);
		if (!it) error(404, 'trip.err.item');
		return it;
	};
	const needTemplateRights = () => {
		if (!canEditTemplate(hh)) error(403, 'error.forbidden');
	};

	const result = tx((): OpResult => {
		switch (op.op) {
			case 'check': {
				const it = item(op.id);
				const updated = updateTripItem(tripId, it.id, {
					checked: !!op.checked,
					checked_by: op.checked ? uid : null,
					checked_at: op.checked ? now() : null
				})!;
				return { upsert: [updated], removed: [], activity: logActivity(tripId, uid, actor, op.checked ? 'checked' : 'unchecked', it.name) };
			}
			case 'update': {
				const it = item(op.id);
				const updated = updateTripItem(tripId, it.id, sanitizeItemPatch(op.patch ?? {}, ids))!;
				return { upsert: [updated], removed: [], activity: logActivity(tripId, uid, actor, 'edited', updated.name) };
			}
			case 'add': {
				const name = String(op.name ?? '').trim();
				if (!name) error(400, 'template.err.name');
				const wantedId = op.id && CLIENT_ID.test(op.id) ? op.id : undefined;
				// replayed offline op: already applied
				const existing = wantedId ? getTripItem(tripId, wantedId) : null;
				if (existing) return { upsert: [existing], removed: [] };
				const parent = op.parent_id ? item(op.parent_id) : null;
				if (parent && parent.kind !== 'group') error(400, 'template.err.parent');
				// a category made on the trip keeps to the same three levels as the template
				if (op.kind === 'group' && parent && ancestors(listTripItems(tripId), parent.id).length >= MAX_GROUP_DEPTH) error(400, 'template.err.depth');
				const created = insertTripItem(tripId, {
					...sanitizeItemPatch(op.patch ?? {}, ids),
					kind: op.kind === 'group' ? 'group' : 'item',
					name,
					parent_id: parent?.id ?? null,
					origin: 'manual'
				}, wantedId);
				return { upsert: [created], removed: [], activity: logActivity(tripId, uid, actor, 'added', name) };
			}
			case 'delete': {
				const maybe = getTripItem(tripId, op.id);
				if (!maybe) return { upsert: [], removed: [op.id] };
				const it = maybe;
				let template: OpResult['template'];
				if (op.alsoTemplate && it.template_id && getTemplateNode(hh.id, it.template_id)) {
					needTemplateRights();
					const removedNodes = [it.template_id, ...collectTemplateDescendants(hh.id, it.template_id)];
					deleteTemplateNode(hh.id, it.template_id);
					template = { upsert: [], removed: removedNodes };
				}
				const removed = deleteTripItem(tripId, it.id);
				return {
					upsert: [],
					removed,
					template,
					activity: logActivity(tripId, uid, actor, op.alsoTemplate ? 'removed_template' : 'removed', it.name)
				};
			}
			/** Undo of a delete: put the removed rows back (parents first) with their ids and checkmarks. */
			case 'restore': {
				const list = Array.isArray(op.items) ? op.items.slice(0, 1000) : [];
				const known = new Set(listTripItems(tripId).map((i) => i.id));
				const restored: TripItem[] = [];
				for (const raw of list) {
					const id = String(raw.id ?? '');
					const parent = typeof raw.parent_id === 'string' ? raw.parent_id : null;
					if (!CLIENT_ID.test(id) || known.has(id) || (parent && !known.has(parent))) continue;
					const origin = ['template', 'manual', 'auto'].includes(String(raw.origin)) ? (raw.origin as TripItem['origin']) : 'manual';
					insertTripItem(
						tripId,
						{
							...sanitizeItemPatch(raw, ids),
							kind: raw.kind === 'group' ? 'group' : 'item',
							name: String(raw.name ?? '').trim().slice(0, 200) || '?',
							parent_id: parent,
							template_id: typeof raw.template_id === 'string' ? raw.template_id : null,
							origin,
							reason: String(raw.reason ?? '').slice(0, 500),
							sort: typeof raw.sort === 'number' && Number.isFinite(raw.sort) ? raw.sort : undefined
						},
						id
					);
					const checked = !!raw.checked;
					const back = updateTripItem(tripId, id, {
						checked,
						checked_by: checked && typeof raw.checked_by === 'string' ? raw.checked_by : null,
						checked_at: checked && typeof raw.checked_at === 'number' ? raw.checked_at : null,
						returned: !!raw.returned,
						not_needed: !!raw.not_needed
					})!;
					known.add(id);
					restored.push(back);
				}
				if (!restored.length) return { upsert: [], removed: [] };
				return { upsert: restored, removed: [], activity: logActivity(tripId, uid, actor, 'restored', restored[0].name) };
			}
			case 'promote': {
				needTemplateRights();
				const it = item(op.id);
				const all = listTripItems(tripId);
				const chain = ancestors(all, it.parent_id);
				const tplUpsert: TemplateNode[] = [];
				const tripUpsert: TripItem[] = [];
				let parentTpl: string | null = null;
				for (const g of chain) {
					const existing = g.template_id ? getTemplateNode(hh.id, g.template_id) : null;
					if (existing && existing.kind === 'group') {
						parentTpl = existing.id;
						continue;
					}
					if (templateDepth(hh.id, parentTpl) >= MAX_GROUP_DEPTH) break;
					const node = insertTemplateNode(hh.id, { kind: 'group', name: g.name, parent_id: parentTpl });
					tplUpsert.push(node);
					tripUpsert.push(updateTripItem(tripId, g.id, { template_id: node.id, origin: 'template' })!);
					parentTpl = node.id;
				}
				const node = insertTemplateNode(hh.id, {
					kind: it.kind,
					name: it.name,
					parent_id: parentTpl,
					bag_id: it.bag_id,
					person_id: it.person_id,
					qty: it.qty,
					needs_power: it.needs_power,
					consumable: it.consumable,
					note: it.note
				});
				tplUpsert.push(node);
				tripUpsert.push(updateTripItem(tripId, it.id, { template_id: node.id, origin: 'template' })!);
				return {
					upsert: tripUpsert,
					removed: [],
					template: { upsert: tplUpsert, removed: [] },
					activity: logActivity(tripId, uid, actor, 'promoted', it.name)
				};
			}
			case 'syncTemplate': {
				needTemplateRights();
				const it = item(op.id);
				if (!it.template_id) error(400, 'trip.err.not_linked');
				const node = updateTemplateNode(hh.id, it.template_id, {
					name: it.name,
					bag_id: it.bag_id,
					note: it.note,
					needs_power: it.needs_power,
					consumable: it.consumable
				});
				if (!node) error(404, 'trip.err.not_linked');
				return { upsert: [], removed: [], template: { upsert: [node], removed: [] }, activity: logActivity(tripId, uid, actor, 'synced', it.name) };
			}
			case 'rename': {
				const name = String(op.name ?? '').trim().slice(0, 120);
				if (!name) error(400, 'template.err.name');
				run('UPDATE trips SET name = ? WHERE id = ?', name, tripId);
				return { upsert: [], removed: [], trip: { name }, activity: logActivity(tripId, uid, actor, 'renamed', name) };
			}
			case 'move': {
				const it = item(op.id);
				const parent = op.parent_id ? item(op.parent_id) : null;
				if (parent && parent.kind !== 'group') error(400, 'template.err.parent');
				// a group can't be moved into itself or its children
				for (let cur = parent; cur; cur = cur.parent_id ? getTripItem(tripId, cur.parent_id) : null) {
					if (cur.id === it.id) error(400, 'template.err.cycle');
				}
				const siblings = listTripItems(tripId).filter((x) => x.parent_id === (parent?.id ?? null));
				const sort = Math.max(0, ...siblings.map((x) => x.sort)) + 1;
				const updated = updateTripItem(tripId, it.id, { parent_id: parent?.id ?? null, sort })!;
				return { upsert: [updated], removed: [], activity: logActivity(tripId, uid, actor, 'moved', it.name) };
			}
			case 'noteAdd':
			case 'noteUpdate':
			case 'noteDelete': {
				const trip = getTrip(tripId)!;
				let notes = [...trip.notes];
				let subject = '';
				if (op.op === 'noteAdd') {
					if (notes.length >= 50) error(400, 'trip.err.too_many_notes');
					const id = op.id && CLIENT_ID.test(op.id) ? op.id : newId();
					if (!notes.some((n) => n.id === id)) notes.push({ id, ...cleanNote(op) });
					subject = op.label ?? '';
				} else if (op.op === 'noteUpdate') {
					notes = notes.map((n) => (n.id === op.id ? { ...n, ...cleanNote({ ...n, ...op.patch }) } : n));
					subject = notes.find((n) => n.id === op.id)?.label ?? '';
				} else {
					subject = notes.find((n) => n.id === op.id)?.label ?? '';
					notes = notes.filter((n) => n.id !== op.id);
				}
				run('UPDATE trips SET notes = ? WHERE id = ?', JSON.stringify(notes), tripId);
				const action = op.op === 'noteAdd' ? 'note_added' : op.op === 'noteUpdate' ? 'note_edited' : 'note_removed';
				return { upsert: [], removed: [], trip: { notes }, activity: logActivity(tripId, uid, actor, action, subject) };
			}
			case 'return': {
				const it = item(op.id);
				const updated = updateTripItem(tripId, it.id, { returned: !!op.returned })!;
				return { upsert: [updated], removed: [], activity: logActivity(tripId, uid, actor, op.returned ? 'returned' : 'unreturned', it.name) };
			}
			case 'phase': {
				const phase: TripPhase = op.phase === 'return' ? 'return' : 'pack';
				run('UPDATE trips SET phase = ? WHERE id = ?', phase, tripId);
				return { upsert: [], removed: [], trip: { phase }, activity: logActivity(tripId, uid, actor, `phase_${phase}`, '') };
			}
			case 'resetReturn': {
				run('UPDATE trip_items SET returned = 0, updated_at = ? WHERE trip_id = ?', now(), tripId);
				return { upsert: listTripItems(tripId), removed: [], activity: logActivity(tripId, uid, actor, 'reset_return', '') };
			}
			case 'todos': {
				const enabled = !!op.enabled;
				run('UPDATE trips SET todos_enabled = ? WHERE id = ?', enabled ? 1 : 0, tripId);
				const upsert: TripTodo[] = [];
				if (enabled && listTripTodos(tripId).length === 0) {
					const trip = getTrip(tripId)!;
					for (const td of generateTodos(listTodoTemplates(hh.id), trip.settings)) upsert.push(insertTripTodo(tripId, { ...td, origin: 'template' }));
				}
				return { upsert: [], removed: [], trip: { todos_enabled: enabled }, todos: { upsert, removed: [] } };
			}
			case 'collapse': {
				// a preference of the household, not of this device: what it doesn't use stays folded everywhere
				needTemplateRights();
				if (!SECTIONS.includes(op.section)) error(400, 'unknown section');
				const collapsed = hh.collapsed.filter((s) => s !== op.section);
				if (op.collapsed) collapsed.push(op.section);
				run('UPDATE households SET collapsed = ? WHERE id = ?', JSON.stringify(collapsed), hh.id);
				hh.collapsed = collapsed;
				return { upsert: [], removed: [], collapsed };
			}
			case 'todoFromTemplate': {
				// to-dos added to the template after this trip was made (or the whole list before heading home)
				const phase = asPhase(op.phase);
				const trip = getTrip(tripId)!;
				const have = new Set(listTripTodos(tripId).map((td) => td.template_id));
				const upsert: TripTodo[] = [];
				for (const td of generateTodos(listTodoTemplates(hh.id), trip.settings)) {
					if (td.phase !== phase || have.has(td.template_id)) continue;
					upsert.push(insertTripTodo(tripId, { ...td, origin: 'template' }));
				}
				return {
					upsert: [],
					removed: [],
					todos: { upsert, removed: [] },
					activity: upsert.length ? logActivity(tripId, uid, actor, 'todos_from_template', String(upsert.length)) : undefined
				};
			}
			case 'todoCheck': {
				const td = getTripTodo(tripId, op.id);
				if (!td) error(404, 'trip.err.item');
				const updated = updateTripTodo(tripId, td.id, { done: !!op.done, done_by: op.done ? uid : null, done_at: op.done ? now() : null })!;
				return { upsert: [], removed: [], todos: { upsert: [updated], removed: [] }, activity: logActivity(tripId, uid, actor, op.done ? 'todo_done' : 'todo_undone', td.name) };
			}
			case 'todoAdd': {
				const name = String(op.name ?? '').trim().slice(0, 200);
				if (!name) error(400, 'template.err.name');
				const wantedId = op.id && CLIENT_ID.test(op.id) ? op.id : undefined;
				const existing = wantedId ? getTripTodo(tripId, wantedId) : null;
				if (existing) return { upsert: [], removed: [], todos: { upsert: [existing], removed: [] } };
				const created = insertTripTodo(
					tripId,
					{
						name,
						days_before: clampDays(op.days_before),
						phase: asPhase(op.phase),
						person_id: op.person_id && ids.persons.has(op.person_id) ? op.person_id : null,
						origin: 'manual'
					},
					wantedId
				);
				return { upsert: [], removed: [], todos: { upsert: [created], removed: [] }, activity: logActivity(tripId, uid, actor, 'todo_added', name) };
			}
			case 'todoUpdate': {
				const td = getTripTodo(tripId, op.id);
				if (!td) error(404, 'trip.err.item');
				const p = op.patch ?? {};
				const patch: Partial<TripTodo> = {};
				if (typeof p.name === 'string' && p.name.trim()) patch.name = p.name.trim().slice(0, 200);
				if ('days_before' in p) patch.days_before = clampDays(p.days_before);
				if ('person_id' in p) patch.person_id = typeof p.person_id === 'string' && ids.persons.has(p.person_id) ? p.person_id : null;
				if ('note' in p) patch.note = String(p.note ?? '').slice(0, 1000);
				const updated = updateTripTodo(tripId, td.id, patch)!;
				return { upsert: [], removed: [], todos: { upsert: [updated], removed: [] } };
			}
			case 'todoDelete': {
				const td = getTripTodo(tripId, op.id);
				if (!td) return { upsert: [], removed: [], todos: { upsert: [], removed: [op.id] } };
				let todoTemplate: OpResult['todoTemplate'];
				if (op.alsoTemplate && td.template_id && getTodoTemplate(hh.id, td.template_id)) {
					needTemplateRights();
					deleteTodoTemplate(hh.id, td.template_id);
					todoTemplate = { upsert: [], removed: [td.template_id] };
				}
				deleteTripTodo(tripId, td.id);
				return {
					upsert: [],
					removed: [],
					todos: { upsert: [], removed: [td.id] },
					todoTemplate,
					activity: logActivity(tripId, uid, actor, 'todo_removed', td.name)
				};
			}
			case 'todoPromote': {
				needTemplateRights();
				const td = getTripTodo(tripId, op.id);
				if (!td) error(404, 'trip.err.item');
				const tpl = insertTodoTemplate(hh.id, { name: td.name, days_before: td.days_before, phase: td.phase, person_id: td.person_id, note: td.note });
				const updated = updateTripTodo(tripId, td.id, { template_id: tpl.id, origin: 'template' })!;
				return {
					upsert: [],
					removed: [],
					todos: { upsert: [updated], removed: [] },
					todoTemplate: { upsert: [tpl], removed: [] },
					activity: logActivity(tripId, uid, actor, 'promoted', td.name)
				};
			}
			default:
				error(400, 'unknown op');
		}
	});
	touchTrip(tripId);
	return result;
}

function cleanNote(n: Record<string, unknown>): Omit<TripNote, 'id'> {
	const kind = (NOTE_KINDS.includes(n.kind as NoteKind) ? n.kind : 'text') as NoteKind;
	return { kind, label: String(n.label ?? '').trim().slice(0, 80), value: String(n.value ?? '').slice(0, 2000) };
}

function clampDays(v: unknown): number {
	const n = Math.round(Number(v));
	return Number.isFinite(n) ? Math.max(0, Math.min(365, n)) : 0;
}

function collectTemplateDescendants(householdId: string, id: string): string[] {
	const all = listTemplate(householdId);
	const out: string[] = [];
	const walk = (pid: string) => {
		for (const n of all.filter((x) => x.parent_id === pid)) {
			out.push(n.id);
			walk(n.id);
		}
	};
	walk(id);
	return out;
}

export function broadcastTripOp(tripId: string, hhId: string, result: OpResult, client: string | null) {
	publish(`trip:${tripId}`, 'ops', { ...result, client });
	// folded sections belong to the household: the other open trips learn it too
	if (result.collapsed) {
		for (const { id } of all<{ id: string }>('SELECT id FROM trips WHERE household_id = ? AND id != ?', hhId, tripId)) {
			publish(`trip:${id}`, 'ops', { upsert: [], removed: [], collapsed: result.collapsed, client: null });
		}
	}
	if (result.template) publish(`tpl:${hhId}`, 'nodes', { ...result.template, client: null });
	if (result.todoTemplate) publish(`tpl:${hhId}`, 'todos', { ...result.todoTemplate, client: null });
}

// ── Editing the trip itself ─────────────────────────────────────────────────

export interface EditTripInput {
	name?: string;
	destination?: string;
	country?: string | null;
	lat?: number | null;
	lon?: number | null;
	start?: string;
	end?: string;
}

/**
 * Changes name, destination or dates. Weather, automatic context (climate,
 * season, region) and hints are recalculated; the packing list itself is kept.
 */
export async function editTrip(tripId: string, hh: AppHousehold, user: SessionUser | null, body: EditTripInput, locale: string): Promise<OpResult> {
	const trip = getTrip(tripId);
	if (!trip) error(404, 'trip.not_found');
	const name = body.name !== undefined ? String(body.name).trim().slice(0, 120) || trip.name : trip.name;
	const start = body.start ?? trip.start_date;
	const end = body.end ?? trip.end_date;
	const open = !start && !end;
	if (!open && !validDates(start, end)) error(400, 'trip.err.dates');
	const wasOpen = undated(trip);
	const placeChanged = body.destination !== undefined || body.country !== undefined || body.lat !== undefined;
	const destination = body.destination !== undefined ? String(body.destination).trim().slice(0, 200) : trip.destination;
	const country =
		body.country !== undefined ? (typeof body.country === 'string' && COUNTRIES[body.country.toUpperCase()] ? body.country.toUpperCase() : null) : trip.country;
	const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
	const lat = placeChanged ? num(body.lat) : trip.lat;
	const lon = placeChanged ? num(body.lon) : trip.lon;

	let weather = trip.weather;
	const datesChanged = start !== trip.start_date || end !== trip.end_date;
	if (placeChanged || datesChanged) weather = !open && lat != null && lon != null ? await weatherFor(lat, lon, start, end) : null;

	// automatic context follows the new place / dates; manual choices stay.
	// Without dates there is no season or weather to derive: the chips stay as they were chosen
	const settings: TripSettings = structuredClone(trip.settings);
	const region = regionOf(hh.home_country, country);
	settings.context.region = region ? [region] : [];
	if (!open) {
		settings.context.season = [seasonOf(start, end, lat)];
		settings.context.climate = classifyClimate(weather);
	}

	const messages = messagesFor(locale);
	const { warnings } = generate({
		nodes: listTemplate(hh.id),
		persons: listPersons(hh.id),
		bags: listBags(hh.id),
		settings,
		startDate: start,
		endDate: end,
		homeCountry: hh.home_country,
		destCountry: country,
		weather,
		locale,
		t: (k, p) => translate(messages, k, p)
	});

	run(
		`UPDATE trips SET name = ?, destination = ?, country = ?, lat = ?, lon = ?, start_date = ?, end_date = ?, settings = ?, weather = ?, weather_at = ?, warnings = ?, updated_at = ?
		 WHERE id = ?`,
		name,
		destination,
		country,
		lat,
		lon,
		start,
		end,
		JSON.stringify(settings),
		weather ? JSON.stringify(weather) : null,
		weather ? (placeChanged || datesChanged ? now() : trip.weather_at) : null,
		JSON.stringify(warnings),
		now(),
		tripId
	);
	// the first dates of a trip planned without any: quantities per day / night apply now –
	// except where somebody already changed the number by hand
	const upsert: TripItem[] = [];
	if (wasOpen && !open) {
		const { days, nights } = tripLength(start, end);
		const nodes = new Map(listTemplate(hh.id).map((n) => [n.id, n]));
		for (const it of listTripItems(tripId)) {
			const node = it.template_id ? nodes.get(it.template_id) : undefined;
			if (it.kind !== 'item' || !node || node.kind !== 'item' || node.qty_mode === 'fixed' || it.qty !== baseQty(node)) continue;
			const qty = computeQty(node, days, nights, settings.laundryDays ?? 0);
			const updated = qty !== it.qty ? updateTripItem(tripId, it.id, { qty }) : null;
			if (updated) upsert.push(updated);
		}
	}
	return { upsert, removed: [], trip: { name, reload: true }, activity: logActivity(tripId, user?.id ?? null, user?.name ?? '?', 'edited_trip', name) };
}

/**
 * Copy a trip for new dates: same destination, travellers, chips, notes and
 * list (incl. changes made on the trip), all checkmarks reset. Quantities that
 * depend on the length of the trip are recalculated, weather and hints follow
 * the new dates.
 */
export async function duplicateTrip(srcId: string, hh: AppHousehold, user: SessionUser | null, body: { name?: unknown; start?: unknown; end?: unknown }, locale: string): Promise<string> {
	const src = getTrip(srcId);
	if (!src) error(404, 'trip.not_found');
	const start = String(body.start ?? '');
	const end = String(body.end ?? '');
	const open = !start && !end;
	if (!open && !validDates(start, end)) error(400, 'trip.err.dates');
	const name = String(body.name ?? '').trim().slice(0, 120) || src.name;
	const id = newId(12);
	const { days, nights } = tripLength(start, end);
	const nodes = new Map(listTemplate(hh.id).map((n) => [n.id, n]));
	const laundry = src.settings.laundryDays ?? 0;
	tx(() => {
		run(
			`INSERT INTO trips (id, household_id, name, destination, country, lat, lon, start_date, end_date, settings, weather, weather_at, warnings, notes, todos_enabled, created_by, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			id,
			hh.id,
			name,
			src.destination,
			src.country,
			src.lat,
			src.lon,
			src.start_date,
			src.end_date,
			JSON.stringify(src.settings),
			src.weather ? JSON.stringify(src.weather) : null,
			src.weather_at,
			JSON.stringify(src.warnings),
			JSON.stringify(src.notes ?? []),
			src.todos_enabled ? 1 : 0,
			user?.id ?? null,
			now(),
			now()
		);
		// parents before children, so the new parent ids are known
		const items = listTripItems(srcId);
		const byParent = new Map<string | null, TripItem[]>();
		for (const it of items) byParent.set(it.parent_id, [...(byParent.get(it.parent_id) ?? []), it]);
		const copy = (oldParent: string | null, newParent: string | null) => {
			for (const it of byParent.get(oldParent) ?? []) {
				const node = it.template_id ? nodes.get(it.template_id) : undefined;
				const byRule = node && node.kind === 'item' && node.qty_mode !== 'fixed';
				const qty = byRule ? (open ? baseQty(node) : computeQty(node, days, nights, laundry)) : it.qty;
				const created = insertTripItem(id, {
					kind: it.kind,
					name: it.name,
					parent_id: newParent,
					sort: it.sort,
					template_id: it.template_id,
					origin: it.origin,
					reason: it.reason,
					bag_id: it.bag_id,
					person_id: it.person_id,
					qty,
					needs_power: it.needs_power,
					consumable: it.consumable,
					note: it.note
				});
				copy(it.id, created.id);
			}
		};
		copy(null, null);
		for (const td of listTripTodos(srcId)) {
			insertTripTodo(id, { name: td.name, days_before: td.days_before, phase: td.phase, person_id: td.person_id, note: td.note, template_id: td.template_id, origin: td.origin });
		}
		logActivity(id, user?.id ?? null, user?.name ?? '?', 'duplicated', src.name);
	});
	// new dates: weather, season and hints are recalculated like when editing the trip
	if (start !== src.start_date || end !== src.end_date) await editTrip(id, hh, user, { start, end }, locale);
	return id;
}

