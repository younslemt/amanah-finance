import { describe, expect, it } from 'vitest';
import { analyzeFinances, buildSavingsPlan, capacityForGoal, capacityLedger, planGoal, recommend, type Goal, type GoalAllocation } from '../src/index.ts';

// Famille fictive : capacité d'épargne de 500 €/mois
const asOf = '2026-11-20';
const g = (id: string, kind: Goal['kind'], target: number, date: string, monthly: number, priority: number): Goal =>
  ({ id, kind, name: id, targetCents: target, targetDate: date, monthlyCapacityCents: monthly, priority });
const goals = [
  g('aid', 'eid_al_adha', 33_000, '2027-05-17', 5_000, 2),
  g('hajj', 'hajj', 900_000, '2031-05-01', 15_000, 3),
  g('etudes', 'children_education', 1_200_000, '2036-09-01', 10_000, 4),
  g('reserve', 'emergency_fund', 600_000, '2028-11-01', 10_000, 1),
];
const allocations: GoalAllocation[] = [{ goalId: 'aid', amountCents: 10_000, allocatedOn: '2026-10-15' }];
const withPlans = (list: Goal[]) => list.map((goal) => ({ goal, plan: planGoal(goal, allocations, asOf) }));

describe('plan d’épargne des projets', () => {
  it('exemple : 500 € de capacité, 400 € affectés, 100 € libres, aucun déséquilibre', () => {
    const p = buildSavingsPlan({ asOf, estimatedCapacityCents: null, declaredCapacityCents: 50_000, goals: withPlans(goals), allocations });
    expect(p).toMatchObject({ capacityCents: 50_000, capacitySource: 'declared', assignedCents: 40_000, freeCents: 10_000, overcommittedCents: 0 });
    expect(p.lines.map((l) => l.goalId)).toEqual(['reserve', 'aid', 'hajj', 'etudes']); // priorité, puis échéance
    expect(p.lines.every((l) => l.fundedCents === l.plannedCents)).toBe(true);
    expect(p.lines.reduce((s, l) => s + l.fundedCents, 0)).toBeLessThanOrEqual(50_000);
  });

  it('seule la capacité déclarée est répartie ; l’estimation des relevés n’est jamais utilisée seule', () => {
    expect(buildSavingsPlan({ asOf, estimatedCapacityCents: 50_000, declaredCapacityCents: 45_000, goals: withPlans(goals), allocations })).toMatchObject({ capacitySource: 'declared', freeCents: 5_000 });
    // Excédent historique de 1 723 € sans déclaration : rien n'est réparti, l'estimation est conservée pour information
    const notDeclared = buildSavingsPlan({ asOf, estimatedCapacityCents: 172_300, declaredCapacityCents: null, goals: withPlans(goals), allocations });
    expect(notDeclared).toMatchObject({ capacityCents: null, capacitySource: 'unknown', freeCents: null, estimatedCapacityCents: 172_300 });
    expect(capacityForGoal(notDeclared, '__nouveau__').availableCents).toBe(null);
    const unknown = buildSavingsPlan({ asOf, estimatedCapacityCents: null, declaredCapacityCents: null, goals: withPlans(goals), allocations });
    expect(unknown).toMatchObject({ capacitySource: 'unknown', freeCents: null, overcommittedCents: 0 });
  });

  it('dépassement de capacité : aucune double allocation, les derniers projets sont sous-financés et retardés', () => {
    const p = buildSavingsPlan({ asOf, estimatedCapacityCents: null, declaredCapacityCents: 30_000, goals: withPlans(goals), allocations });
    expect(p.overcommittedCents).toBe(10_000);
    expect(p.lines.reduce((s, l) => s + l.fundedCents, 0)).toBe(30_000);
    const hajj = p.lines.find((l) => l.goalId === 'hajj')!;
    const etudes = p.lines.find((l) => l.goalId === 'etudes')!;
    expect(hajj).toMatchObject({ plannedCents: 15_000, fundedCents: 15_000 });
    expect(etudes).toMatchObject({ plannedCents: 10_000, fundedCents: 0, fundedDate: null, status: 'underfunded' });
    expect(p.imbalance).toMatchObject({ overcommitted: true, underfundedGoals: 1 });
  });

  it('capacité vue d’un projet : engagée par les autres projets, disponible pour celui-ci, jamais comptée deux fois', () => {
    const p = buildSavingsPlan({ asOf, estimatedCapacityCents: null, declaredCapacityCents: 50_000, goals: withPlans(goals), allocations });
    // Aïd : les autres projets engagent 150 + 100 + 100 = 350 € ; 150 € restent pour lui (dont ses 50 € prévus)
    expect(capacityForGoal(p, 'aid')).toEqual({ capacityCents: 50_000, capacitySource: 'declared', engagedByOthersCents: 35_000, availableCents: 15_000 });
    const tight = buildSavingsPlan({ asOf, estimatedCapacityCents: null, declaredCapacityCents: 30_000, goals: withPlans(goals), allocations });
    expect(capacityForGoal(tight, 'etudes').availableCents).toBe(0); // les autres dépassent déjà la capacité
    const unknown = buildSavingsPlan({ asOf, estimatedCapacityCents: null, declaredCapacityCents: null, goals: withPlans(goals), allocations });
    expect(capacityForGoal(unknown, 'aid').availableCents).toBe(null);
    // Un nouveau projet sans ligne : toute la capacité non engagée lui est disponible
    expect(capacityForGoal(p, 'nouveau')).toMatchObject({ engagedByOthersCents: 40_000, availableCents: 10_000 });
  });

  it('modifier les priorités change qui est servi en premier', () => {
    const reordered = goals.map((x) => (x.id === 'etudes' ? { ...x, priority: 1 } : x.id === 'reserve' ? { ...x, priority: 5 } : x));
    const p = buildSavingsPlan({ asOf, estimatedCapacityCents: null, declaredCapacityCents: 30_000, goals: withPlans(reordered), allocations });
    expect(p.lines.find((l) => l.goalId === 'etudes')!.fundedCents).toBe(10_000);
    expect(p.lines.find((l) => l.goalId === 'reserve')!.status).toBe('underfunded');
  });

  it('incidence sur les dates : retard estimé au montant prévu insuffisant', () => {
    const tight = [g('voyage', 'personal', 600_000, '2027-11-20', 10_000, 1)]; // 12 mois, 500 € nécessaires
    const p = buildSavingsPlan({ asOf, estimatedCapacityCents: null, declaredCapacityCents: 50_000, goals: withPlans(tight), allocations });
    expect(p.lines[0]).toMatchObject({ status: 'late', delayMonths: 48, plannedDate: '2031-11-20' });
  });

  it('projets en pause ou réalisés : hors plan', () => {
    const p = buildSavingsPlan({ asOf, estimatedCapacityCents: null, declaredCapacityCents: 50_000,
      goals: withPlans([{ ...goals[0]!, lifecycle: 'paused' }, { ...goals[1]!, lifecycle: 'achieved', realizedOn: '2026-11-01' }, goals[2]!]), allocations });
    expect(p.lines.map((l) => l.goalId)).toEqual(['etudes']);
  });
});

describe('R7 — objectif en retard', () => {
  const insufficient = analyzeFinances({ asOf, transactions: [], categories: [] });
  const late = g('voyage', 'personal', 600_000, '2027-11-20', 10_000, 1);
  const rec = (list: Goal[], pace?: number) => recommend({ analysis: insufficient, asOf, allocations,
    goals: list.map((goal) => ({ goal, plan: planGoal(goal, allocations, asOf, pace), paceCents: pace })) });

  it('retard expliqué : données, effort supplémentaire, scénarios ; même sans historique bancaire', () => {
    const r = rec([late]);
    expect(r.map((x) => x.ruleId)).toEqual(['R0', 'R7']);
    const r7 = r[1]!;
    expect(r7.finding).toEqual({ code: 'goal_late', params: { goalName: 'voyage', targetDate: '2027-11-20', projectedDate: '2031-11-20', delayMonths: 48, overdue: 0, remainingCents: 600_000 } });
    expect(r7.proposal.params).toMatchObject({ extraMonthlyCents: 40_000, newMonthlyCents: 50_000, laterDate: '2031-11-20', reachableCents: 120_000, correctedDate: '2027-11-20' });
    expect(r7.data.map((d) => d.code)).toEqual(['goal_target', 'goal_saved', 'goal_pace', 'goal_required', 'goal_months_left']);
    expect(r7.data.find((d) => d.code === 'goal_pace')!.source).toBe('goal_declared_pace');
    expect(r7.impact).toBeNull();
    expect(r7.action).toEqual({ code: 'open_goal', href: '/goals/voyage' });
  });

  it('aucune date promise sans rythme ; rien pour un projet à l’heure, en pause ou au rythme inconnu', () => {
    const zero = rec([{ ...late, monthlyCapacityCents: 0 }])[1]!;
    expect(zero.finding.params.projectedDate).toBe('');
    expect(zero.proposal.params.laterDate).toBe('');
    expect(rec([{ ...late, monthlyCapacityCents: 60_000 }]).map((x) => x.ruleId)).toEqual(['R0']);
    expect(rec([{ ...late, lifecycle: 'paused' }]).map((x) => x.ruleId)).toEqual(['R0']);
    expect(rec([{ ...late, monthlyCapacityCents: undefined }]).map((x) => x.ruleId)).toEqual(['R0']);
  });

  it('échéance dépassée : priorité plus haute', () => {
    const overdue = rec([{ ...late, targetDate: '2026-10-01' }])[1]!;
    expect(overdue.severity).toBe('high');
    expect(overdue.finding.params.overdue).toBe(1);
  });
});

describe('registre de capacité : mêmes définitions pour l’accueil, le plan, les projets et les recommandations', () => {
  // Chiffres de l'audit du 21 décembre 2026 (démonstration) : excédent 1 722,96 €, capacité déclarée 500 €, 50 € prévus
  const audit = [g('aid', 'eid_al_adha', 33_000, '2027-05-17', 5_000, 2), { ...g('hajj', 'hajj', 1_400_000, '2031-05-01', 0, 3), monthlyCapacityCents: undefined }];
  const empty = analyzeFinances({ asOf, transactions: [], categories: [] });
  const analysis = { ...empty, reliability: 'medium' as const, capacity: { ...empty.capacity, observedCents: 172_296, estimatedCents: 172_296, monthsUsed: 3 } };

  it('six notions distinctes, réconciliées', () => {
    const plan = buildSavingsPlan({ asOf, estimatedCapacityCents: 172_296, declaredCapacityCents: 50_000, goals: withPlans(audit), allocations });
    const c = capacityLedger(plan, { observedCents: 172_296, estimatedCents: 172_296, monthsUsed: 3, sufficient: true });
    expect(c).toEqual({
      observedSurplusCents: 172_296, observedMonths: 3, observedSufficient: true,
      declaredCents: 50_000, plannedCents: 5_000, allocatedCents: 5_000, freeCents: 45_000, overcommittedCents: 0, potentialExtraCents: 122_296,
    });
    // Accueil (plan) = projets (capacityForGoal) = recommandations (R4) : 450 €
    expect(capacityForGoal(plan, '__accueil__').availableCents).toBe(c.freeCents);
    // Les mises de côté passées (rythme observé de 500 €) ne réduisent pas la capacité libre
    const r4 = recommend({ analysis, asOf, allocations,
      goals: withPlans(audit).map((x) => ({ ...x, paceCents: 50_000 })),
      declaredCapacity: { declaredCents: c.declaredCents, plannedCents: c.plannedCents } }).find((x) => x.ruleId === 'R4')!;
    expect(r4.finding.params).toMatchObject({ freeCents: c.freeCents, capacityCents: c.declaredCents, committedCents: c.plannedCents, potentialCents: c.potentialExtraCents });
    // Jamais l'excédent observé comme capacité libre
    expect(r4.finding.params.freeCents).not.toBe(172_296 - 55_000);
    // Libre + planifiée = déclarée quand le plan est équilibré ; le potentiel est à part
    expect(c.freeCents! + c.plannedCents).toBe(c.declaredCents);
  });

  it('sans déclaration : capacité libre inconnue, potentiel entier à confirmer, rien d’affecté', () => {
    const plan = buildSavingsPlan({ asOf, estimatedCapacityCents: 172_296, declaredCapacityCents: null, goals: withPlans(audit), allocations });
    expect(capacityLedger(plan, { observedCents: 172_296, estimatedCents: 172_296, monthsUsed: 3, sufficient: true }))
      .toMatchObject({ declaredCents: null, allocatedCents: 0, freeCents: null, potentialExtraCents: 172_296 });
  });

  it('plan au-delà de la capacité : affectée ≤ déclarée, dépassement signalé, libre à zéro', () => {
    const plan = buildSavingsPlan({ asOf, estimatedCapacityCents: null, declaredCapacityCents: 30_000, goals: withPlans(goals), allocations });
    const c = capacityLedger(plan, { observedCents: null, estimatedCents: null, monthsUsed: 1, sufficient: false });
    expect(c).toMatchObject({ declaredCents: 30_000, plannedCents: 40_000, allocatedCents: 30_000, freeCents: 0, overcommittedCents: 10_000, observedSurplusCents: null, potentialExtraCents: null });
  });
});
