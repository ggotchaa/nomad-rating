// Tables screen / live page state: tables with their current match and the queue of ready matches (M-3, M-6).

import { sql } from 'kysely'
import { matchRulesFor, planQueue } from '@nomad/engine'
import { db } from '../db/index.ts'
import type { CallResponses, Tournament } from '../db/types.ts'
import { playerName } from '../modules/players.ts'
import { entryPlayers, siblingActivity } from './busy.ts'

export type MatchSide = { entryId: number; playerId: number; userId: number | null; name: string; rating: number | null; calibrating: boolean; startLevel: number }

async function context(t: Tournament) {
  const tables = await db.selectFrom('hall_tables').select(['id', 'number']).where('id', 'in', t.table_ids.length ? t.table_ids : [0]).orderBy('number').execute()
  const entries = await db
    .selectFrom('entries as e')
    .innerJoin('players as p', 'p.id', 'e.player_id')
    .leftJoin('player_ratings as r', (j) => j.onRef('r.player_id', '=', 'p.id').on('r.kind', '=', 'singles'))
    .select(['e.id', 'e.status', 'e.seed', 'e.checked_in_at', 'e.rating_at_start', 'e.roster', 'e.checked_in_players', 'p.id as player_id', 'p.user_id', 'p.first_name', 'p.last_name', 'p.start_level', 'r.rating'])
    .where('e.tournament_id', '=', t.id)
    .execute()
  const memberIds = [...new Set(entries.flatMap((e) => e.roster ?? []))]
  const members = memberIds.length ? await db.selectFrom('players').select(['id', 'first_name', 'last_name']).where('id', 'in', memberIds).execute() : []
  const memberName = new Map(members.map((p) => [p.id, playerName(p)]))
  const side = new Map<number, MatchSide>(
    entries.map((e) => [e.id, { entryId: e.id, playerId: e.player_id, userId: e.user_id, name: playerName(e), rating: e.rating_at_start ?? e.rating, calibrating: e.rating == null, startLevel: e.start_level }]),
  )
  const matches = await db.selectFrom('matches').selectAll().where('tournament_id', '=', t.id).orderBy('number').execute()
  const tableNumber = new Map(tables.map((x) => [x.id, x.number]))
  const stageKeys = new Map((await db.selectFrom('stages').select(['id', 'stage_key']).where('tournament_id', '=', t.id).execute()).map((s) => [s.id, s.stage_key]))
  const view = (m: (typeof matches)[number]) => ({
    id: m.id,
    number: m.number,
    round: m.round,
    label: m.stage_label,
    placeFrom: m.place_from,
    placeTo: m.place_to,
    status: m.status,
    resultType: m.result_type,
    home: m.home_entry_id ? (side.get(m.home_entry_id) ?? null) : null,
    away: m.away_entry_id ? (side.get(m.away_entry_id) ?? null) : null,
    tableId: m.table_id,
    table: m.table_id ? (tableNumber.get(m.table_id) ?? null) : null,
    calledAt: m.called_at,
    startedAt: m.started_at,
    finishedAt: m.finished_at,
    callCount: m.call_count,
    callResponses: m.call_responses as CallResponses,
    setsHome: m.sets_home,
    setsAway: m.sets_away,
    games: m.games,
    winnerEntryId: m.winner_entry_id,
    version: m.version,
    reportedScore: m.reported_score,
    reportedBy: m.reported_by,
    disputed: m.disputed,
    rules: matchRulesFor(t.format, stageKeys.get(m.stage_id), m.stage_label),
  })
  return { tables, entries, memberName, matches, tableNumber, view }
}

export async function conductState(t: Tournament) {
  const { tables, entries, memberName, matches, tableNumber, view } = await context(t)
  const active = matches.filter((m) => m.status === 'called' || m.status === 'playing')
  const busy = new Set(active.flatMap((m) => [m.home_entry_id!, m.away_entry_id!]))
  const usedTables = new Set(active.map((m) => m.table_id))
  // Other categories of the same day share the tables and may share players.
  const sibling = await siblingActivity(db, t)
  for (const id of sibling.tables) usedTables.add(id)
  for (const e of entries) if (entryPlayers(e).some((p) => sibling.players.has(p))) busy.add(e.id)
  const ready = matches.filter((m) => m.status === 'scheduled' && m.home_entry_id && m.away_entry_id)
  const plan = planQueue({
    matches: ready.map((m) => ({ id: m.id, players: [m.home_entry_id!, m.away_entry_id!], order: m.round * 100000 + m.number })),
    freeTables: tables.filter((x) => !usedTables.has(x.id)).map((x) => x.id),
    busy,
  })
  const byId = new Map(matches.map((m) => [m.id, m]))
  return {
    tables: tables.map((x) => {
      const m = active.find((a) => a.table_id === x.id)
      return { id: x.id, number: x.number, match: m ? view(m) : null }
    }),
    queue: plan.map((p) => ({ ...view(byId.get(p.matchId)!), suggestedTableId: p.tableId, suggestedTable: p.tableId ? tableNumber.get(p.tableId) : null, waitReason: p.waitReason })),
    attention: matches.filter((m) => m.disputed || m.reported_score).map(view),
    recent: matches
      .filter((m) => m.finished_at && m.result_type !== 'bye')
      .sort((a, b) => b.finished_at!.getTime() - a.finished_at!.getTime())
      .slice(0, 20)
      .map(view),
    entries: entries
      .map((e) => ({ entryId: e.id, playerId: e.player_id, name: playerName(e), status: e.status, seed: e.seed, checkedInAt: e.checked_in_at, members: e.roster?.length ? e.roster.map((id) => ({ playerId: id, name: memberName.get(id) ?? '', present: e.checked_in_players.includes(id) })) : null, rating: e.rating_at_start ?? e.rating ?? e.start_level, calibrating: e.rating == null }))
      .sort((a, b) => (a.seed ?? 1e6) - (b.seed ?? 1e6) || b.rating - a.rating),
  }
}

/**
 * Tables and call queue of the whole tournament day (all categories): the right-hand panel of the
 * conduct page. Players are matched by player id, since one player has an entry in every category.
 */
export async function hallState(t: Pick<Tournament, 'id' | 'parent_id'>) {
  const root = t.parent_id ?? t.id
  const cats = await db
    .selectFrom('tournaments')
    .selectAll()
    .where((eb) => eb.or([eb('id', '=', root), eb('parent_id', '=', root)]))
    .where('status', 'not in', ['draft', 'cancelled'])
    .orderBy(sql`parent_id nulls first`)
    .orderBy('starts_at')
    .orderBy('id')
    .execute()
  const categories = cats.map((c) => ({ id: c.id, name: c.parent_id == null ? c.category_name : (c.category_name ?? c.title), status: c.status }))
  const running = cats.filter((c) => c.status === 'running')
  const tableIds = [...new Set(running.flatMap((c) => c.table_ids))]
  const tables = await db.selectFrom('hall_tables').select(['id', 'number']).where('id', 'in', tableIds.length ? tableIds : [0]).orderBy('number').execute()
  const tableNumber = new Map(tables.map((x) => [x.id, x.number]))
  type Item = ReturnType<Awaited<ReturnType<typeof context>>['view']> & { tournamentId: number; category: string | null }
  const active: Item[] = []
  const ready: { item: Item; players: number[]; order: number }[] = []
  const attention: Item[] = []
  const busy = new Set<number>()
  for (const [index, c] of running.entries()) {
    const { entries, matches, view } = await context(c)
    const players = new Map(entries.map((e) => [e.id, entryPlayers(e)]))
    const item = (m: (typeof matches)[number]): Item => ({ ...view(m), tournamentId: c.id, category: categories.length > 1 ? (categories.find((x) => x.id === c.id)?.name ?? c.title) : null })
    for (const m of matches) {
      const ps = [...(players.get(m.home_entry_id ?? 0) ?? []), ...(players.get(m.away_entry_id ?? 0) ?? [])]
      if (m.status === 'called' || m.status === 'playing') {
        active.push(item(m))
        for (const p of ps) busy.add(p)
      } else if (m.status === 'scheduled' && m.home_entry_id && m.away_entry_id)
        ready.push({ item: item(m), players: ps, order: m.round * 1e9 + m.number * 100 + index })
      if (m.disputed || m.reported_score) attention.push(item(m))
    }
  }
  const used = new Set(active.map((m) => m.tableId))
  const plan = planQueue({
    matches: ready.map((r) => ({ id: r.item.id, players: r.players, order: r.order })),
    freeTables: tables.filter((x) => !used.has(x.id)).map((x) => x.id),
    busy,
  })
  const byId = new Map(ready.map((r) => [r.item.id, r]))
  return {
    categories,
    tables: tables.map((x) => ({ id: x.id, number: x.number, match: active.find((m) => m.tableId === x.id) ?? null })),
    queue: plan.map((p) => {
      const r = byId.get(p.matchId)!
      return { ...r.item, suggestedTableId: p.tableId, suggestedTable: p.tableId ? tableNumber.get(p.tableId) : null, waitReason: p.waitReason, playersFree: !r.players.some((x) => busy.has(x)) }
    }),
    attention,
  }
}

/** Every match of the tournament (the «Матчи» tab), with its stage and group. */
export async function matchList(t: Tournament) {
  const { matches, view } = await context(t)
  const stages = await db.selectFrom('stages').select(['id', 'stage_key', 'name', 'kind', 'order_index']).where('tournament_id', '=', t.id).orderBy('order_index').execute()
  const groups = stages.length ? await db.selectFrom('groups').select(['id', 'code']).where('stage_id', 'in', stages.map((s) => s.id)).execute() : []
  const stageOf = new Map(stages.map((s) => [s.id, s]))
  const groupCode = new Map(groups.map((g) => [g.id, g.code]))
  return {
    stages: stages.map((s) => ({ key: s.stage_key, name: s.name, kind: s.kind })),
    matches: matches.map((m) => ({
      ...view(m),
      stageKey: stageOf.get(m.stage_id)?.stage_key ?? null,
      stageName: stageOf.get(m.stage_id)?.name ?? null,
      groupCode: m.group_id ? (groupCode.get(m.group_id) ?? null) : null,
      bracketNumber: m.bracket_number,
    })),
  }
}
