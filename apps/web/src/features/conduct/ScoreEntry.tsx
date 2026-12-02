import { useEffect, useState } from 'react'
import { api, ApiError } from '../../api/client.ts'
import { errorText, t } from '../../i18n/index.ts'
import { Modal } from '../../ui/kit.tsx'
import { isNetworkError } from './offline.ts'
import type { ConductMatch, Game, ScorePayload } from './types.ts'

type Rules = { winsNeeded: number; pointsToWin: number; gamePoints?: 'none' | 'optional' | 'required' }
type Row = [string, string]

const gameOk = (g: Game, to: number) => {
  const win = Math.max(g.home, g.away)
  const lose = Math.min(g.home, g.away)
  return win >= to && (lose >= to - 1 ? win - lose === 2 : win === to)
}

/**
 * Score entry (M-5): first the match score in games (3:0 … 0:3), then — optionally, or always
 * when the format demands it — the points of every game, both sides typed separately.
 * `mode: 'correct'` asks for a reason; network failures go to the offline queue.
 */
export function ScoreEntry(p: {
  match: ConductMatch
  rules: Rules
  path: string
  mode?: 'result' | 'correct' | 'report'
  onDone: () => void
  onClose: () => void
  enqueue?: (path: string, body: unknown) => void
}) {
  const { match, rules } = p
  const w = rules.winsNeeded
  const mode = rules.gamePoints ?? 'optional'
  const [sets, setSets] = useState<[number, number] | null>(null)
  const [rows, setRows] = useState<Row[]>([])
  const [retired, setRetired] = useState<'home' | 'away' | null>(null)
  const [reason, setReason] = useState('')
  const [note, setNote] = useState('')
  const [impact, setImpact] = useState<{ rebuild: number[]; kept: number[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [conflictWith, setConflictWith] = useState<{ setsHome: number; setsAway: number } | null>(null)
  const h = sets ? sets[0] : 0
  const a = sets ? sets[1] : 0
  const rowCount = retired ? 2 * w - 1 : h + a
  const shown = Array.from({ length: rowCount }, (_, i): Row => rows[i] ?? ['', ''])
  const filled = shown.filter((r) => r[0] !== '' && r[1] !== '')
  const games: Game[] = filled.map((r) => ({ home: Number(r[0]), away: Number(r[1]) }))
  const bad = (r: Row) =>
    r[0] !== '' && r[1] !== '' && !gameOk({ home: Number(r[0]), away: Number(r[1]) }, rules.pointsToWin)
  const anyBad = shown.some(bad)
  const partial = shown.some((r) => (r[0] === '') !== (r[1] === ''))
  const complete = filled.length === rowCount
  // Games must add up to the picked score, and no game may follow the deciding one.
  const consistent = (() => {
    let x = 0
    let y = 0
    for (const g of games) {
      if (x === w || y === w) return false
      if (g.home > g.away) x++
      else y++
    }
    return x === h && y === a
  })()
  const mismatch = !retired && complete && !anyBad && games.length > 0 && !consistent
  const needGames = mode === 'required'
  // A retirement keeps the games that were actually played, so it does not need a full set.
  const ready = retired
    ? !anyBad && !partial
    : Boolean(sets) && !anyBad && !partial && (games.length === 0 ? !needGames : complete && consistent)
  const rowsKey = JSON.stringify(rows)
  useEffect(() => setImpact(null), [h, a, retired, rowsKey])

  const pickScore = (x: number, y: number) => {
    setSets([x, y])
    setRows([])
  }
  const setCell = (i: number, side: 0 | 1, v: string) => {
    const next = shown.map((r): Row => [r[0], r[1]])
    next[i]![side] = v.replace(/\D/g, '').slice(0, 2)
    setRows(next)
  }

  const save = async () => {
    const body: ScorePayload & { reason?: string } = retired
      ? { setsHome: h, setsAway: a, games, resultType: 'retired', winner: retired === 'home' ? 'away' : 'home' }
      : { setsHome: h, setsAway: a, games, resultType: 'normal' }
    if (p.mode !== 'correct' && p.mode !== 'report') body.version = match.version
    if (p.mode === 'correct') body.reason = reason
    if (retired && note.trim()) body.note = note.trim()
    setError(null)
    try {
      // Correction: first show which dependent matches are rebuilt and which stay (spec 4.4).
      if (p.mode === 'correct' && !impact) {
        setImpact(await api<{ rebuild: number[]; kept: number[] }>(`${p.path}/preview`, { method: 'POST', json: body }))
        return
      }
      await api(p.path, { method: 'POST', json: p.mode === 'report' ? { setsHome: h, setsAway: a, games } : body })
      p.onDone()
    } catch (e) {
      if (e instanceof ApiError && e.code === 'match.already_recorded')
        setConflictWith(e.details as { setsHome: number; setsAway: number })
      else if (p.enqueue && isNetworkError(e)) {
        p.enqueue(p.path, body)
        p.onDone()
      } else setError(errorText(e))
    }
  }

  const name = (s: 'home' | 'away') => match[s]?.name ?? '—'
  const scores: [number, number][] = [
    ...Array.from({ length: w }, (_, l): [number, number] => [w, l]),
    ...Array.from({ length: w }, (_, l): [number, number] => [w - 1 - l, w]),
  ]

  return (
    <Modal title={`${t.conduct.score} · № ${match.number}`} onClose={p.onClose}>
      <div className="score">
        <div className="score__board">
          <span>{name('home')}</span>
          <b className="mono">
            {h} : {a}
          </b>
          <span>{name('away')}</span>
        </div>
        {conflictWith && (
          <p className="note note--error">
            {t.conduct.conflict}. {t.conduct.current}: {conflictWith.setsHome}:{conflictWith.setsAway}
          </p>
        )}

        <div className="score__step">
          <h3>
            <i>1</i>
            {t.conduct.stepSets}
          </h3>
          <div className="score__points">
            {scores.map(([x, y]) => (
              <button
                key={`${x}-${y}`}
                type="button"
                className={`button${sets && sets[0] === x && sets[1] === y ? ' button--primary' : ''}`}
                onClick={() => pickScore(x, y)}
              >
                {x}:{y}
              </button>
            ))}
          </div>
        </div>

        {rowCount > 0 && mode !== 'none' && (
          <div className="score__step">
            <h3>
              <i>2</i>
              {needGames ? t.conduct.stepGames : t.conduct.stepGamesOptional}
            </h3>
            <div className="score__sets">
              {shown.map((r, i) => (
                <div key={i} className={`score__set${bad(r) ? ' is-bad' : ''}`}>
                  <small>{i + 1}</small>
                  {([0, 1] as const).map((side) => (
                    <input
                      key={side}
                      inputMode="numeric"
                      className="mono"
                      value={r[side]}
                      aria-label={`${i + 1} · ${name(side === 0 ? 'home' : 'away')}`}
                      aria-invalid={bad(r) || undefined}
                      onChange={(e) => setCell(i, side, e.target.value)}
                    />
                  ))}
                </div>
              ))}
            </div>
            {anyBad && <p className="small note note--error">{t.conduct.gameInvalid}</p>}
            {mismatch && <p className="small note note--error">{t.conduct.gamesMismatch}</p>}
            {filled.length > 0 && (
              <div>
                <button type="button" className="button button--sm button--ghost" onClick={() => setRows([])}>
                  {t.conduct.clearGames}
                </button>
              </div>
            )}
          </div>
        )}

        {p.mode !== 'report' && (
          <details>
            <summary className="small muted">{t.conduct.retiredOpt}</summary>
            <div className="row">
              {(['home', 'away'] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`button${retired === s ? ' button--danger' : ''}`}
                  onClick={() => setRetired(retired === s ? null : s)}
                >
                  {name(s)} — {t.conduct.retired}
                </button>
              ))}
            </div>
            {retired && (
              <>
                <p className="small muted">{t.conduct.retiredHint}</p>
                <input
                  placeholder={t.conduct.retiredNote}
                  value={note}
                  maxLength={200}
                  onChange={(e) => setNote(e.target.value)}
                />
              </>
            )}
          </details>
        )}
        {p.mode === 'correct' && (
          <input
            placeholder={t.conduct.correctReason}
            value={reason}
            onChange={(e) => {
              setReason(e.target.value)
              setImpact(null)
            }}
          />
        )}
        {impact && (
          <div className="note">
            {impact.rebuild.length || impact.kept.length ? (
              <>
                {impact.rebuild.length > 0 && (
                  <p>{t.conduct.impactRebuild(impact.rebuild.map((n) => `№ ${n}`).join(', '))}</p>
                )}
                {impact.kept.length > 0 && <p>{t.conduct.impactKept(impact.kept.map((n) => `№ ${n}`).join(', '))}</p>}
              </>
            ) : (
              <p>{t.conduct.impactNone}</p>
            )}
          </div>
        )}
        {error && <p className="note note--error">{error}</p>}
        <div className="row">
          <button
            className="button"
            type="button"
            onClick={() => {
              setRows([])
              setSets(null)
              setRetired(null)
              setImpact(null)
            }}
          >
            {t.conduct.clear}
          </button>
          <button
            className="button button--primary"
            type="button"
            disabled={!ready || (p.mode === 'correct' && reason.trim().length < 3)}
            onClick={() => void save()}
          >
            {p.mode === 'correct' && impact ? t.conduct.confirmCorrect : t.conduct.save}
          </button>
        </div>
      </div>
    </Modal>
  )
}
