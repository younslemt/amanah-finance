/**
 * Plan d'épargne des projets (Sprint 5, lot 5.3).
 *
 * - Une mise de côté vers un projet est VIRTUELLE : ce n'est ni une dépense, ni un virement.
 *   Le plan ne modifie donc jamais l'analyse des dépenses ; il répartit une capacité.
 * - Répartition globale sans double allocation (même principe que allocateShortfalls,
 *   Sprint 3) : les projets sont servis par priorité puis par échéance, et la somme
 *   financée ne dépasse jamais la capacité.
 * - Capacité : UNIQUEMENT celle déclarée par le foyer. L'excédent observé ou l'estimation tirée
 *   des relevés n'est jamais répartie automatiquement : c'est un potentiel, montré « à confirmer ».
 *   Sans capacité déclarée, le plan est montré sans conclusion sur l'équilibre.
 * - Définitions communes à l'accueil, au plan, aux projets et aux recommandations : `capacityLedger`.
 */
import type { Cents } from './money.ts';
import type { IsoDate } from './dates.ts';
import { isPlannable, simulateGoalPace, type Goal, type GoalAllocation, type GoalPlan } from './goals.ts';

export interface SavingsPlanLine {
  goalId: string;
  priority: number;
  /** Montant mensuel prévu par l'utilisateur pour ce projet. */
  plannedCents: Cents;
  /** Part réellement couverte par la capacité, après les projets prioritaires. */
  fundedCents: Cents;
  /** Mensualité nécessaire pour tenir la date souhaitée. */
  requiredCents: Cents;
  targetDate: IsoDate;
  /** Atteinte estimée au montant prévu, puis au montant couvert (null si rythme nul). */
  plannedDate: IsoDate | null;
  fundedDate: IsoDate | null;
  /** Mois de retard par rapport à la date souhaitée, au montant couvert (0 = à l'heure, null = non estimable). */
  delayMonths: number | null;
  status: 'on_track' | 'late' | 'underfunded' | 'unplanned';
}

export interface SavingsPlan {
  /** Capacité déclarée par le foyer (null : non déclarée). */
  capacityCents: Cents | null;
  capacitySource: 'declared' | 'unknown';
  /** Estimation d'après les relevés, conservée pour information : jamais répartie. */
  estimatedCapacityCents: Cents | null;
  /** Somme des montants mensuels prévus (capacité planifiée). */
  assignedCents: Cents;
  /** Part des montants prévus couverte par la capacité déclarée (capacité déjà affectée). */
  fundedCents: Cents;
  /** Capacité restant libre (négative si le plan dépasse la capacité), null si capacité inconnue. */
  freeCents: Cents | null;
  /** Dépassement de capacité (0 si équilibré). */
  overcommittedCents: Cents;
  lines: SavingsPlanLine[];
  imbalance: { overcommitted: boolean; lateGoals: number; underfundedGoals: number };
}

export function buildSavingsPlan(input: {
  asOf: IsoDate;
  estimatedCapacityCents: Cents | null;
  declaredCapacityCents: Cents | null;
  goals: ReadonlyArray<{ goal: Goal; plan: GoalPlan }>;
  allocations: readonly GoalAllocation[];
}): SavingsPlan {
  // L'estimation des relevés n'est jamais une capacité disponible : seule la déclaration compte
  const capacity = input.declaredCapacityCents;
  const source: SavingsPlan['capacitySource'] = capacity !== null ? 'declared' : 'unknown';
  const active = input.goals.filter(({ goal, plan }) => isPlannable(goal) && plan.remainingCents > 0)
    .sort((a, b) => (a.goal.priority ?? 3) - (b.goal.priority ?? 3)
      || (a.goal.targetDate < b.goal.targetDate ? -1 : a.goal.targetDate > b.goal.targetDate ? 1 : 0)
      || (a.goal.id < b.goal.id ? -1 : 1));
  let left = capacity === null ? Number.POSITIVE_INFINITY : Math.max(0, capacity);
  const lines = active.map(({ goal, plan }): SavingsPlanLine => {
    const planned = goal.monthlyCapacityCents ?? 0;
    const funded = Math.min(planned, left);
    if (Number.isFinite(left)) left -= funded;
    const atPlanned = simulateGoalPace(goal, input.allocations, input.asOf, planned);
    const atFunded = funded === planned ? atPlanned : simulateGoalPace(goal, input.allocations, input.asOf, funded);
    const delay = atFunded.projectedMonthsAtCurrentPace === null ? null : Math.max(0, atFunded.projectedMonthsAtCurrentPace - Math.max(0, plan.monthsLeft));
    const status: SavingsPlanLine['status'] = planned === 0 ? 'unplanned' : funded < planned ? 'underfunded' : delay !== null && delay > 0 ? 'late' : 'on_track';
    return {
      goalId: goal.id, priority: goal.priority ?? 3, plannedCents: planned, fundedCents: funded, requiredCents: plan.monthlyRequiredCents,
      targetDate: goal.targetDate, plannedDate: atPlanned.projectedCompletionDate, fundedDate: atFunded.projectedCompletionDate,
      delayMonths: delay, status,
    };
  });
  const assigned = lines.reduce((s, l) => s + l.plannedCents, 0);
  const free = capacity === null ? null : capacity - assigned;
  const over = free !== null && free < 0 ? -free : 0;
  return {
    capacityCents: capacity, capacitySource: source, estimatedCapacityCents: input.estimatedCapacityCents,
    assignedCents: assigned, fundedCents: lines.reduce((s, l) => s + l.fundedCents, 0), freeCents: free, overcommittedCents: over, lines,
    imbalance: { overcommitted: over > 0, lateGoals: lines.filter((l) => l.status === 'late').length, underfundedGoals: lines.filter((l) => l.status === 'underfunded').length },
  };
}

/** Capacité vue depuis un projet : ce que les AUTRES projets engagent déjà, et ce qui reste disponible. */
export interface GoalCapacity {
  capacityCents: Cents | null;
  capacitySource: SavingsPlan['capacitySource'];
  /** Mensualités prévues pour les autres projets actifs (capacité déjà engagée). */
  engagedByOthersCents: Cents;
  /** Capacité encore libre pour ce projet (0 si les autres projets dépassent déjà la capacité). */
  availableCents: Cents | null;
}

export function capacityForGoal(plan: SavingsPlan, goalId: string): GoalCapacity {
  const engaged = plan.lines.filter((l) => l.goalId !== goalId).reduce((s, l) => s + l.plannedCents, 0);
  return {
    capacityCents: plan.capacityCents, capacitySource: plan.capacitySource, engagedByOthersCents: engaged,
    availableCents: plan.capacityCents === null ? null : Math.max(0, plan.capacityCents - engaged),
  };
}

/**
 * Registre de capacité d'épargne : SIX notions distinctes, mêmes définitions sur tous les écrans.
 * Aucune ne s'additionne aux autres ni au solde des comptes.
 * - observedSurplusCents : excédent mensuel observé (médiane des mois complets) — un constat ;
 * - declaredCents : capacité d'épargne déclarée par le foyer — la seule répartie ;
 * - plannedCents : somme des montants mensuels prévus pour les projets actifs ;
 * - allocatedCents : part de ces montants couverte par la capacité déclarée (déjà affectée) ;
 * - freeCents : capacité déclarée non encore prévue pour un projet (jamais négative) ;
 * - potentialExtraCents : ce que les relevés laissent penser possible EN PLUS de la capacité
 *   déclarée (ou en tout, sans déclaration) — à confirmer par le foyer, jamais utilisé seul.
 */
export interface CapacityLedger {
  observedSurplusCents: Cents | null;
  observedMonths: number;
  /** Assez de mois complets pour que l'excédent observé soit significatif. */
  observedSufficient: boolean;
  declaredCents: Cents | null;
  plannedCents: Cents;
  allocatedCents: Cents;
  freeCents: Cents | null;
  /** Montants prévus au-delà de la capacité déclarée (0 si équilibré). */
  overcommittedCents: Cents;
  potentialExtraCents: Cents | null;
}

export function capacityLedger(plan: SavingsPlan, analysis: {
  observedCents: Cents | null; estimatedCents: Cents | null; monthsUsed: number; sufficient: boolean;
}): CapacityLedger {
  const declared = plan.capacitySource === 'declared' ? plan.capacityCents : null;
  // Potentiel : estimation des relevés au-delà de la déclaration, seulement si les données suffisent
  const estimate = analysis.sufficient ? analysis.estimatedCents : null;
  const potential = estimate === null ? null : Math.max(0, estimate - (declared ?? 0));
  return {
    observedSurplusCents: analysis.sufficient ? analysis.observedCents : null,
    observedMonths: analysis.monthsUsed,
    observedSufficient: analysis.sufficient,
    declaredCents: declared,
    plannedCents: plan.assignedCents,
    allocatedCents: declared === null ? 0 : plan.fundedCents,
    freeCents: declared === null ? null : Math.max(0, declared - plan.assignedCents),
    overcommittedCents: plan.overcommittedCents,
    potentialExtraCents: potential,
  };
}
