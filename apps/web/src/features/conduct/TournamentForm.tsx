// Tournament editor (T-1…T-4, F-1…F-5): a four-step constructor — basics, tournament format,
// team meeting format, payment and the rest — with a live preview of matches and duration.

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router'
import type { FormEvent, ReactNode } from 'react'
import { utcToZoned, zonedToUtc } from '@nomad/shared'
import { api } from '../../api/client.ts'
import type { FormatOption, FormatPreview, Hall, TournamentCategory } from '../../api/types.ts'
import { useApi } from '../../app/hooks.ts'
import { errorText, t } from '../../i18n/index.ts'
import { formatDuration, formatTime, localDate, parseHhmm, hhmm, restrictionLabel } from '../../i18n/format.ts'
import { Field, StatusChip } from '../../ui/kit.tsx'
import {
  MeetingFormatBuilder,
  READY_SCHEMES,
  emptyCustomScheme,
  isCustomScheme,
  slotName,
  validateScheme,
} from '../teams/MeetingFormat.tsx'
import type { MeetingScheme } from '../teams/MeetingFormat.tsx'
import { ask } from '../../ui/dialogs.tsx'

type Rules = { winsNeeded: number; pointsToWin: number; gamePoints: 'none' | 'optional' | 'required' }
type StageMatch = { match?: Partial<Rules>; rounds?: { semifinal?: Partial<Rules>; final?: Partial<Rules> } }
type Stage = StageMatch &
  (
    | {
        id: string
        kind: 'groups'
        name: string
        groupSize: number
        seeding: 'snake' | 'even' | 'rating' | 'random' | 'manual'
        separateClubs?: boolean
      }
    | { id: string; kind: 'round_robin'; name: string }
    | { id: string; kind: 'single_elim'; name: string; thirdPlace: 'match' | 'shared' }
    | { id: string; kind: 'all_places'; name: string; eliminateAfter?: number | null }
    | { id: string; kind: 'minus2'; name: string; scheme?: 'long32'; eliminateAfter?: number | null }
    | { id: string; kind: 'mixed'; name: string; lowerRounds: number; eliminateAfter?: number | null }
  )
type Rule =
  | { by: 'places'; places: number[] }
  | { by: 'top'; count: number }
  | { by: 'all' }
  | { by: 'best_of_place'; place: number; count: number }
export type Format = {
  version: 1
  template: string
  stages: Stage[]
  transitions: { from: string; to: string; rule: Rule }[]
  placement: { stage: string; who: 'all' | 'not_advanced' }[]
  match: Rules
  groupPoints: { win: number; loss: number; walkover: number }
  tiebreaks: string[]
  restMinutes: number
}
type Settings = {
  scoreEntry?: 'staff' | 'players'
  checkinWindowMinutes?: number
  restMinutes?: number
  sameDayRegistration?: boolean
  requireCheckin?: boolean
  waitlist?: boolean
  meeting?: MeetingScheme
}
export type TournamentInput = {
  id?: number
  status?: string
  type?: string
  template?: string
  title?: string
  categoryName?: string | null
  startsAt?: string
  registrationClosesAt?: string | null
  maxParticipants?: number
  minParticipants?: number
  fee?: number
  description?: string
  restrictions?: {
    ratingMin?: number | null
    ratingMax?: number | null
    gender?: 'm' | 'f' | null
    ageMin?: number | null
    ageMax?: number | null
    ratingSumMax?: number | null
  }
  refundRules?: { hoursBefore: number; percent: number }[]
  settings?: Settings
  tableIds?: number[]
  seriesId?: number | null
  format?: Format
  ratingCoefficient?: number
}
type ClubTemplate = { id: number; name: string; format: Format }
type StepId = 'basics' | 'format' | 'meeting' | 'payment'

const KINDS = ['groups', 'round_robin', 'single_elim', 'all_places', 'minus2', 'mixed'] as const
const isBracket = (kind: string) =>
  kind === 'single_elim' || kind === 'all_places' || kind === 'minus2' || kind === 'mixed'
const TIEBREAKS = ['h2h_points', 'h2h_sets_ratio', 'h2h_points_ratio', 'rating', 'lots']
const TZ = 'Asia/Almaty'
const CLOSE_HOURS = [0, 2, 6, 12, 24, 48, 72]

function newStage(kind: (typeof KINDS)[number], index: number): Stage {
  const id = `s${index + 1}`
  const name = t.ctor.kind[kind]!
  if (kind === 'groups') return { id, kind, name, groupSize: 4, seeding: 'snake', separateClubs: true }
  if (kind === 'single_elim') return { id, kind, name, thirdPlace: 'match' }
  if (kind === 'mixed') return { id, kind, name, lowerRounds: 2 }
  return { id, kind, name }
}

/** Keeps transitions and final placement consistent after the stage list changed. */
function normalize(f: Format): Format {
  const ids = f.stages.map((s) => s.id)
  const transitions = f.transitions.filter(
    (x) => ids.includes(x.from) && ids.includes(x.to) && ids.indexOf(x.to) > ids.indexOf(x.from),
  )
  f.stages.forEach((s, i) => {
    if (i > 0 && !transitions.some((x) => x.to === s.id)) {
      const from = [...f.stages.slice(0, i)].reverse().find((p) => p.kind === 'groups' || p.kind === 'round_robin')
      if (from) transitions.push({ from: from.id, to: s.id, rule: { by: 'top', count: 8 } })
    }
  })
  const placement: Format['placement'] = [
    ...f.stages.filter((s) => isBracket(s.kind)).map((s) => ({ stage: s.id, who: 'all' as const })),
    ...f.stages
      .filter(
        (s) =>
          (s.kind === 'groups' || s.kind === 'round_robin') &&
          !transitions.some((x) => x.from === s.id && x.rule.by === 'all'),
      )
      .map((s) => ({
        stage: s.id,
        who: (transitions.some((x) => x.from === s.id) ? 'not_advanced' : 'all') as 'all' | 'not_advanced',
      })),
  ]
  return { ...f, template: 'custom', transitions, placement }
}

/** Override select: empty value = inherit from the tournament setting. */
function Override({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: string | number | undefined
  options: [string, string][]
  onChange: (v: string | undefined) => void
}) {
  return (
    <label className="small">
      {label}{' '}
      <select value={value ?? ''} onChange={(e) => onChange(e.target.value || undefined)}>
        <option value="">{t.ctor.inherit}</option>
        {options.map(([k, v]) => (
          <option key={k} value={k}>
            {v}
          </option>
        ))}
      </select>
    </label>
  )
}

const WINS: [string, string][] = [2, 3, 4].map((n) => [String(n), `${n} (bo${n * 2 - 1})`])

function StageMatchEditor({ stage, onChange }: { stage: Stage; onChange: (patch: StageMatch) => void }) {
  const bracket = isBracket(stage.kind)
  const clean = (r: Partial<Rules>) => (Object.values(r).some((v) => v != null) ? r : undefined)
  const setMatch = (patch: Partial<Rules>) => onChange({ match: clean({ ...stage.match, ...patch }) })
  const setRound = (round: 'semifinal' | 'final', wins: string | undefined) =>
    onChange({ rounds: { ...stage.rounds, [round]: wins ? { winsNeeded: Number(wins) } : undefined } })
  return (
    <div className="row">
      <Override
        label={t.ctor.winsNeeded}
        value={stage.match?.winsNeeded}
        options={WINS}
        onChange={(v) => setMatch({ winsNeeded: v ? Number(v) : undefined })}
      />
      <Override
        label={t.ctor.gamePoints}
        value={stage.match?.gamePoints}
        options={Object.entries(t.ctor.gamePointsMode)}
        onChange={(v) => setMatch({ gamePoints: v as Rules['gamePoints'] | undefined })}
      />
      {bracket && (
        <Override
          label={t.ctor.semifinal}
          value={stage.rounds?.semifinal?.winsNeeded}
          options={WINS}
          onChange={(v) => setRound('semifinal', v)}
        />
      )}
      {bracket && (
        <Override
          label={t.ctor.final}
          value={stage.rounds?.final?.winsNeeded}
          options={WINS}
          onChange={(v) => setRound('final', v)}
        />
      )}
    </div>
  )
}

function FormatBuilder({ format, onChange }: { format: Format; onChange: (f: Format) => void }) {
  const set = (f: Partial<Format>) => onChange(normalize({ ...format, ...f }))
  const setStage = (i: number, patch: Partial<Stage>) =>
    set({ stages: format.stages.map((s, k) => (k === i ? ({ ...s, ...patch } as Stage) : s)) })
  const move = (i: number) =>
    set({
      stages: format.stages.map((s, k) => (k === i - 1 ? format.stages[i]! : k === i ? format.stages[i - 1]! : s)),
    })
  const gp = format.groupPoints
  const setRule = (to: string, rule: Rule) =>
    set({ transitions: format.transitions.map((x) => (x.to === to ? { ...x, rule } : x)) })
  return (
    <div className="stack ctor">
      {format.stages.map((s, i) => {
        const incoming = format.transitions.find((x) => x.to === s.id)
        return (
          <div className="ctor__stage" key={s.id}>
            <div className="row">
              <b>{i + 1}.</b>
              <select
                value={s.kind}
                onChange={(e) =>
                  set({
                    stages: format.stages.map((x, k) =>
                      k === i ? { ...newStage(e.target.value as Stage['kind'], i), id: x.id } : x,
                    ),
                  })
                }
                style={{ width: 'auto' }}
              >
                {KINDS.map((k) => (
                  <option key={k} value={k}>
                    {t.ctor.kind[k]}
                  </option>
                ))}
              </select>
              <input
                value={s.name}
                onChange={(e) => setStage(i, { name: e.target.value })}
                aria-label={t.m.name}
                style={{ width: 'auto', flex: '1 1 160px' }}
              />
              {i > 0 && (
                <button type="button" className="button button--sm" aria-label={t.ctor.moveUp} onClick={() => move(i)}>
                  {t.ctor.up}
                </button>
              )}
              {format.stages.length > 1 && (
                <button
                  type="button"
                  className="button button--sm"
                  onClick={() => set({ stages: format.stages.filter((_, k) => k !== i) })}
                >
                  {t.ctor.remove}
                </button>
              )}
            </div>
            {s.kind === 'groups' && (
              <div className="row">
                <label className="small">
                  {t.ctor.groupSize}
                  <input
                    type="number"
                    min={3}
                    max={8}
                    value={s.groupSize}
                    onChange={(e) => setStage(i, { groupSize: Number(e.target.value) })}
                  />
                </label>
                <select
                  value={s.seeding}
                  onChange={(e) => setStage(i, { seeding: e.target.value as 'snake' })}
                  style={{ width: 'auto' }}
                >
                  {Object.entries(t.ctor.seeding).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={s.separateClubs !== false}
                    onChange={(e) => setStage(i, { separateClubs: e.target.checked })}
                  />{' '}
                  {t.ctor.separateClubs}
                </label>
              </div>
            )}
            {s.kind === 'single_elim' && (
              <select
                value={s.thirdPlace}
                onChange={(e) => setStage(i, { thirdPlace: e.target.value as 'match' })}
                style={{ width: 'auto' }}
              >
                {Object.entries(t.ctor.thirdPlace).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            )}
            {(s.kind === 'all_places' || s.kind === 'minus2' || s.kind === 'mixed') && (
              <div className="row small">
                {s.kind === 'minus2' && (
                  <label className="row">
                    {t.ctor.scheme}
                    <select
                      value={s.scheme ?? ''}
                      style={{ width: 'auto' }}
                      onChange={(e) => setStage(i, { scheme: e.target.value === 'long32' ? 'long32' : undefined })}
                    >
                      <option value="">{t.ctor.schemeGeneric}</option>
                      <option value="long32">{t.ctor.schemeLong32}</option>
                    </select>
                  </label>
                )}
                {s.kind === 'mixed' && (
                  <label className="row">
                    {t.ctor.lowerRounds}
                    <input
                      type="number"
                      min={1}
                      max={6}
                      value={s.lowerRounds}
                      style={{ width: 70 }}
                      onChange={(e) =>
                        setStage(i, { lowerRounds: Math.min(6, Math.max(1, Number(e.target.value) || 1)) })
                      }
                    />
                  </label>
                )}
                <label className="row">
                  {t.ctor.eliminateAfter}
                  <select
                    value={s.eliminateAfter ?? ''}
                    style={{ width: 'auto' }}
                    onChange={(e) => setStage(i, { eliminateAfter: e.target.value ? Number(e.target.value) : null })}
                  >
                    <option value="">{t.ctor.eliminateOff}</option>
                    {[1, 2, 3].map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
            <StageMatchEditor stage={s} onChange={(patch) => setStage(i, patch)} />
            {incoming && (
              <div className="row small">
                <span className="muted">
                  {t.ctor.who} ({format.stages.find((x) => x.id === incoming.from)?.name}):
                </span>
                <select
                  value={incoming.rule.by}
                  style={{ width: 'auto' }}
                  onChange={(e) => {
                    const by = e.target.value
                    setRule(
                      s.id,
                      by === 'places'
                        ? { by, places: [1, 2] }
                        : by === 'all'
                          ? { by }
                          : by === 'best_of_place'
                            ? { by, place: 3, count: 2 }
                            : { by: 'top', count: 8 },
                    )
                  }}
                >
                  {Object.entries(t.ctor.rule).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
                {incoming.rule.by === 'places' && (
                  <input
                    aria-label={t.ctor.places}
                    defaultValue={incoming.rule.places.join(',')}
                    onBlur={(e) =>
                      setRule(s.id, {
                        by: 'places',
                        places: e.target.value
                          .split(',')
                          .map((x) => Number(x.trim()))
                          .filter((n) => n > 0),
                      })
                    }
                  />
                )}
                {(incoming.rule.by === 'top' || incoming.rule.by === 'best_of_place') && (
                  <input
                    type="number"
                    min={1}
                    max={128}
                    aria-label={t.ctor.count}
                    value={incoming.rule.count}
                    onChange={(e) =>
                      setRule(s.id, {
                        ...(incoming.rule as { by: 'top'; count: number }),
                        count: Number(e.target.value),
                      })
                    }
                  />
                )}
                {incoming.rule.by === 'best_of_place' && (
                  <input
                    type="number"
                    min={1}
                    max={8}
                    aria-label={t.ctor.place}
                    value={incoming.rule.place}
                    onChange={(e) =>
                      setRule(s.id, {
                        ...(incoming.rule as { by: 'best_of_place'; place: number; count: number }),
                        place: Number(e.target.value),
                      })
                    }
                  />
                )}
              </div>
            )}
          </div>
        )
      })}
      <div className="row">
        {KINDS.map((k) => (
          <button
            key={k}
            type="button"
            className="button button--sm"
            onClick={() =>
              set({ stages: [...format.stages, newStage(k, format.stages.length + Math.floor(Math.random() * 1000))] })
            }
          >
            + {t.ctor.kind[k]}
          </button>
        ))}
      </div>
      <h3>{t.ctor.groupPoints}</h3>
      <div className="row">
        {(['win', 'loss', 'walkover'] as const).map((k) => (
          <label className="small" key={k}>
            {t.ctor.groupPointsFor[k]}{' '}
            <input
              type="number"
              min={0}
              max={10}
              value={gp[k]}
              onChange={(e) => set({ groupPoints: { ...gp, [k]: Number(e.target.value) } })}
            />
          </label>
        ))}
      </div>
      <h3>{t.ctor.tiebreaks}</h3>
      <ol className="small">
        {format.tiebreaks.map((tb, i) => (
          <li key={tb}>
            {t.ctor.tiebreak[tb]}{' '}
            {i > 0 && (
              <button
                type="button"
                className="button button--sm"
                onClick={() =>
                  set({
                    tiebreaks: format.tiebreaks.map((x, k) =>
                      k === i - 1 ? tb : k === i ? format.tiebreaks[i - 1]! : x,
                    ),
                  })
                }
              >
                {t.ctor.up}
              </button>
            )}{' '}
            {format.tiebreaks.length > 1 && (
              <button
                type="button"
                className="button button--sm"
                onClick={() => set({ tiebreaks: format.tiebreaks.filter((x) => x !== tb) })}
              >
                {t.ctor.off}
              </button>
            )}
          </li>
        ))}
      </ol>
      <div className="row">
        {TIEBREAKS.filter((x) => !format.tiebreaks.includes(x)).map((x) => (
          <button
            key={x}
            type="button"
            className="button button--sm"
            onClick={() => set({ tiebreaks: [...format.tiebreaks, x] })}
          >
            + {t.ctor.tiebreak[x]}
          </button>
        ))}
      </div>
    </div>
  )
}

/** Rating / age limit: a switch for «not needed» and a from–to pair behind it. */
function LimitBlock({
  label,
  on,
  onToggle,
  children,
}: {
  label: string
  on: boolean
  onToggle: (v: boolean) => void
  children: ReactNode
}) {
  return (
    <fieldset className="field--wide">
      <legend>{label}</legend>
      <div className="stack">
        <label className="switch">
          <input type="checkbox" checked={!on} onChange={(e) => onToggle(!e.target.checked)} />
          {t.wiz.noLimit}
        </label>
        {on && <div className="form form--cols">{children}</div>}
      </div>
    </fieldset>
  )
}

type BracketKind = 'all_places' | 'single_elim' | 'minus2'
export type TplParams = { groupSize: number; perGroup: number; upper: BracketKind; lower: BracketKind }
const DEFAULT_PARAMS: TplParams = { groupSize: 4, perGroup: 2, upper: 'all_places', lower: 'all_places' }
const DEFAULT_TEMPLATE = 'groups_places1'
const GROUPED = ['groups_places1', 'groups_places2', 'groups_two']
const LEGACY = ['gs1', 'gs2', 'gs3', 'groups_main_consolation', 'long32']
const startTemplate = (id?: string) => (!id || LEGACY.includes(id) ? DEFAULT_TEMPLATE : id)
const paramsBody = (template: string, p: TplParams) =>
  GROUPED.includes(template)
    ? {
        groupSize: p.groupSize,
        perGroup: p.perGroup,
        ...(template === 'groups_two' && { upper: p.upper, lower: p.lower }),
      }
    : {}

/** Group size and who goes on, for the «группы → сетка» templates. */
function TemplateParamsFields(p: { template: string; params: TplParams; onChange: (v: TplParams) => void }) {
  if (!GROUPED.includes(p.template)) return null
  const set = (patch: Partial<TplParams>) => p.onChange({ ...p.params, ...patch })
  const two = p.template === 'groups_two'
  const kinds: BracketKind[] = ['all_places', 'minus2', 'single_elim']
  return (
    <>
      <Field label={t.ctor.groupSize}>
        <input
          type="number"
          min={3}
          max={8}
          value={p.params.groupSize}
          onChange={(e) => set({ groupSize: Number(e.target.value) })}
        />
      </Field>
      <Field label={two ? t.ctor.perGroupUpper : t.ctor.perGroup}>
        <input
          type="number"
          min={1}
          max={Math.max(1, p.params.groupSize - 1)}
          value={p.params.perGroup}
          onChange={(e) => set({ perGroup: Number(e.target.value) })}
        />
      </Field>
      {two &&
        (['upper', 'lower'] as const).map((k) => (
          <Field key={k} label={k === 'upper' ? t.ctor.upperKind : t.ctor.lowerKind}>
            <select value={p.params[k]} onChange={(e) => set({ [k]: e.target.value as BracketKind })}>
              {kinds.map((x) => (
                <option key={x} value={x}>
                  {t.ctor.kind[x]}
                </option>
              ))}
            </select>
          </Field>
        ))}
    </>
  )
}

/** One category of a tournament day, as edited in the category window. */
export type CategoryDraft = {
  id?: number
  name: string
  time: string
  type: string
  gender: '' | 'm' | 'f'
  max: number
  ratingMin: number | null
  ratingMax: number | null
  ageMin: number | null
  ageMax: number | null
  template: string
  params: TplParams
  /** Custom or fine-tuned format; null — built from the template on the server. */
  format: Format | null
  winsNeeded: number
}

export const newCategory = (time = '11:00'): CategoryDraft => ({
  name: '',
  time,
  type: 'singles',
  gender: '',
  max: 16,
  ratingMin: null,
  ratingMax: null,
  ageMin: null,
  ageMax: null,
  template: DEFAULT_TEMPLATE,
  params: DEFAULT_PARAMS,
  format: null,
  winsNeeded: 3,
})

/** API fields of a category (time, restrictions, size and format). */
export function categoryBody(c: CategoryDraft, date: string, match?: Partial<Rules>) {
  const rules = { ...match, winsNeeded: c.winsNeeded }
  return {
    startsAt: zonedToUtc(date, parseHhmm(c.time), TZ).toISOString(),
    maxParticipants: c.max,
    restrictions: {
      ratingMin: c.ratingMin,
      ratingMax: c.ratingMax,
      gender: c.gender || null,
      ageMin: c.ageMin,
      ageMax: c.ageMax,
    },
    ...(c.format
      ? { format: { ...c.format, match: { ...c.format.match, ...rules } } }
      : { template: c.template, templateParams: { match: rules, ...paramsBody(c.template, c.params) } }),
  }
}

/** Category window: name, time, restrictions, size and format in one place. */
export function CategoryModal(p: {
  initial: CategoryDraft
  main?: boolean
  /** Existing category: its kind (singles / pairs / teams) is fixed. */
  fixedType?: boolean
  tables: number
  onSave: (c: CategoryDraft) => Promise<string | null>
  onClose: () => void
}) {
  const [c, setC] = useState<CategoryDraft>(p.initial)
  const [ratingOn, setRatingOn] = useState(c.ratingMin != null || c.ratingMax != null)
  const [ageOn, setAgeOn] = useState(c.ageMin != null || c.ageMax != null)
  const [generated, setGenerated] = useState<(FormatPreview & { format: Format }) | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const formats = useApi<FormatOption[]>('/formats')
  const set = (patch: Partial<CategoryDraft>) => setC((x) => ({ ...x, ...patch }))
  const custom = c.template === 'custom'
  const showBuilder = custom || GROUPED.includes(c.template)

  useEffect(() => {
    if (c.max < 2) return
    let alive = true
    const id = setTimeout(() => {
      const body =
        c.format && custom
          ? { format: c.format, players: c.max, tables: p.tables }
          : {
              template: custom ? DEFAULT_TEMPLATE : c.template,
              params: paramsBody(c.template, c.params),
              players: c.max,
              tables: Math.max(1, p.tables),
            }
      api<FormatPreview & { format: Format }>('/formats/preview', { method: 'POST', json: body })
        .then((r) => alive && setGenerated(r))
        .catch(() => alive && setGenerated(null))
    }, 300)
    return () => {
      alive = false
      clearTimeout(id)
    }
  }, [c.template, c.max, JSON.stringify(c.params), custom && JSON.stringify(c.format)])

  const builderFormat =
    c.format ?? (generated && (custom || generated.format.template === c.template) ? generated.format : null)

  const save = async () => {
    if (!p.main && c.name.trim().length < 2) return setError(t.cat.nameRequired)
    setBusy(true)
    setError(null)
    const err = await p.onSave({
      ...c,
      name: c.name.trim(),
      ratingMin: ratingOn ? c.ratingMin : null,
      ratingMax: ratingOn ? c.ratingMax : null,
      ageMin: ageOn ? c.ageMin : null,
      ageMax: ageOn ? c.ageMax : null,
      format: custom ? builderFormat : c.format,
    })
    setBusy(false)
    if (err) setError(err)
  }
  const num = (v: string) => (v === '' ? null : Number(v))

  return createPortal(
    <div className="modal modal--wide" role="dialog" aria-modal="true" aria-label={t.cat.edit}>
      <div className="panel">
        <div className="panel__head">
          <h2>{p.initial.id || p.initial.name ? t.cat.edit : t.cat.new}</h2>
          <button type="button" className="button button--sm" onClick={p.onClose}>
            {t.common.close}
          </button>
        </div>
        <div className="form form--cols">
          <Field label={t.cat.name} wide>
            <input
              value={c.name}
              maxLength={100}
              placeholder={p.main ? t.cat.main : undefined}
              onChange={(e) => set({ name: e.target.value })}
            />
          </Field>
          <Field label={t.cat.time}>
            <input type="time" required value={c.time} onChange={(e) => set({ time: e.target.value })} />
          </Field>
          <Field label={t.wiz.kind}>
            <select value={c.type} disabled={p.fixedType} onChange={(e) => set({ type: e.target.value })}>
              <option value="singles">{t.doubles.singles}</option>
              <option value="doubles">{t.teams.pair}</option>
              <option value="team">{t.teams.team}</option>
            </select>
          </Field>
          <Field label={t.ctor.gender}>
            <select value={c.gender} onChange={(e) => set({ gender: e.target.value as CategoryDraft['gender'] })}>
              <option value="">{t.ctor.genderAny}</option>
              <option value="m">{t.ctor.genderValue.m}</option>
              <option value="f">{t.ctor.genderValue.f}</option>
            </select>
          </Field>
          <Field label={t.m.max}>
            <input
              type="number"
              min={4}
              max={256}
              value={c.max}
              onChange={(e) => set({ max: Number(e.target.value) })}
            />
          </Field>
          <LimitBlock label={t.wiz.ratingLimit} on={ratingOn} onToggle={setRatingOn}>
            <Field label={t.m.ratingFrom}>
              <input
                type="number"
                min={0}
                max={3000}
                value={c.ratingMin ?? ''}
                placeholder="—"
                onChange={(e) => set({ ratingMin: num(e.target.value) })}
              />
            </Field>
            <Field label={t.m.ratingTo}>
              <input
                type="number"
                min={0}
                max={3000}
                value={c.ratingMax ?? ''}
                placeholder="—"
                onChange={(e) => set({ ratingMax: num(e.target.value) })}
              />
            </Field>
          </LimitBlock>
          <LimitBlock label={t.wiz.ageLimit} on={ageOn} onToggle={setAgeOn}>
            <Field label={t.ctor.ageFrom}>
              <input
                type="number"
                min={5}
                max={100}
                value={c.ageMin ?? ''}
                placeholder="—"
                onChange={(e) => set({ ageMin: num(e.target.value) })}
              />
            </Field>
            <Field label={t.ctor.ageTo}>
              <input
                type="number"
                min={5}
                max={100}
                value={c.ageMax ?? ''}
                placeholder="—"
                onChange={(e) => set({ ageMax: num(e.target.value) })}
              />
            </Field>
          </LimitBlock>
          <Field label={t.cat.format} wide>
            <select
              value={c.template}
              onChange={(e) =>
                set({ template: e.target.value, format: e.target.value === 'custom' ? builderFormat : null })
              }
            >
              {formats.data?.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
              <option value="custom">⚙ {t.ctor.custom}</option>
            </select>
          </Field>
          <TemplateParamsFields
            template={c.template}
            params={c.params}
            onChange={(params) => set({ params, format: null })}
          />
          <Field label={t.ctor.winsNeeded}>
            <select value={c.winsNeeded} onChange={(e) => set({ winsNeeded: Number(e.target.value) })}>
              {[2, 3, 4].map((n) => (
                <option key={n} value={n}>
                  {n} (bo{n * 2 - 1})
                </option>
              ))}
            </select>
          </Field>
          {showBuilder && builderFormat && (
            <div className="field--wide">
              <FormatBuilder format={builderFormat} onChange={(format) => set({ format })} />
            </div>
          )}
          {generated && (
            <p className="field--wide small muted">
              {generated.estimate.totalMatches} {t.t.matches} · ≈ {formatDuration(generated.estimate.minutes)}
            </p>
          )}
        </div>
        {error && <p className="note note--error">{error}</p>}
        <div className="row">
          <button
            type="button"
            className="button button--primary"
            disabled={busy || !c.time}
            onClick={() => void save()}
          >
            {t.common.save}
          </button>
          <button type="button" className="button" onClick={p.onClose}>
            {t.common.cancel}
          </button>
        </div>
      </div>
    </div>,
    document.querySelector('.app') ?? document.body,
  )
}

export type CategoryRow = {
  key: string | number
  name: ReactNode
  time: string
  limits: string | null
  extra?: ReactNode
  removable: boolean
}

/** Categories of a tournament day: one row each, with edit and remove buttons. */
export function CategoryTable(p: {
  rows: CategoryRow[]
  onAdd?: () => void
  onEdit: (i: number) => void
  onRemove: (i: number) => void
}) {
  return (
    <fieldset className="field--wide">
      <legend>{t.cat.title}</legend>
      <div className="stack">
        <div className="catlist">
          {p.rows.map((r, i) => (
            <div className="catlist__row" key={r.key}>
              <span className="mono muted">{i + 1}</span>
              <b>{r.name}</b>
              <span className="small muted">{r.limits ?? t.t.noLimits}</span>
              {r.extra}
              <span className="mono">{r.time}</span>
              <button type="button" className="button button--sm" aria-label={t.cat.edit} onClick={() => p.onEdit(i)}>
                ✎
              </button>
              <button
                type="button"
                className="button button--sm button--ghost"
                aria-label={t.ctor.remove}
                disabled={!r.removable}
                onClick={() => p.onRemove(i)}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
        {p.onAdd && (
          <div>
            <button type="button" className="button button--sm" onClick={p.onAdd}>
              + {t.cat.new}
            </button>
          </div>
        )}
      </div>
    </fieldset>
  )
}

type Detail = TournamentInput & { id: number; slug: string }
const draftOf = (d: Detail, main: boolean): CategoryDraft => {
  const r = d.restrictions ?? {}
  return {
    id: d.id,
    name: (main ? d.categoryName : d.title) ?? '',
    time: hhmm(utcToZoned(new Date(d.startsAt!), TZ).minutes),
    type: d.type ?? 'singles',
    gender: r.gender ?? '',
    max: d.maxParticipants ?? 16,
    ratingMin: r.ratingMin ?? null,
    ratingMax: r.ratingMax ?? null,
    ageMin: r.ageMin ?? null,
    ageMax: r.ageMax ?? null,
    template: 'custom',
    params: DEFAULT_PARAMS,
    format: d.format ?? null,
    winsNeeded: d.format?.match.winsNeeded ?? 3,
  }
}

/** Categories of a saved tournament: every change goes to the server at once. */
export function SavedCategories(p: {
  main: Detail
  list: TournamentCategory[]
  clubId: number
  hallId: number
  tables: number
  onChanged: () => void
}) {
  const [editing, setEditing] = useState<{ draft: CategoryDraft; main: boolean; fixed: boolean } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const date = utcToZoned(new Date(p.main.startsAt!), TZ).date
  const list = p.list.length
    ? p.list
    : [
        {
          id: p.main.id,
          slug: p.main.slug,
          name: p.main.categoryName ?? null,
          isMain: true,
          startsAt: p.main.startsAt!,
          status: p.main.status ?? 'draft',
          type: p.main.type ?? 'singles',
          restrictions: p.main.restrictions ?? {},
          fee: p.main.fee ?? 0,
          maxParticipants: p.main.maxParticipants ?? 16,
          taken: 0,
          myStatus: null,
        },
      ]
  const open = ['draft', 'published', 'registration_closed'].includes(p.main.status ?? 'draft')

  const edit = async (c: TournamentCategory) => {
    try {
      const d = c.id === p.main.id ? p.main : await api<Detail>(`/tournaments/${c.id}`)
      setEditing({ draft: draftOf(d, c.isMain), main: c.isMain, fixed: true })
    } catch (e) {
      setError(errorText(e))
    }
  }
  const save = async (c: CategoryDraft): Promise<string | null> => {
    const body = categoryBody(c, date, p.main.format?.match)
    try {
      if (c.id === p.main.id)
        await api(`/tournaments/${c.id}`, { method: 'PATCH', json: { ...body, categoryName: c.name || null } })
      else if (c.id) await api(`/tournaments/${c.id}`, { method: 'PATCH', json: { ...body, title: c.name } })
      else
        await api(`/clubs/${p.clubId}/tournaments`, {
          method: 'POST',
          json: {
            ...body,
            hallId: p.hallId,
            parentId: p.main.id,
            title: c.name,
            type: c.type,
            fee: p.main.fee,
            minParticipants: p.main.minParticipants,
            refundRules: p.main.refundRules,
            tableIds: p.main.tableIds,
            description: p.main.description,
            ratingCoefficient: p.main.ratingCoefficient,
            seriesId: p.main.seriesId,
            settings: p.main.settings,
          },
        })
      setEditing(null)
      p.onChanged()
      return null
    } catch (e) {
      return errorText(e)
    }
  }
  const remove = async (c: TournamentCategory) => {
    const reason = (await ask.prompt(t.cat.removeReason(c.name ?? '')))?.trim()
    if (!reason || reason.length < 3) return
    try {
      await api(`/tournaments/${c.id}/cancel`, { method: 'POST', json: { reason } })
      p.onChanged()
    } catch (e) {
      setError(errorText(e))
    }
  }

  return (
    <>
      <CategoryTable
        rows={list.map((c) => ({
          key: c.id,
          name:
            c.id === p.main.id ? (
              (c.name ?? t.cat.main)
            ) : (
              <Link to={`/manage/tournaments/${c.id}`}>{c.name ?? t.cat.main}</Link>
            ),
          time: formatTime(c.startsAt),
          limits: restrictionLabel(c.restrictions),
          extra: (
            <>
              <StatusChip status={c.status} />
              <span className="small muted">
                {c.taken}/{c.maxParticipants}
              </span>
            </>
          ),
          removable: !c.isMain && ['draft', 'published', 'registration_closed'].includes(c.status),
        }))}
        onAdd={
          open
            ? () =>
                setEditing({ draft: { ...newCategory(), type: p.main.type ?? 'singles' }, main: false, fixed: false })
            : undefined
        }
        onEdit={(i) => void edit(list[i]!)}
        onRemove={(i) => void remove(list[i]!)}
      />
      {error && <p className="note note--error field--wide">{error}</p>}
      {editing && (
        <CategoryModal
          initial={editing.draft}
          main={editing.main}
          fixedType={editing.fixed}
          tables={p.tables}
          onSave={save}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  )
}

export function TournamentForm({
  clubId,
  hallId,
  initial,
  onSaved,
  parent,
  categoryList,
}: {
  clubId: number
  hallId: number
  initial?: TournamentInput
  onSaved: (id: number) => void
  /** Category of this main tournament: same day, the title is the category name. */
  parent?: { id: number; startsAt: string }
  /** Categories of a saved main tournament (with itself). */
  categoryList?: TournamentCategory[]
}) {
  const editing = initial?.id != null
  const formRef = useRef<HTMLFormElement>(null)
  const formats = useApi<FormatOption[]>('/formats')
  const hall = useApi<Hall>(`/halls/${hallId}`)
  const series = useApi<{ id: number; name: string }[]>(`/clubs/${clubId}/series`)
  const [step, setStep] = useState<StepId>('basics')
  const [type, setType] = useState(initial?.type ?? 'singles')
  const [template, setTemplate] = useState(editing ? 'custom' : startTemplate(initial?.template))
  const [params, setParams] = useState<TplParams>(DEFAULT_PARAMS)
  const [tuned, setTuned] = useState<Format | null>(null)
  const [multi, setMulti] = useState(Boolean(categoryList && categoryList.length > 1))
  const [cats, setCats] = useState<CategoryDraft[]>([])
  const [catEdit, setCatEdit] = useState<number | null>(null)
  const [format, setFormat] = useState<Format | null>(initial?.format ?? null)
  const [max, setMax] = useState(initial?.maxParticipants ?? 16)
  const [tableIds, setTableIds] = useState<number[] | null>(initial?.tableIds ?? null)
  const [refund, setRefund] = useState(initial?.refundRules ?? [{ hoursBefore: 24, percent: 100 }])
  const [winsNeeded, setWinsNeeded] = useState(initial?.format?.match.winsNeeded ?? 3)
  const [gamePoints, setGamePoints] = useState(initial?.format?.match.gamePoints ?? 'optional')
  const [pointsToWin, setPointsToWin] = useState(initial?.format?.match.pointsToWin ?? 11)
  const [scheme, setScheme] = useState<MeetingScheme>(initial?.settings?.meeting ?? READY_SCHEMES[0]!)
  const [waitlist, setWaitlist] = useState(initial?.settings?.waitlist !== false)
  const r0 = initial?.restrictions ?? {}
  const [ratingLimit, setRatingLimit] = useState(r0.ratingMin != null || r0.ratingMax != null)
  const [ageLimit, setAgeLimit] = useState(r0.ageMin != null || r0.ageMax != null)
  const [closeHours, setCloseHours] = useState(() => {
    if (!initial?.startsAt || !initial.registrationClosesAt) return 0
    const diff = Math.round(
      (new Date(initial.startsAt).getTime() - new Date(initial.registrationClosesAt).getTime()) / 3600000,
    )
    return CLOSE_HOURS.includes(diff) ? diff : 0
  })
  const clubTemplates = useApi<ClubTemplate[]>(`/clubs/${clubId}/format-templates`)
  const [preview, setPreview] = useState<(FormatPreview & { format: Format }) | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const activeTables = hall.data?.tables.filter((x) => x.status === 'active') ?? []
  const tables = tableIds?.length ?? activeTables.length
  const base = template === 'custom' ? format : tuned
  const effective = base ? { ...base, match: { ...base.match, winsNeeded, gamePoints, pointsToWin } } : null
  const matchParams = { winsNeeded, gamePoints, pointsToWin }
  const schemeErrors = type === 'team' ? validateScheme(scheme) : []
  const steps: StepId[] = type === 'team' ? ['basics', 'format', 'meeting', 'payment'] : ['basics', 'format', 'payment']
  // Switching away from a team tournament removes the meeting step under our feet.
  const current = steps.includes(step) ? step : 'basics'

  const applyTemplate = (tpl: ClubTemplate) => {
    setFormat(normalize(tpl.format))
    setWinsNeeded(tpl.format.match.winsNeeded)
    setGamePoints(tpl.format.match.gamePoints)
    setPointsToWin(tpl.format.match.pointsToWin)
    setTemplate('custom')
  }
  useEffect(() => {
    if (!template.startsWith('club:') || !clubTemplates.data) return
    const tpl = clubTemplates.data.find((x) => `club:${x.id}` === template)
    if (tpl) applyTemplate(tpl)
    else setTemplate(DEFAULT_TEMPLATE)
  }, [template, clubTemplates.data])

  const pickTemplate = (value: string) => {
    if (value === 'custom' && preview) setFormat(normalize(effective ?? preview.format))
    setTuned(null)
    setTemplate(value)
    if (value === 'custom') setStep('format')
  }

  const saveTemplate = async () => {
    if (!effective) return
    const name = await ask.prompt(t.ctor.templateName)
    if (!name) return
    try {
      await api(`/clubs/${clubId}/format-templates`, { method: 'POST', json: { name, format: effective } })
      clubTemplates.reload()
      setMessage({ ok: true, text: t.ctor.templateSaved })
    } catch (err) {
      setMessage({ ok: false, text: errorText(err) })
    }
  }
  const deleteTemplate = async (tpl: ClubTemplate) => {
    if (!(await ask.confirm(t.ctor.templateDelete(tpl.name)))) return
    await api(`/clubs/${clubId}/format-templates/${tpl.id}`, { method: 'DELETE' }).catch((err: unknown) =>
      setMessage({ ok: false, text: errorText(err) }),
    )
    clubTemplates.reload()
  }

  useEffect(() => {
    if (!tables || max < 2) return
    let alive = true
    const id = setTimeout(() => {
      if (template.startsWith('club:')) return
      const body = effective
        ? { format: effective, players: max, tables }
        : { template, params: { match: matchParams, ...paramsBody(template, params) }, players: max, tables }
      api<FormatPreview & { format: Format }>('/formats/preview', { method: 'POST', json: body })
        .then((p) => {
          if (!alive) return
          setPreview(p)
          setPreviewError(p.errors.length ? `${t.errors['format.invalid']} (${p.errors.join(', ')})` : null)
        })
        .catch((e: unknown) => alive && (setPreview(null), setPreviewError(errorText(e))))
    }, 300)
    return () => {
      alive = false
      clearTimeout(id)
    }
  }, [template, max, tables, JSON.stringify(effective), JSON.stringify(params), winsNeeded, gamePoints, pointsToWin])

  const changeParams = (v: TplParams) => {
    setParams(v)
    setTuned(null)
  }
  const toggleMulti = (on: boolean) => {
    setMulti(on)
    if (!on || editing || cats.length) return
    const time = (formRef.current?.elements.namedItem('time') as HTMLInputElement | null)?.value || '11:00'
    setCats([
      {
        ...newCategory(time),
        type,
        max,
        template: template === 'custom' || template.startsWith('club:') ? DEFAULT_TEMPLATE : template,
        params,
        winsNeeded,
      },
    ])
  }
  const tunedView = tuned ?? (preview && preview.format.template === template ? preview.format : null)

  const local = initial?.startsAt ? utcToZoned(new Date(initial.startsAt), TZ) : null
  const r = r0
  const s = initial?.settings ?? {}

  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = e.currentTarget
    // Steps stay mounted but hidden, so an invalid field can live on another tab — open it first.
    if (!form.checkValidity()) {
      const bad = form.querySelector(':invalid')
      const owner = bad?.closest('[data-step]')?.getAttribute('data-step') as StepId | undefined
      if (owner) setStep(owner)
      requestAnimationFrame(() => form.reportValidity())
      return
    }
    if (type === 'team' && schemeErrors.length) {
      setStep('meeting')
      setMessage({ ok: false, text: t.meeting.notSaved })
      return
    }
    const f = new FormData(form)
    const num = (k: string) => (f.get(k) ? Number(f.get(k)) : null)
    let seriesId = f.get('seriesId') ? Number(f.get('seriesId')) : null
    setBusy(true)
    setMessage(null)
    try {
      if (f.get('seriesId') === 'new') {
        const name = await ask.prompt(t.ctor.seriesName)
        seriesId = name
          ? (await api<{ id: number }>(`/clubs/${clubId}/series`, { method: 'POST', json: { name } })).id
          : null
        series.reload()
      }
      const date = String(f.get('date'))
      const first = multi && !editing ? cats[0] : undefined
      const time = first ? first.time : multi && local ? hhmm(local.minutes) : String(f.get('time'))
      const startsAt = zonedToUtc(date, parseHhmm(time), TZ)
      const body: Record<string, unknown> = {
        ...(!editing && { type }),
        title: f.get('title'),
        ...(parent && !editing && { parentId: parent.id }),
        startsAt: startsAt.toISOString(),
        registrationClosesAt: new Date(startsAt.getTime() - closeHours * 3600000).toISOString(),
        ...(effective
          ? { format: effective }
          : { template, templateParams: { match: matchParams, ...paramsBody(template, params) } }),
        ratingCoefficient: Number(f.get('ratingCoefficient') || 1),
        maxParticipants: max,
        minParticipants: num('minParticipants') ?? 4,
        ...(!editing || initial?.status === 'draft' ? { fee: Math.round(Number(f.get('fee') || 0) * 100) } : {}),
        restrictions: {
          ratingMin: ratingLimit ? num('ratingMin') : null,
          ratingMax: ratingLimit ? num('ratingMax') : null,
          gender: f.get('gender') || null,
          ageMin: ageLimit ? num('ageMin') : null,
          ageMax: ageLimit ? num('ageMax') : null,
          ratingSumMax: num('ratingSumMax'),
        },
        description: f.get('description') ?? '',
        refundRules: refund,
        tableIds: tableIds ?? undefined,
        seriesId,
        settings: {
          scoreEntry: f.get('scoreEntry'),
          checkinWindowMinutes: num('checkinWindowMinutes') ?? 60,
          sameDayRegistration: f.get('sameDayRegistration') === 'on',
          requireCheckin: f.get('requireCheckin') === 'on',
          waitlist,
          ...(type === 'team' && { meeting: scheme }),
        },
      }
      if (multi) {
        for (const k of ['format', 'template', 'templateParams', 'maxParticipants', 'restrictions']) delete body[k]
        if (first)
          Object.assign(body, categoryBody(first, date, { gamePoints, pointsToWin }), {
            type: first.type,
            categoryName: first.name || null,
          })
      }
      if (editing) {
        await api(`/tournaments/${initial.id}`, { method: 'PATCH', json: body })
        setMessage({ ok: true, text: t.ctor.saved })
        onSaved(initial.id!)
      } else {
        const created = await api<{ id: number }>(`/clubs/${clubId}/tournaments`, {
          method: 'POST',
          json: { hallId, ...body },
        })
        for (const c of multi ? cats.slice(1) : []) {
          const own = categoryBody(c, date, { gamePoints, pointsToWin })
          await api(`/clubs/${clubId}/tournaments`, {
            method: 'POST',
            json: {
              ...body,
              ...own,
              hallId,
              parentId: created.id,
              title: c.name,
              type: c.type,
              categoryName: undefined,
              registrationClosesAt: new Date(new Date(own.startsAt).getTime() - closeHours * 3600000).toISOString(),
            },
          }).catch((err: unknown) => setMessage({ ok: false, text: `${c.name}: ${errorText(err)}` }))
        }
        onSaved(created.id)
      }
    } catch (err) {
      setMessage({ ok: false, text: errorText(err) })
    } finally {
      setBusy(false)
    }
  }

  const templateSelect = (
    <select value={template} onChange={(e) => pickTemplate(e.target.value)}>
      {clubTemplates.data?.length ? (
        <optgroup label={t.ctor.clubTemplates}>
          {clubTemplates.data.map((x) => (
            <option key={x.id} value={`club:${x.id}`}>
              {x.name}
            </option>
          ))}
        </optgroup>
      ) : null}
      <optgroup label={t.ctor.template}>
        {formats.data?.map((f) => (
          <option key={f.id} value={f.id}>
            {f.name}
          </option>
        ))}
      </optgroup>
      <optgroup label="——">
        <option value="custom">⚙ {t.ctor.custom}</option>
      </optgroup>
    </select>
  )

  return (
    <div className="grid grid--2">
      <form ref={formRef} className="panel" noValidate onSubmit={(e) => void onSubmit(e)}>
        <h2>{editing ? t.ctor.edit : t.m.newTournament}</h2>
        <div className="steps" role="tablist">
          {steps.map((id, i) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-current={current === id ? 'step' : undefined}
              className={id === 'meeting' && schemeErrors.length ? 'is-invalid' : undefined}
              onClick={() => setStep(id)}
            >
              <i>{i + 1}</i>
              <span>
                {t.wiz.steps[id]}
                <br />
                <span className="small muted">{t.wiz.hint[id]}</span>
              </span>
            </button>
          ))}
        </div>

        {/* 1 — basics */}
        <div className="tabpanel" data-step="basics" hidden={current !== 'basics'}>
          <div className="form form--cols">
            <Field label={parent ? t.cat.name : t.m.name} wide>
              <input
                name="title"
                required
                minLength={parent ? 2 : 3}
                maxLength={150}
                defaultValue={initial?.title}
                placeholder={parent ? undefined : t.misc.tournamentPlaceholder}
              />
            </Field>
            {!parent && (
              <label className="switch field--wide">
                <input
                  type="checkbox"
                  checked={multi}
                  disabled={(categoryList?.length ?? 0) > 1}
                  onChange={(e) => toggleMulti(e.target.checked)}
                />
                {t.cat.multi}
              </label>
            )}
            <Field label={t.m.date}>
              <input
                name="date"
                type="date"
                required
                readOnly={Boolean(parent)}
                defaultValue={
                  parent ? utcToZoned(new Date(parent.startsAt), TZ).date : local ? local.date : localDate(new Date())
                }
              />
              {parent && <span className="hint">{t.cat.sameDay}</span>}
            </Field>
            {!multi && (
              <Field label={t.m.time}>
                <input name="time" type="time" required defaultValue={local ? hhmm(local.minutes) : '11:00'} />
              </Field>
            )}
            {multi &&
              (editing ? (
                <SavedCategories
                  main={initial as Detail}
                  list={categoryList ?? []}
                  clubId={clubId}
                  hallId={hallId}
                  tables={tables}
                  onChanged={() => onSaved(initial!.id!)}
                />
              ) : (
                <CategoryTable
                  rows={cats.map((c, i) => ({
                    key: i,
                    name: c.name || (i === 0 ? t.cat.main : '—'),
                    time: c.time,
                    limits: restrictionLabel({ ...c, gender: c.gender || null }),
                    removable: cats.length > 1,
                  }))}
                  onAdd={() => setCatEdit(cats.length)}
                  onEdit={setCatEdit}
                  onRemove={(i) => setCats(cats.filter((_, k) => k !== i))}
                />
              ))}
            {!multi && (
              <>
                <Field label={t.ctor.template} wide>
                  {templateSelect}
                  {template === 'custom' && (
                    <span className="hint">
                      {t.wiz.customHint}{' '}
                      <button type="button" className="linkbtn small" onClick={() => setStep('format')}>
                        {t.wiz.toFormat}
                      </button>
                    </span>
                  )}
                </Field>
                <TemplateParamsFields template={template} params={params} onChange={changeParams} />
                <Field label={t.m.max}>
                  <input
                    type="number"
                    min={4}
                    max={256}
                    value={max}
                    onChange={(e) => setMax(Number(e.target.value))}
                    required
                  />
                </Field>
              </>
            )}
            <Field label={t.ctor.minParticipants}>
              <input
                name="minParticipants"
                type="number"
                min={2}
                max={256}
                defaultValue={initial?.minParticipants ?? 4}
              />
            </Field>
            {!multi && (
              <>
                <Field label={t.ctor.gender}>
                  <select name="gender" defaultValue={r.gender ?? ''}>
                    <option value="">{t.ctor.genderAny}</option>
                    <option value="m">{t.ctor.genderValue.m}</option>
                    <option value="f">{t.ctor.genderValue.f}</option>
                  </select>
                </Field>
                <Field label={t.wiz.kind}>
                  {editing ? (
                    <input
                      value={type === 'team' ? t.teams.team : type === 'doubles' ? t.teams.pair : t.doubles.singles}
                      readOnly
                      disabled
                    />
                  ) : (
                    <select value={type} onChange={(e) => setType(e.target.value)}>
                      <option value="singles">{t.doubles.singles}</option>
                      <option value="doubles">{t.teams.pair}</option>
                      <option value="team">{t.teams.team}</option>
                    </select>
                  )}
                </Field>
                {type !== 'singles' && (
                  <Field label={t.teams.ratingSumMax}>
                    <input
                      name="ratingSumMax"
                      type="number"
                      min={0}
                      defaultValue={r.ratingSumMax ?? ''}
                      placeholder="—"
                    />
                  </Field>
                )}
                <LimitBlock label={t.wiz.ratingLimit} on={ratingLimit} onToggle={setRatingLimit}>
                  <Field label={t.m.ratingFrom}>
                    <input
                      name="ratingMin"
                      type="number"
                      min={0}
                      max={3000}
                      defaultValue={r.ratingMin ?? ''}
                      placeholder="—"
                    />
                  </Field>
                  <Field label={t.m.ratingTo}>
                    <input
                      name="ratingMax"
                      type="number"
                      min={0}
                      max={3000}
                      defaultValue={r.ratingMax ?? ''}
                      placeholder="—"
                    />
                  </Field>
                </LimitBlock>
                <LimitBlock label={t.wiz.ageLimit} on={ageLimit} onToggle={setAgeLimit}>
                  <Field label={t.ctor.ageFrom}>
                    <input
                      name="ageMin"
                      type="number"
                      min={5}
                      max={100}
                      defaultValue={r.ageMin ?? ''}
                      placeholder="—"
                    />
                  </Field>
                  <Field label={t.ctor.ageTo}>
                    <input
                      name="ageMax"
                      type="number"
                      min={5}
                      max={100}
                      defaultValue={r.ageMax ?? ''}
                      placeholder="—"
                    />
                  </Field>
                </LimitBlock>
              </>
            )}
            <Field label={t.m.description} wide>
              <textarea name="description" maxLength={10000} defaultValue={initial?.description} />
            </Field>
          </div>
        </div>

        {/* 2 — tournament format */}
        <div className="tabpanel" data-step="format" hidden={current !== 'format'}>
          <div className="form form--cols">
            {!multi && (
              <>
                <Field label={t.ctor.template} wide>
                  {templateSelect}
                </Field>
                <TemplateParamsFields template={template} params={params} onChange={changeParams} />
                {GROUPED.includes(template) && tunedView && (
                  <div className="field--wide">
                    <FormatBuilder format={tunedView} onChange={setTuned} />
                  </div>
                )}
                {clubTemplates.data?.length ? (
                  <div className="field--wide row small">
                    <span className="muted">{t.ctor.clubTemplates}:</span>
                    {clubTemplates.data.map((x) => (
                      <span key={x.id} className="chip">
                        {x.name}{' '}
                        <button
                          type="button"
                          className="linkbtn"
                          aria-label={t.ctor.templateDelete(x.name)}
                          onClick={() => void deleteTemplate(x)}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                ) : null}
                {template === 'custom' && format && (
                  <div className="field--wide stack">
                    <FormatBuilder format={format} onChange={setFormat} />
                    <div>
                      <button
                        type="button"
                        className="button button--sm"
                        disabled={Boolean(previewError)}
                        onClick={() => void saveTemplate()}
                      >
                        {t.ctor.saveTemplate}
                      </button>
                    </div>
                  </div>
                )}
                <Field label={t.ctor.winsNeeded}>
                  <select value={winsNeeded} onChange={(e) => setWinsNeeded(Number(e.target.value))}>
                    {[2, 3, 4].map((n) => (
                      <option key={n} value={n}>
                        {n} (bo{n * 2 - 1})
                      </option>
                    ))}
                  </select>
                </Field>
              </>
            )}
            <Field label={t.ctor.gamePoints}>
              <select value={gamePoints} onChange={(e) => setGamePoints(e.target.value as 'optional')}>
                {Object.entries(t.ctor.gamePointsMode).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t.ctor.pointsToWin}>
              <input
                type="number"
                min={5}
                max={21}
                value={pointsToWin}
                onChange={(e) => setPointsToWin(Number(e.target.value))}
              />
            </Field>
            <Field label={t.ctor.ratingCoefficient}>
              <input
                name="ratingCoefficient"
                type="number"
                min={0.5}
                max={2}
                step={0.05}
                defaultValue={initial?.ratingCoefficient ?? 1}
              />
            </Field>
            <fieldset className="field--wide">
              <legend>{t.wiz.tablesHint}</legend>
              <div className="row">
                {activeTables.map((x) => {
                  const on = tableIds ? tableIds.includes(x.id) : true
                  return (
                    <label key={x.id} className="check check--pill">
                      <input
                        type="checkbox"
                        checked={on}
                        onChange={() => {
                          const cur = tableIds ?? activeTables.map((y) => y.id)
                          setTableIds(on ? cur.filter((id) => id !== x.id) : [...cur, x.id])
                        }}
                      />
                      {x.number}
                    </label>
                  )
                })}
              </div>
            </fieldset>
          </div>
        </div>

        {/* 3 — team meeting format */}
        {type === 'team' && (
          <div className="tabpanel" data-step="meeting" hidden={current !== 'meeting'}>
            <Field label={t.meeting.ready} wide>
              <select
                value={isCustomScheme(scheme) ? 'custom' : scheme.id}
                onChange={(e) =>
                  setScheme(
                    e.target.value === 'custom'
                      ? emptyCustomScheme()
                      : READY_SCHEMES.find((x) => x.id === e.target.value)!,
                  )
                }
              >
                {READY_SCHEMES.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
                <optgroup label="——">
                  <option value="custom">⚙ {t.meeting.custom}</option>
                </optgroup>
              </select>
            </Field>
            {isCustomScheme(scheme) ? (
              <MeetingFormatBuilder scheme={scheme} onChange={setScheme} />
            ) : (
              <p className="note">
                {scheme.name} · {t.meeting.firstTo(scheme.firstTo)} · {scheme.games.length}{' '}
                {t.meeting.order.toLowerCase()}
              </p>
            )}
          </div>
        )}

        {/* 4 — payment and the rest */}
        <div className="tabpanel" data-step="payment" hidden={current !== 'payment'}>
          <p className="note note--info">{t.wiz.fromClub}</p>
          <div className="form form--cols">
            <Field label={t.m.fee}>
              <input
                name="fee"
                type="number"
                min={0}
                step={100}
                defaultValue={initial?.fee != null ? initial.fee / 100 : 3000}
                disabled={editing && initial?.status !== 'draft'}
              />
            </Field>
            <Field label={t.wiz.regCloses}>
              <select value={closeHours} onChange={(e) => setCloseHours(Number(e.target.value))}>
                {CLOSE_HOURS.map((h) => (
                  <option key={h} value={h}>
                    {h === 0 ? t.wiz.regClosesAtStart : t.wiz.regClosesHours(h)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t.ctor.series}>
              <select name="seriesId" defaultValue={initial?.seriesId ?? ''}>
                <option value="">{t.ctor.noSeries}</option>
                {series.data?.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
                <option value="new">{t.ctor.newSeries}</option>
              </select>
            </Field>
            <div className="field--wide stack">
              <label className="switch">
                <input type="checkbox" checked={waitlist} onChange={(e) => setWaitlist(e.target.checked)} />
                {t.wiz.waitlist}
              </label>
              <span className="hint">{t.wiz.waitlistHint}</span>
            </div>
            <fieldset className="field--wide">
              <legend>{t.ctor.refund}</legend>
              <div className="stack">
                {refund.map((rule, i) => (
                  <div className="row" key={i}>
                    <input
                      type="number"
                      min={0}
                      style={{ width: '7em' }}
                      aria-label={t.ctor.refundHours}
                      value={rule.hoursBefore}
                      onChange={(e) =>
                        setRefund(refund.map((x, k) => (k === i ? { ...x, hoursBefore: Number(e.target.value) } : x)))
                      }
                    />
                    <input
                      type="number"
                      min={0}
                      max={100}
                      style={{ width: '7em' }}
                      aria-label={t.ctor.refundPercent}
                      value={rule.percent}
                      onChange={(e) =>
                        setRefund(refund.map((x, k) => (k === i ? { ...x, percent: Number(e.target.value) } : x)))
                      }
                    />
                    <span className="small muted">{t.ctor.refundRule(rule.hoursBefore, rule.percent)}</span>
                    <button
                      type="button"
                      className="button button--sm button--ghost"
                      onClick={() => setRefund(refund.filter((_, k) => k !== i))}
                    >
                      {t.ctor.remove}
                    </button>
                  </div>
                ))}
                <div>
                  <button
                    type="button"
                    className="button button--sm"
                    onClick={() => setRefund([...refund, { hoursBefore: 0, percent: 0 }])}
                  >
                    +
                  </button>
                </div>
              </div>
            </fieldset>
            <fieldset className="field--wide">
              <legend>{t.ctor.settings}</legend>
              <div className="form form--cols">
                <Field label={t.ctor.scoreEntry}>
                  <select name="scoreEntry" defaultValue={s.scoreEntry ?? 'staff'}>
                    {Object.entries(t.ctor.scoreEntryMode).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label={t.ctor.checkinWindow}>
                  <input
                    name="checkinWindowMinutes"
                    type="number"
                    min={10}
                    max={240}
                    defaultValue={s.checkinWindowMinutes ?? 60}
                  />
                </Field>
                <label className="switch field--wide">
                  <input name="sameDayRegistration" type="checkbox" defaultChecked={s.sameDayRegistration} />{' '}
                  {t.ctor.sameDay}
                </label>
                <label className="switch field--wide">
                  <input name="requireCheckin" type="checkbox" defaultChecked={s.requireCheckin} />{' '}
                  {t.ctor.requireCheckin}
                </label>
              </div>
            </fieldset>
          </div>
        </div>

        {message && <p className={`note ${message.ok ? 'note--ok' : 'note--error'}`}>{message.text}</p>}
        <div className="formbar">
          <button
            type="button"
            className="button"
            disabled={steps.indexOf(current) === 0}
            onClick={() => setStep(steps[steps.indexOf(current) - 1]!)}
          >
            ← {t.wiz.back}
          </button>
          {steps.indexOf(current) < steps.length - 1 ? (
            <button type="button" className="button" onClick={() => setStep(steps[steps.indexOf(current) + 1]!)}>
              {t.wiz.next} →
            </button>
          ) : null}
          <span className="spacer" />
          <button className="button button--primary" disabled={busy || (!multi && Boolean(previewError))}>
            {editing ? t.ctor.save : t.m.create}
          </button>
        </div>
      </form>
      <aside className="panel">
        <h2>{t.m.preview}</h2>
        <p className="small muted">
          {t.m.previewHint} · {tables} {t.common.tables}
        </p>
        {!multi && previewError && <p className="note note--error">{previewError}</p>}
        {multi && <p className="small muted">{t.cat.previewEach}</p>}
        {!multi && preview && !previewError && (
          <>
            <div className="stack">
              {preview.estimate.stages.map((st, i) => (
                <div className="row row--between" key={st.id}>
                  <span>
                    {i + 1}. {st.name}
                    {st.groups ? ` · ${st.groups.join(' + ')}` : st.bracketSize ? ` · ${st.bracketSize}` : ''}
                  </span>
                  <span className="chip">
                    {st.matches} {t.t.matches}
                  </span>
                </div>
              ))}
            </div>
            <div className="tiles">
              <div className="tile">
                <span>{t.t.matches}</span>
                <b>{preview.estimate.totalMatches}</b>
              </div>
              <div className="tile">
                <span>{t.t.duration}</span>
                <b>{formatDuration(preview.estimate.minutes)}</b>
              </div>
            </div>
          </>
        )}
        {type === 'team' && (
          <div className="stack">
            <h3>{t.wiz.steps.meeting}</h3>
            <p className="small muted">{scheme.name}</p>
            <ol className="small stack">
              {scheme.games.map((g, i) => (
                <li key={i} className="mono">
                  {g.home.map((x) => slotName(scheme, 'home', x)).join(' + ')} —{' '}
                  {g.away.map((x) => slotName(scheme, 'away', x)).join(' + ')}
                </li>
              ))}
            </ol>
          </div>
        )}
      </aside>
      {catEdit != null && (
        <CategoryModal
          initial={cats[catEdit] ?? { ...newCategory(cats[0]?.time), type }}
          main={catEdit === 0}
          tables={tables}
          onClose={() => setCatEdit(null)}
          onSave={async (c) => {
            setCats(catEdit < cats.length ? cats.map((x, k) => (k === catEdit ? c : x)) : [...cats, c])
            setCatEdit(null)
            return null
          }}
        />
      )}
    </div>
  )
}
