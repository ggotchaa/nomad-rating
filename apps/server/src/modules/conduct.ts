// Running a tournament (M-1…M-8): tables screen, calls with player answers, special situations,
// corrections, early finish, players-enter-score mode (M-5).

import { Router } from 'express'
import type { Request } from 'express'
import { z } from 'zod'
import { matchRulesFor, validateFormat, validateMatchScore } from '@nomad/engine'
import type { TournamentFormat } from '@nomad/engine'
import { db, json } from '../db/index.ts'
import type { CallAnswer, CallResponses, Match, Tournament } from '../db/types.ts'
import { audit } from '../audit.ts'
import { requireClubRight, requirePlatformAdmin, requireUser } from '../auth/access.ts'
import { badRequest, conflict, forbidden, handler, notFound, unprocessable } from '../http/errors.ts'
import { intParam, parseBody } from '../http/validate.ts'
import { notify } from '../notify/index.ts'
import { notifyNext, refreshCallAnswer, sendCall, sendCallCancelled, sendTableChanged, telegramDelivery } from '../notify/match.ts'
import { bus } from '../realtime/bus.ts'
import { busyElsewhere, entryPlayers, eventTournamentIds, siblingActivity, structurePreview } from '../tournaments/busy.ts'
import { conductState, hallState, matchList } from '../tournaments/queue.ts'
import { draftView } from '../tournaments/stage-edit.ts'
import { correctResult, finishTournament, recordResult, replaceEntryPlayer, rulesOfMatch, withdrawEntry } from '../tournaments/structure.ts'
import { playerName } from './players.ts'
import { formatSchema, removeEntryBeforeStart, structure } from './tournaments.ts'

export const conductRouter = Router()
export const myCallsRouter = Router()

async function staffTournament(req: Request, right: 'conduct' | 'organizer_only' = 'conduct') {
  const id = intParam(req, 'id')
  const t = await db.selectFrom('tournaments').selectAll().where('id', '=', id).executeTakeFirst()
  if (!t) throw notFound('tournament.not_found')
  // A platform admin runs any tournament from the admin panel.
  const user = req.user?.platformRole === 'admin' ? requirePlatformAdmin(req) : await requireClubRight(req, t.club_id, right, { tournamentId: id, hallId: t.hall_id })
  return { t, user }
}

async function matchOf(t: Tournament, matchId: number): Promise<Match> {
  const m = await db.selectFrom('matches').selectAll().where('id', '=', matchId).executeTakeFirst()
  if (!m || m.tournament_id !== t.id) throw notFound('match.not_found')
  return m
}

const changed = (tournamentId: number, matchId?: number) => bus.publish(`tournament:${tournamentId}`, 'match.updated', { tournamentId, matchId })

const scoreSchema = z.object({
  setsHome: z.number().int().min(0).max(4),
  setsAway: z.number().int().min(0).max(4),
  games: z.array(z.object({ home: z.number().int().min(0), away: z.number().int().min(0) })).max(7).default([]),
  resultType: z.enum(['normal', 'walkover', 'retired']).default('normal'),
  winner: z.enum(['home', 'away']).optional(),
  note: z.string().trim().max(200).optional(),
})

conductRouter.get(
  '/:id/conduct',
  handler(async (req, res) => {
    const { t, user } = await staffTournament(req)
    const role = req.user?.platformRole === 'admin' ? null : await db.selectFrom('club_members').select('role').where('club_id', '=', t.club_id).where('user_id', '=', user.id).executeTakeFirst()
    const notStarted = ['published', 'registration_closed'].includes(t.status)
    res.json({
      tournament: {
        id: t.id,
        slug: t.slug,
        title: t.title,
        status: t.status,
        startsAt: t.starts_at,
        settings: t.settings,
        match: t.format.match,
        minParticipants: t.min_participants,
        tableIds: t.table_ids,
        underfillWarnedAt: t.underfill_warned_at,
        underfillAckAt: t.underfill_ack_at,
        parentId: t.parent_id,
      },
      ...(await conductState(t)),
      telegram: await telegramDelivery(t.id),
      format: t.format,
      hallTables: await db.selectFrom('hall_tables').select(['id', 'number']).where('hall_id', '=', t.hall_id).where('status', '=', 'active').orderBy('number').execute(),
      structure: notStarted ? await structurePreview(t) : null,
      stages: notStarted ? [] : ((await structure(t, { staff: true })) ?? []),
      draft: notStarted ? await draftView(db, t, true) : null,
      canCorrect: !role || role.role === 'organizer',
      busyElsewhere: notStarted || t.status === 'running' ? await busyElsewhere(t.id) : {},
    })
  }),
)

/** Tables and call queue of all categories of the tournament day (shared right-hand panel). */
conductRouter.get(
  '/:id/hall',
  handler(async (req, res) => {
    const { t } = await staffTournament(req)
    const hall = await hallState(t)
    const telegram = Object.assign({}, ...(await Promise.all(hall.categories.filter((c) => c.status === 'running').map((c) => telegramDelivery(c.id)))))
    res.json({ ...hall, telegram })
  }),
)

/** All matches of the tournament, no limit (the «Матчи» tab). */
conductRouter.get(
  '/:id/matches',
  handler(async (req, res) => {
    const { t } = await staffTournament(req)
    res.json(await matchList(t))
  }),
)

/** Players of a match with their user accounts (for notifications). */
async function sides(m: Pick<Match, 'home_entry_id' | 'away_entry_id'>) {
  const rows = await db
    .selectFrom('entries as e')
    .innerJoin('players as p', 'p.id', 'e.player_id')
    .select(['e.id', 'p.id as player_id', 'p.user_id', 'p.first_name', 'p.last_name'])
    .where('e.id', 'in', [m.home_entry_id ?? 0, m.away_entry_id ?? 0])
    .execute()
  const home = rows.find((r) => r.id === m.home_entry_id)
  const away = rows.find((r) => r.id === m.away_entry_id)
  return { home, away }
}

/** Call to a table (M-3): the table is free, both players are not busy elsewhere. */
conductRouter.post(
  '/:id/matches/:matchId/call',
  handler(async (req, res) => {
    const { t, user } = await staffTournament(req)
    const { tableId } = parseBody(z.object({ tableId: z.number().int().positive().optional() }).default({}), req)
    if (t.status !== 'running') throw conflict('tournament.not_running')
    const m = await db.transaction().execute(async (trx) => {
      const m = await trx.selectFrom('matches').selectAll().where('id', '=', intParam(req, 'matchId')).forUpdate().executeTakeFirst()
      if (!m || m.tournament_id !== t.id) throw notFound('match.not_found')
      if (m.status !== 'scheduled') throw conflict('match.not_callable', { status: m.status })
      const active = await trx.selectFrom('matches').select(['id', 'table_id', 'home_entry_id', 'away_entry_id']).where('tournament_id', '=', t.id).where('status', 'in', ['called', 'playing']).execute()
      const sibling = await siblingActivity(trx, t)
      const sides = await trx.selectFrom('entries').select(['player_id', 'roster']).where('id', 'in', [m.home_entry_id ?? 0, m.away_entry_id ?? 0]).execute()
      const busy =
        active.some((a) => [a.home_entry_id, a.away_entry_id].some((x) => x === m.home_entry_id || x === m.away_entry_id)) ||
        sides.some((e) => entryPlayers(e).some((p) => sibling.players.has(p)))
      if (busy) throw conflict('match.player_busy')
      const used = new Set([...active.map((a) => a.table_id), ...sibling.tables])
      let table = tableId
      if (table == null) {
        const tables = await trx.selectFrom('hall_tables').select('id').where('id', 'in', t.table_ids).orderBy('number').execute()
        table = tables.find((x) => !used.has(x.id))?.id
        if (table == null) throw conflict('match.no_free_table')
      } else if (!t.table_ids.includes(table)) throw badRequest('match.table_not_in_tournament')
      else if (used.has(table)) throw conflict('match.table_busy')
      const updated = await trx
        .updateTable('matches')
        .set({ status: 'called', table_id: table, called_at: new Date(), call_count: 1, call_responses: json({}), version: m.version + 1 })
        .where('id', '=', m.id)
        .returningAll()
        .executeTakeFirstOrThrow()
      await audit({ actorUserId: user.id, clubId: t.club_id, entity: 'match', entityId: m.id, action: 'call', after: { tableId: table } }, trx)
      return updated
    })
    const number = await db.selectFrom('hall_tables').select('number').where('id', '=', m.table_id!).executeTakeFirstOrThrow()
    await sendCall(t, m, number.number)
    void notifyNext(t).catch(() => {})
    changed(t.id, m.id)
    res.json({ ok: true, tableId: m.table_id })
  }),
)

/** Repeat the call now (also done automatically by the worker after 3 minutes without an answer). */
conductRouter.post(
  '/:id/matches/:matchId/recall',
  handler(async (req, res) => {
    const { t } = await staffTournament(req)
    const m = await matchOf(t, intParam(req, 'matchId'))
    if (m.status !== 'called') throw conflict('match.not_called')
    const updated = await db.updateTable('matches').set({ called_at: new Date(), call_count: m.call_count + 1 }).where('id', '=', m.id).returningAll().executeTakeFirstOrThrow()
    const table = await db.selectFrom('hall_tables').select('number').where('id', '=', m.table_id!).executeTakeFirstOrThrow()
    await sendCall(t, updated, table.number, true)
    changed(t.id, m.id)
    res.json({ ok: true })
  }),
)

conductRouter.post(
  '/:id/matches/:matchId/uncall',
  handler(async (req, res) => {
    const { t, user } = await staffTournament(req)
    const m = await matchOf(t, intParam(req, 'matchId'))
    if (m.status !== 'called') throw conflict('match.not_called')
    await db.updateTable('matches').set({ status: 'scheduled', table_id: null, called_at: null, call_count: 0, call_responses: json({}), version: m.version + 1 }).where('id', '=', m.id).execute()
    await audit({ actorUserId: user.id, clubId: t.club_id, entity: 'match', entityId: m.id, action: 'uncall' })
    await sendCallCancelled(t, m)
    changed(t.id, m.id)
    res.json({ ok: true })
  }),
)

/** Move a called match to another free table: the call message is edited and players get «Стол изменён». */
conductRouter.post(
  '/:id/matches/:matchId/table',
  handler(async (req, res) => {
    const { t, user } = await staffTournament(req)
    const { tableId } = parseBody(z.object({ tableId: z.number().int().positive() }), req)
    const m = await matchOf(t, intParam(req, 'matchId'))
    if (m.status !== 'called' && m.status !== 'playing') throw conflict('match.not_called')
    if (m.table_id === tableId) return void res.json({ ok: true })
    if (!t.table_ids.includes(tableId)) throw badRequest('match.table_not_in_tournament')
    const busy = await db.selectFrom('matches').select('id').where('tournament_id', 'in', await eventTournamentIds(db, t)).where('table_id', '=', tableId).where('status', 'in', ['called', 'playing']).executeTakeFirst()
    if (busy) throw conflict('match.table_busy')
    await db.updateTable('matches').set({ table_id: tableId, version: m.version + 1 }).where('id', '=', m.id).execute()
    await audit({ actorUserId: user.id, clubId: t.club_id, entity: 'match', entityId: m.id, action: 'move_table', before: { tableId: m.table_id }, after: { tableId } })
    const table = await db.selectFrom('hall_tables').select('number').where('id', '=', tableId).executeTakeFirstOrThrow()
    await sendTableChanged(t, m, table.number)
    changed(t.id, m.id)
    res.json({ ok: true })
  }),
)

conductRouter.post(
  '/:id/matches/:matchId/play',
  handler(async (req, res) => {
    const { t } = await staffTournament(req)
    const m = await matchOf(t, intParam(req, 'matchId'))
    if (m.status !== 'called') throw conflict('match.not_called')
    await db.updateTable('matches').set({ status: 'playing', started_at: new Date(), version: m.version + 1 }).where('id', '=', m.id).execute()
    changed(t.id, m.id)
    res.json({ ok: true })
  }),
)

/** No-show (M-4): the absent player loses by walkover, the match is not rated. */
conductRouter.post(
  '/:id/matches/:matchId/no-show',
  handler(async (req, res) => {
    const { t, user } = await staffTournament(req)
    const { absent } = parseBody(z.object({ absent: z.enum(['home', 'away']) }), req)
    await db.transaction().execute((trx) =>
      recordResult(trx, intParam(req, 'matchId'), { setsHome: 0, setsAway: 0, resultType: 'walkover', winner: absent === 'home' ? 'away' : 'home' }, user.id),
    )
    changed(t.id)
    res.json({ ok: true })
  }),
)

conductRouter.post(
  '/:id/matches/:matchId/correct',
  handler(async (req, res) => {
    const { t, user } = await staffTournament(req, 'organizer_only')
    const body = parseBody(scoreSchema.extend({ reason: z.string().trim().min(3).max(500) }), req)
    const impact = await db.transaction().execute((trx) => correctResult(trx, intParam(req, 'matchId'), body, body.reason, user.id))
    changed(t.id)
    res.json({ ok: true, ...impact })
  }),
)

/** Matches a correction would rebuild or keep — shown to the organiser before confirming (spec 4.4). */
conductRouter.post(
  '/:id/matches/:matchId/correct/preview',
  handler(async (req, res) => {
    const { t, user } = await staffTournament(req, 'organizer_only')
    await matchOf(t, intParam(req, 'matchId'))
    const body = parseBody(scoreSchema, req)
    res.json(await db.transaction().execute((trx) => correctResult(trx, intParam(req, 'matchId'), body, '', user.id, new Date(), { dryRun: true })))
  }),
)

async function entryOf(t: Tournament, entryId: number) {
  const entry = await db.selectFrom('entries').select('tournament_id').where('id', '=', entryId).executeTakeFirst()
  if (entry?.tournament_id !== t.id) throw notFound('entry.not_found')
}

conductRouter.post(
  '/:id/entries/:entryId/withdraw',
  handler(async (req, res) => {
    const { t, user } = await staffTournament(req)
    const { reason, mode } = parseBody(z.object({ reason: z.string().trim().max(500).optional(), mode: z.enum(['annul', 'walkover']).default('annul') }), req)
    const entryId = intParam(req, 'entryId')
    await entryOf(t, entryId)
    if (t.status === 'running') {
      if (!reason || reason.length < 3) throw badRequest('entry.reason_required')
      await db.transaction().execute((trx) => withdrawEntry(trx, entryId, user.id, reason, new Date(), mode))
    } else await db.transaction().execute((trx) => removeEntryBeforeStart(trx, t.id, entryId, user.id, reason || null))
    changed(t.id)
    bus.publish(`tournament:${t.id}`, 'tournament.entries_changed', { tournamentId: t.id })
    res.json({ ok: true })
  }),
)

/** «Мало участников»: the organiser confirms the tournament takes place anyway (no auto-cancel). */
conductRouter.post(
  '/:id/underfill-ack',
  handler(async (req, res) => {
    const { t, user } = await staffTournament(req)
    if (!['published', 'registration_closed'].includes(t.status)) throw conflict('tournament.not_editable')
    await db.updateTable('tournaments').set({ underfill_ack_at: new Date() }).where('id', '=', t.id).execute()
    await audit({ actorUserId: user.id, clubId: t.club_id, entity: 'tournament', entityId: t.id, action: 'underfill_ack' })
    res.json({ ok: true })
  }),
)

/** Replace a player who has not played yet (F-7), audited. */
conductRouter.post(
  '/:id/entries/:entryId/replace',
  handler(async (req, res) => {
    const { t, user } = await staffTournament(req)
    const { playerId, reason } = parseBody(z.object({ playerId: z.number().int().positive(), reason: z.string().trim().min(3).max(500) }), req)
    const entryId = intParam(req, 'entryId')
    await entryOf(t, entryId)
    await db.transaction().execute((trx) => replaceEntryPlayer(trx, entryId, playerId, reason, user.id))
    changed(t.id)
    bus.publish(`tournament:${t.id}`, 'tournament.entries_changed', { tournamentId: t.id })
    res.json({ ok: true })
  }),
)

/** Tables of a running tournament (F-7): a removed table must not have a match in play; a called match goes back to the queue. */
conductRouter.put(
  '/:id/tables',
  handler(async (req, res) => {
    const { t, user } = await staffTournament(req)
    const { tableIds } = parseBody(z.object({ tableIds: z.array(z.number().int().positive()).min(1).max(100) }), req)
    await db.transaction().execute(async (trx) => {
      const valid = (await trx.selectFrom('hall_tables').select('id').where('hall_id', '=', t.hall_id).where('id', 'in', tableIds).execute()).map((x) => x.id)
      if (!valid.length) throw unprocessable('tournament.no_tables')
      const removed = t.table_ids.filter((id) => !valid.includes(id))
      if (removed.length) {
        const playing = await trx.selectFrom('matches').select('id').where('tournament_id', '=', t.id).where('status', '=', 'playing').where('table_id', 'in', removed).executeTakeFirst()
        if (playing) throw conflict('tournament.table_in_play')
        await trx
          .updateTable('matches')
          .set({ status: 'scheduled', table_id: null, called_at: null, call_count: 0, call_responses: json({}) })
          .where('tournament_id', '=', t.id)
          .where('status', '=', 'called')
          .where('table_id', 'in', removed)
          .execute()
      }
      await trx.updateTable('tournaments').set({ table_ids: valid }).where('id', '=', t.id).execute()
      await audit({ actorUserId: user.id, clubId: t.club_id, entity: 'tournament', entityId: t.id, action: 'tables', before: { tableIds: t.table_ids }, after: { tableIds: valid } }, trx)
    })
    changed(t.id)
    res.json({ ok: true })
  }),
)

/**
 * Format change while running (F-7): stages already built stay exactly as they are (with their incoming transitions);
 * the change applies to stages not built yet and to match rules of unplayed matches.
 */
conductRouter.put(
  '/:id/format',
  handler(async (req, res) => {
    const { t, user } = await staffTournament(req)
    if (t.status !== 'running') throw conflict('tournament.not_running')
    const format = parseBody(formatSchema, req) as TournamentFormat
    const errors = validateFormat(format)
    if (errors.length) throw unprocessable('format.invalid', errors)
    const stored = formatSchema.parse(t.format) as TournamentFormat
    const built = (await db.selectFrom('stages').select('stage_key').where('tournament_id', '=', t.id).where('status', '<>', 'pending').execute()).map((s) => s.stage_key)
    const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, canon(x)])) : v)
    const same = (a: unknown, b: unknown) => JSON.stringify(canon(a)) === JSON.stringify(canon(b))
    for (const key of built) {
      const was = stored.stages.find((s) => s.id === key)
      const now = format.stages.find((s) => s.id === key)
      const inWas = stored.transitions.filter((x) => x.to === key)
      const inNow = format.transitions.filter((x) => x.to === key)
      if (!now || !same(was, now) || !same(inWas, inNow)) throw conflict('format.stage_started', { stage: key })
    }
    await db.updateTable('tournaments').set({ format: json(format) }).where('id', '=', t.id).execute()
    await audit({ actorUserId: user.id, clubId: t.club_id, entity: 'tournament', entityId: t.id, action: 'format_running', before: t.format, after: format })
    changed(t.id)
    res.json({ ok: true })
  }),
)

/** Early finish (M-8): unplayed matches are annulled, places so far are final. */
conductRouter.post(
  '/:id/finish-early',
  handler(async (req, res) => {
    const { t, user } = await staffTournament(req)
    const { reason } = parseBody(z.object({ reason: z.string().trim().min(3).max(500) }), req)
    await db.transaction().execute(async (trx) => {
      await finishTournament(trx, t.id, user.id, new Date(), { early: true })
      await trx.updateTable('tournaments').set({ cancelled_reason: reason }).where('id', '=', t.id).execute()
    })
    bus.publish(`tournament:${t.id}`, 'tournament.finished', { tournamentId: t.id })
    res.json({ ok: true })
  }),
)

// ---------------------------------------------------------------------------
// Player side: answers to a call, score reports (M-5)

async function playerMatch(req: Request) {
  const user = requireUser(req)
  if (!user.playerId) throw forbidden('player.profile_required')
  const t = await db.selectFrom('tournaments').selectAll().where('id', '=', intParam(req, 'id')).executeTakeFirst()
  if (!t) throw notFound('tournament.not_found')
  const m = await matchOf(t, intParam(req, 'matchId'))
  const { home, away } = await sides(m)
  const side = home?.player_id === user.playerId ? 'home' : away?.player_id === user.playerId ? 'away' : null
  if (!side) throw forbidden('match.not_your_match')
  const entryId = side === 'home' ? m.home_entry_id! : m.away_entry_id!
  return { user, t, m, side, entryId } as const
}

conductRouter.post(
  '/:id/matches/:matchId/respond',
  handler(async (req, res) => {
    const { t, m, side } = await playerMatch(req)
    const { answer, reason } = parseBody(z.object({ answer: z.enum(['delivered', 'going', 'cannot']), reason: z.string().trim().max(300).optional() }), req)
    if (m.status !== 'called' && m.status !== 'playing') throw conflict('match.not_called')
    const responses = { ...(m.call_responses as CallResponses) }
    // «delivered» never overwrites a real answer.
    if (!(answer === 'delivered' && responses[side])) responses[side] = { answer: answer as CallAnswer, reason, at: new Date().toISOString() }
    await db.updateTable('matches').set({ call_responses: json(responses) }).where('id', '=', m.id).execute()
    if (answer !== 'delivered') {
      const table = m.table_id ? await db.selectFrom('hall_tables').select('number').where('id', '=', m.table_id).executeTakeFirst() : undefined
      void refreshCallAnswer(t, m, table?.number ?? null, side, responses).catch(() => {})
    }
    changed(t.id, m.id)
    res.json({ ok: true })
  }),
)

conductRouter.post(
  '/:id/matches/:matchId/report',
  handler(async (req, res) => {
    const { t, m, side, entryId } = await playerMatch(req)
    if ((t.settings.scoreEntry ?? 'staff') !== 'players') throw forbidden('match.players_entry_off')
    if (!['called', 'playing'].includes(m.status)) throw conflict('match.not_playable')
    const body = parseBody(scoreSchema.pick({ setsHome: true, setsAway: true, games: true }), req)
    const errors = validateMatchScore(body, await rulesOfMatch(db, t.format, m))
    if (errors.length) throw unprocessable('match.invalid_score', errors)
    await db.updateTable('matches').set({ reported_score: json(body), reported_by: entryId, disputed: false }).where('id', '=', m.id).execute()
    const { home, away } = await sides(m)
    const opponent = side === 'home' ? away : home
    if (opponent?.user_id) await notify({ userId: opponent.user_id, type: 'score_confirm', urgent: true, data: { tournamentId: t.id, slug: t.slug, matchId: m.id, ...body } })
    changed(t.id, m.id)
    res.json({ ok: true })
  }),
)

conductRouter.post(
  '/:id/matches/:matchId/confirm',
  handler(async (req, res) => {
    const { user, t, m, entryId } = await playerMatch(req)
    const { agree } = parseBody(z.object({ agree: z.boolean() }), req)
    if (!m.reported_score || m.reported_by == null) throw conflict('match.nothing_to_confirm')
    if (m.reported_by === entryId) throw forbidden('match.confirm_by_opponent')
    if (agree) await db.transaction().execute((trx) => recordResult(trx, m.id, m.reported_score!, user.id))
    else await db.updateTable('matches').set({ disputed: true }).where('id', '=', m.id).execute()
    changed(t.id, m.id)
    res.json({ ok: true })
  }),
)

/** The signed-in player's current call or match (restores the popup after a reload). */
myCallsRouter.get(
  '/',
  handler(async (req, res) => {
    const user = requireUser(req)
    if (!user.playerId) return void res.json([])
    const rows = await db
      .selectFrom('matches as m')
      .innerJoin('tournaments as t', 't.id', 'm.tournament_id')
      .innerJoin('entries as e', (j) => j.on((eb) => eb.or([eb('e.id', '=', eb.ref('m.home_entry_id')), eb('e.id', '=', eb.ref('m.away_entry_id'))])))
      .leftJoin('hall_tables as ht', 'ht.id', 'm.table_id')
      .innerJoin('stages as st', 'st.id', 'm.stage_id')
      .select(['st.stage_key', 'm.stage_label', 'm.id', 'm.status', 'm.home_entry_id', 'm.away_entry_id', 'm.call_responses', 'm.reported_score', 'm.reported_by', 'e.id as my_entry', 't.id as tournament_id', 't.slug', 't.title', 't.settings', 't.format', 'ht.number as table'])
      .where('t.status', '=', 'running')
      .where('e.player_id', '=', user.playerId)
      .where('m.status', 'in', ['called', 'playing'])
      .execute()
    const result = []
    for (const r of rows) {
      const { home, away } = await sides(r)
      const side = r.my_entry === r.home_entry_id ? 'home' : 'away'
      const opponent = side === 'home' ? away : home
      result.push({
        matchId: r.id,
        tournamentId: r.tournament_id,
        slug: r.slug,
        title: r.title,
        status: r.status,
        table: r.table,
        side,
        opponent: opponent ? playerName(opponent) : null,
        myAnswer: (r.call_responses as CallResponses)[side]?.answer ?? null,
        scoreEntry: r.settings.scoreEntry ?? 'staff',
        rules: matchRulesFor(r.format, r.stage_key, r.stage_label),
        reportedScore: r.reported_score,
        reportedByMe: r.reported_by === r.my_entry,
      })
    }
    res.json(result)
  }),
)
