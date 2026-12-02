// Tournament format = a chain of stages with transitions (spec 4.6, F-1…F-6).
// Stored as JSON on the tournament; ready formats are templates that fill the chain.

import { bracketMatchCount, bracketSizeFor } from './bracket.ts'
import { DEFAULT_GROUP_POINTS, DEFAULT_TIEBREAKS, groupMatchCount, groupSizes } from './groups.ts'
import type { GroupPoints, TieBreakCriterion } from './groups.ts'
import { DEFAULT_MATCH_RULES } from './scoring.ts'
import type { MatchRules } from './scoring.ts'

/** Match format overrides for a stage and, in brackets, for the semi-finals and the final (spec 4.6). */
export type StageMatch = {
  match?: Partial<MatchRules>
  rounds?: { semifinal?: Partial<MatchRules>; final?: Partial<MatchRules> }
}

/** Group seeding: snake by rating (default), «равномерный» (balanced rating sums), «по рейтингу» (strongest in A). */
export type GroupSeeding = 'snake' | 'even' | 'rating' | 'random' | 'manual'

/** Bracket options: `eliminateAfter` = stop after N losses (shared places); `lowerRounds` = mixed bracket's −2 rounds. */
export type PlacesSpec = { eliminateAfter?: number | null }

export type StageSpec = StageMatch &
  (
    | { id: string; kind: 'groups'; name: string; groupSize: number; seeding: GroupSeeding; separateClubs?: boolean }
    | { id: string; kind: 'round_robin'; name: string }
    | { id: string; kind: 'single_elim'; name: string; thirdPlace: 'match' | 'shared' }
    | ({ id: string; kind: 'all_places'; name: string } & PlacesSpec)
    | ({
        id: string
        kind: 'minus2'
        name: string
        /** RTTF protocol with its own numbering (32 players max). */ scheme?: 'long32'
      } & PlacesSpec)
    | ({ id: string; kind: 'mixed'; name: string; lowerRounds: number } & PlacesSpec)
  )

export type StageKind = StageSpec['kind']
export type BracketStageSpec = Extract<StageSpec, { kind: 'single_elim' | 'all_places' | 'minus2' | 'mixed' }>
export const isBracketKind = (kind: string): kind is BracketStageSpec['kind'] =>
  ['single_elim', 'all_places', 'minus2', 'mixed'].includes(kind)

export type TransitionRule =
  /** Given places of every group, e.g. [1, 2] → main bracket. */
  | { by: 'places'; places: number[] }
  /** N best by group place, then points, games ratio, rating (ГС-1/ГС-2). */
  | { by: 'top'; count: number }
  /** Everybody (ГС-3). */
  | { by: 'all' }
  /** «Два лучших третьих места»: best `count` players among the given place. */
  | { by: 'best_of_place'; place: number; count: number }

export type Transition = { from: string; to: string; rule: TransitionRule }

/** Order in which final places are given: first block gets 1…k, the next k+1…, and so on. */
export type Placement = { stage: string; who: 'all' | 'not_advanced' }

export type TournamentFormat = {
  version: 1
  template: FormatTemplateId | 'custom'
  stages: StageSpec[]
  transitions: Transition[]
  placement: Placement[]
  match: MatchRules
  groupPoints: GroupPoints
  tiebreaks: TieBreakCriterion[]
  /** Minimum rest between a player's matches, 0–30 minutes. */
  restMinutes: number
}

export const FORMAT_TEMPLATES = [
  'olympic',
  'round_robin',
  'places1',
  'places2',
  'groups_places1',
  'groups_places2',
  'groups_two',
  'gs1',
  'gs2',
  'gs3',
  'groups_main_consolation',
  'long32',
] as const
export type FormatTemplateId = (typeof FORMAT_TEMPLATES)[number]

export type TemplateParams = {
  groupSize?: number
  /** Players going to the bracket for ГС-1 / ГС-2. Suggested from the player count when omitted. */
  advance?: number
  /** Bracket kind for ГС-1 / ГС-3. */
  bracket?: 'all_places' | 'single_elim' | 'minus2'
  /** Consolation bracket kind for «группы + основная + утешительная». */
  consolation?: 'all_places' | 'single_elim' | 'minus2'
  /** Players going on from every group (places 1…perGroup): to the bracket, or to the upper one of two. */
  perGroup?: number
  /** Upper and lower bracket kinds for «группы → две сетки». */
  upper?: 'all_places' | 'single_elim' | 'minus2'
  lower?: 'all_places' | 'single_elim' | 'minus2'
  match?: Partial<MatchRules>
  restMinutes?: number
}

/** Templates shown when creating a tournament, in this order (the rest are kept for old tournaments). */
export const PICKER_TEMPLATES = ['olympic', 'round_robin', 'places1', 'places2', 'groups_places1', 'groups_places2', 'groups_two'] as const

/** Suggested bracket size for ГС-1/ГС-2: the power of two closest to two per group, not above the player count. */
export function suggestAdvance(players: number, groupSize = 4): number {
  const groups = groupSizes(Math.max(players, 3), groupSize).length
  let n = 2
  while (n * 2 <= Math.min(players, groups * 2)) n *= 2
  return n
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

export function formatTemplate(id: FormatTemplateId, players: number, params: TemplateParams = {}): TournamentFormat {
  const base = {
    version: 1 as const,
    template: id,
    match: { ...DEFAULT_MATCH_RULES, ...params.match },
    groupPoints: DEFAULT_GROUP_POINTS,
    tiebreaks: DEFAULT_TIEBREAKS,
    restMinutes: params.restMinutes ?? 0,
  }
  const groupSize = params.groupSize ?? 4
  const groups: StageSpec = { id: 'groups', kind: 'groups', name: 'Группы', groupSize, seeding: 'snake' }
  const placesStage = (id: string, kind: 'all_places' | 'minus2' | 'single_elim', name?: string): StageSpec =>
    kind === 'single_elim'
      ? { id, kind, name: name ?? 'Олимпийская сетка', thirdPlace: id === 'consolation' ? 'shared' : 'match' }
      : { id, kind, name: name ?? (kind === 'minus2' ? 'Сетка −2' : 'Сетка на все места') }
  switch (id) {
    case 'round_robin':
      return {
        ...base,
        stages: [{ id: 'rr', kind: 'round_robin', name: 'Круговая' }],
        transitions: [],
        placement: [{ stage: 'rr', who: 'all' }],
      }
    case 'long32':
      return {
        ...base,
        stages: [{ id: 'main', kind: 'minus2', name: '32 длинная', scheme: 'long32' }],
        transitions: [],
        placement: [{ stage: 'main', who: 'all' }],
      }
    case 'places1':
    case 'places2': {
      const main = placesStage('main', id === 'places1' ? 'all_places' : 'minus2')
      return { ...base, stages: [main], transitions: [], placement: [{ stage: 'main', who: 'all' }] }
    }
    case 'groups_places1':
    case 'groups_places2': {
      const k = Math.min(params.perGroup ?? 2, groupSize - 1)
      return {
        ...base,
        stages: [groups, placesStage('main', id === 'groups_places1' ? 'all_places' : 'minus2')],
        transitions: [{ from: 'groups', to: 'main', rule: { by: 'places', places: range(1, k) } }],
        placement: [
          { stage: 'main', who: 'all' },
          { stage: 'groups', who: 'not_advanced' },
        ],
      }
    }
    case 'groups_two': {
      const k = Math.min(params.perGroup ?? 2, groupSize - 1)
      return {
        ...base,
        stages: [
          groups,
          placesStage('main', params.upper ?? 'all_places', 'Верхняя сетка'),
          placesStage('consolation', params.lower ?? 'all_places', 'Нижняя сетка'),
        ],
        transitions: [
          { from: 'groups', to: 'main', rule: { by: 'places', places: range(1, k) } },
          { from: 'groups', to: 'consolation', rule: { by: 'places', places: range(k + 1, groupSize) } },
        ],
        placement: [
          { stage: 'main', who: 'all' },
          { stage: 'consolation', who: 'all' },
          { stage: 'groups', who: 'not_advanced' },
        ],
      }
    }
    case 'olympic':
      return {
        ...base,
        stages: [{ id: 'main', kind: 'single_elim', name: 'Олимпийская сетка', thirdPlace: 'match' }],
        transitions: [],
        placement: [{ stage: 'main', who: 'all' }],
      }
    case 'gs1':
    case 'gs2': {
      const count = params.advance ?? suggestAdvance(players, groupSize)
      const bracket = placesStage(
        'main',
        id === 'gs1'
          ? params.bracket === 'single_elim'
            ? 'all_places'
            : (params.bracket ?? 'all_places')
          : 'single_elim',
      )
      return {
        ...base,
        stages: [groups, bracket],
        transitions: [{ from: 'groups', to: 'main', rule: { by: 'top', count } }],
        placement: [
          { stage: 'main', who: 'all' },
          { stage: 'groups', who: 'not_advanced' },
        ],
      }
    }
    case 'gs3': {
      const bracket = placesStage('main', params.bracket ?? 'all_places')
      return {
        ...base,
        stages: [groups, bracket],
        transitions: [{ from: 'groups', to: 'main', rule: { by: 'all' } }],
        placement: [{ stage: 'main', who: 'all' }],
      }
    }
    case 'groups_main_consolation':
      return {
        ...base,
        stages: [
          { ...groups, groupSize: params.groupSize ?? 4 },
          { id: 'main', kind: 'single_elim', name: 'Основная сетка', thirdPlace: 'match' },
          placesStage('consolation', params.consolation ?? 'single_elim', 'Утешительная сетка'),
        ],
        transitions: [
          { from: 'groups', to: 'main', rule: { by: 'places', places: [1, 2] } },
          { from: 'groups', to: 'consolation', rule: { by: 'places', places: [3, 4] } },
        ],
        placement: [
          { stage: 'main', who: 'all' },
          { stage: 'consolation', who: 'all' },
          { stage: 'groups', who: 'not_advanced' },
        ],
      }
  }
}

/** Match rules for a match of `stageKey`; `label` is the match round label ('final', '1/2', …). */
export function matchRulesFor(format: TournamentFormat, stageKey?: string | null, label?: string | null): MatchRules {
  const stage = format.stages.find((s) => s.id === stageKey)
  const round = label === 'final' ? stage?.rounds?.final : label === '1/2' ? stage?.rounds?.semifinal : undefined
  return { ...format.match, ...stage?.match, ...round }
}

// ---------------------------------------------------------------------------
// Validation (F-5)

export function validateFormat(format: TournamentFormat): string[] {
  const errors: string[] = []
  const ids = format.stages.map((s) => s.id)
  const index = new Map(ids.map((id, i) => [id, i]))
  if (format.stages.length === 0) errors.push('format.no_stages')
  if (new Set(ids).size !== ids.length) errors.push('format.duplicate_stage_id')
  for (const t of format.transitions) {
    const from = index.get(t.from)
    const to = index.get(t.to)
    if (from == null || to == null) {
      errors.push(`format.unknown_stage:${t.from}->${t.to}`)
      continue
    }
    if (to <= from) errors.push(`format.transition_backwards:${t.from}->${t.to}`)
    const source = format.stages[from] as StageSpec
    if (source.kind !== 'groups' && source.kind !== 'round_robin')
      errors.push(`format.transition_from_bracket:${t.from}`)
  }
  format.stages.forEach((stage, i) => {
    if (i > 0 && !format.transitions.some((t) => t.to === stage.id)) errors.push(`format.unreachable_stage:${stage.id}`)
    if (stage.kind === 'groups' && (stage.groupSize < 3 || stage.groupSize > 8))
      errors.push(`format.group_size:${stage.id}`)
    if (stage.kind === 'mixed' && !(stage.lowerRounds >= 1 && stage.lowerRounds <= 6))
      errors.push(`format.lower_rounds:${stage.id}`)
    if (stage.kind === 'minus2' && stage.scheme != null && stage.scheme !== 'long32')
      errors.push(`format.scheme:${stage.id}`)
    if (
      (stage.kind === 'all_places' || stage.kind === 'minus2' || stage.kind === 'mixed') &&
      stage.eliminateAfter != null &&
      !(stage.eliminateAfter >= 1 && stage.eliminateAfter <= 3)
    )
      errors.push(`format.eliminate_after:${stage.id}`)
  })
  // Places from one stage go to one destination only.
  for (const stage of format.stages) {
    const taken = new Set<number>()
    for (const t of format.transitions.filter((x) => x.from === stage.id && x.rule.by === 'places')) {
      for (const p of (t.rule as { places: number[] }).places) {
        if (taken.has(p)) errors.push(`format.place_used_twice:${stage.id}:${p}`)
        taken.add(p)
      }
    }
  }
  // Every stage must be in the final placement, so every player either advances or gets a place.
  const placed = new Set(format.placement.map((p) => p.stage))
  for (const stage of format.stages) {
    const advancesAll = format.transitions.some((t) => t.from === stage.id && t.rule.by === 'all')
    if (!placed.has(stage.id) && !advancesAll) errors.push(`format.stage_without_places:${stage.id}`)
  }
  const badWins = (m?: Partial<MatchRules>) => m?.winsNeeded != null && (m.winsNeeded < 2 || m.winsNeeded > 4)
  if (
    badWins(format.match) ||
    format.stages.some((s) => badWins(s.match) || badWins(s.rounds?.semifinal) || badWins(s.rounds?.final))
  )
    errors.push('format.wins_needed')
  if (format.restMinutes < 0 || format.restMinutes > 30) errors.push('format.rest_minutes')
  return errors
}

// ---------------------------------------------------------------------------
// Preview / estimate (F-4): matches per stage and approximate duration T ≈ M · t / N.

export type StageEstimate = {
  id: string
  name: string
  kind: StageKind
  players: number
  matches: number
  groups?: number[]
  bracketSize?: number
}

export type FormatEstimate = { stages: StageEstimate[]; totalMatches: number; minutes: number }

export function estimateFormat(
  format: TournamentFormat,
  players: number,
  options: { tables: number; avgMatchMinutes?: number } = { tables: 1 },
): FormatEstimate {
  const incoming = new Map<string, number>()
  const groupsOf = new Map<string, number[]>()
  const stages: StageEstimate[] = []
  format.stages.forEach((stage, i) => {
    const count = i === 0 ? players : (incoming.get(stage.id) ?? 0)
    let matches = 0
    const estimate: StageEstimate = { id: stage.id, name: stage.name, kind: stage.kind, players: count, matches: 0 }
    if (count >= 2) {
      if (stage.kind === 'groups') {
        const sizes = count >= 3 ? groupSizes(count, stage.groupSize) : [count]
        groupsOf.set(stage.id, sizes)
        estimate.groups = sizes
        matches = sizes.reduce((sum, g) => sum + groupMatchCount(g), 0)
      } else if (stage.kind === 'round_robin') {
        groupsOf.set(stage.id, [count])
        matches = groupMatchCount(count)
      } else {
        const size = bracketSizeFor(count)
        estimate.bracketSize = size
        matches =
          stage.kind === 'minus2' && stage.scheme === 'long32' && size <= 32
            ? 60
            : bracketMatchCount(stage.kind, size, stage.kind === 'single_elim' ? stage.thirdPlace : 'match', {
                lowerRounds: stage.kind === 'mixed' ? stage.lowerRounds : undefined,
                eliminateAfter: stage.kind === 'single_elim' ? undefined : stage.eliminateAfter,
              })
      }
    }
    estimate.matches = matches
    stages.push(estimate)
    for (const t of format.transitions.filter((x) => x.from === stage.id)) {
      incoming.set(t.to, (incoming.get(t.to) ?? 0) + qualifierCount(t.rule, groupsOf.get(stage.id) ?? [count], count))
    }
  })
  const totalMatches = stages.reduce((sum, s) => sum + s.matches, 0)
  const avg = options.avgMatchMinutes ?? 20
  const minutes = Math.ceil((totalMatches * avg) / Math.max(options.tables, 1))
  return { stages, totalMatches, minutes }
}

export function qualifierCount(rule: TransitionRule, groupSizesList: number[], players: number): number {
  switch (rule.by) {
    case 'all':
      return players
    case 'top':
      return Math.min(rule.count, players)
    case 'best_of_place':
      return Math.min(rule.count, groupSizesList.filter((g) => g >= rule.place).length)
    case 'places':
      return rule.places.reduce((sum, p) => sum + groupSizesList.filter((g) => g >= p).length, 0)
  }
}
