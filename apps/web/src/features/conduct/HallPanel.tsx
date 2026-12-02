import { useState } from 'react'
import { api } from '../../api/client.ts'
import { errorText, t } from '../../i18n/index.ts'
import { formatTime } from '../../i18n/format.ts'
import { Modal } from '../../ui/kit.tsx'
import { TournamentPlan } from '../booking/TournamentPlan.tsx'
import type { HallMatch, HallState } from './types.ts'

export const matchLabel = (m: { label: string | null }) =>
  m.label?.startsWith('group:') ? `${t.t.group} ${m.label.slice(6)}` : (m.label ?? '')

function CallState({ m, telegram }: { m: HallMatch; telegram?: HallState['telegram'] }) {
  if (m.status !== 'called') return null
  return (
    <span className="small">
      {(['home', 'away'] as const).map((s) => {
        const r = m.callResponses[s]
        const cls = r?.answer === 'going' ? 'chip--ok' : r?.answer === 'cannot' ? 'chip--bad' : 'chip--warn'
        return (
          <span key={s} className={`chip ${cls}`} title={r?.reason}>
            {m[s]?.name.split(' ')[0]}: {r ? t.conduct.call_answer[r.answer] : t.conduct.noAnswer}
            {r?.reason ? ` · ${r.reason}` : ''}
            {m[s] && telegram && telegram[m[s]!.playerId] !== 'sent' && (
              <span title={t.conduct.tgNotDeliveredHint}> · {t.conduct.tgNotDelivered}</span>
            )}
          </span>
        )
      })}
      {m.callCount > 1 && <span className="muted"> · {t.conduct.callCount(m.callCount)}</span>}
    </span>
  )
}

function TablePicker(p: {
  title: string
  tables: { id: number; number: number }[]
  onPick: (id: number) => void
  onClose: () => void
}) {
  return (
    <Modal title={p.title} onClose={p.onClose}>
      {p.tables.length ? (
        <div className="tablepick">
          {p.tables.map((x) => (
            <button key={x.id} type="button" className="button mono" onClick={() => p.onPick(x.id)}>
              {x.number}
            </button>
          ))}
        </div>
      ) : (
        <p className="empty">{t.conduct.noFreeTables}</p>
      )}
    </Modal>
  )
}

/**
 * Right-hand panel of the conduct page: tables, matches on them and the call queue of every
 * category of the tournament day, so it stays the same while the organiser switches categories.
 */
export function HallPanel(p: {
  tournamentId: number
  hall: HallState
  reload: () => void
  onScore: (m: HallMatch) => void
  onNoShow: (m: HallMatch) => void
  onMessage: (m: { ok: boolean; text: string } | null) => void
  onChanged: () => void
  open: boolean
  onToggle: () => void
}) {
  const [picking, setPicking] = useState<{ match: HallMatch; move: boolean } | null>(null)
  const d = p.hall

  const run = async (m: HallMatch, action: string, json?: unknown, ok?: string) => {
    p.onMessage(null)
    try {
      await api(`/tournaments/${m.tournamentId}/matches/${m.id}/${action}`, { method: 'POST', json })
      if (ok) p.onMessage({ ok: true, text: ok })
      p.reload()
      p.onChanged()
    } catch (e) {
      p.onMessage({ ok: false, text: errorText(e) })
    }
  }
  const onTables = d.tables.filter((x) => x.match)
  const freeTables = d.tables.filter((x) => !x.match)
  const head = (m: HallMatch) => (
    <span className="qcard__meta">
      <span className="mono">№ {m.number}</span> {matchLabel(m)}
      {m.category && <span className="chip chip--sm">{m.category}</span>}
    </span>
  )

  return (
    <>
      <button type="button" className="button conduct-board__toggle" aria-expanded={p.open} onClick={p.onToggle}>
        {p.open ? t.conduct.hide : `${t.conduct.tablesWidget} · ${onTables.length}/${d.tables.length}`}
      </button>
      <aside className="panel conduct-board__side">
        {d.attention.length > 0 && (
          <div className="stack">
            <h3>{t.conduct.attention}</h3>
            {d.attention.map((m) => (
              <div className="qcard" key={m.id}>
                {head(m)}
                <div className="qcard__actions">
                  <button className="button button--sm button--primary" onClick={() => p.onScore(m)}>
                    {t.conduct.score}
                  </button>
                </div>
                <span className="qcard__names">
                  {m.home?.name} — {m.away?.name} · {m.disputed ? t.conduct.disputed : t.conduct.reported}{' '}
                  {m.reportedScore && `${m.reportedScore.setsHome}:${m.reportedScore.setsAway}`}
                </span>
              </div>
            ))}
          </div>
        )}
        <h3>{t.conduct.tables}</h3>
        <TournamentPlan tournamentId={p.tournamentId} tables={d.tables} />
        <h3>
          {t.conduct.nowPlaying} · {onTables.length}/{d.tables.length}
        </h3>
        {onTables.map((x) => {
          const m = x.match!
          return (
            <div key={x.id} className={`tablecard tablecard--${m.status}`}>
              <div className="row row--between">
                <b className="mono">№ {x.number}</b>
                <span className="chip">{t.conduct.matchStatus[m.status]}</span>
              </div>
              <p className="small">
                {head(m)} {m.calledAt && `· ${formatTime(m.calledAt)}`}
                <br />
                {m.home?.name} — {m.away?.name}
              </p>
              <CallState m={m} telegram={d.telegram} />
              <div className="row">
                {m.status === 'called' && (
                  <>
                    <button className="button button--sm" onClick={() => void run(m, 'play')}>
                      {t.conduct.play}
                    </button>
                    <button className="button button--sm" onClick={() => void run(m, 'recall')}>
                      {t.conduct.recall}
                    </button>
                    <button className="button button--sm" onClick={() => void run(m, 'uncall')}>
                      {t.conduct.uncall}
                    </button>
                    <button className="button button--sm" onClick={() => setPicking({ match: m, move: true })}>
                      {t.adminT.moveTable}
                    </button>
                  </>
                )}
                <button className="button button--sm button--primary" onClick={() => p.onScore(m)}>
                  {t.conduct.score}
                </button>
                <button className="button button--sm" onClick={() => p.onNoShow(m)}>
                  {t.conduct.noShow}
                </button>
              </div>
            </div>
          )
        })}
        <h3>
          {t.conduct.queue} · {d.queue.length}
        </h3>
        <div className="qlist">
          {d.queue.map((q) => (
            <div className="qcard" key={q.id}>
              {head(q)}
              <span className="qcard__names">
                {q.home?.name} — {q.away?.name}
              </span>
              <div className="qcard__actions">
                {!q.waitReason && (
                  <button
                    className="button button--sm button--primary"
                    onClick={() => void run(q, 'call', { tableId: q.suggestedTableId })}
                  >
                    {t.conduct.call} → {q.suggestedTable}
                  </button>
                )}
                {q.playersFree ? (
                  <button
                    className="button button--sm"
                    disabled={!freeTables.length}
                    title={freeTables.length ? undefined : t.conduct.noFreeTables}
                    onClick={() => setPicking({ match: q, move: false })}
                  >
                    {t.conduct.call}
                  </button>
                ) : (
                  <span className="chip chip--warn">{t.conduct.wait.busy}</span>
                )}
              </div>
            </div>
          ))}
        </div>
      </aside>
      {picking && (
        <TablePicker
          title={`${picking.move ? t.adminT.moveTable : t.conduct.call} · № ${picking.match.number}`}
          tables={freeTables}
          onClose={() => setPicking(null)}
          onPick={(tableId) => {
            const { match, move } = picking
            setPicking(null)
            void (move ? run(match, 'table', { tableId }, t.adminT.tableMoved) : run(match, 'call', { tableId }))
          }}
        />
      )}
    </>
  )
}
