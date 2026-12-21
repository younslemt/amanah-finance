import { describe, expect, it } from 'vitest';
import { capacityForGoal } from '@amanah/engines';
import { getDemoHousehold } from './demo.ts';
import { buildSnapshot } from './snapshot.ts';
import { buildHomeView, purificationOverview, zakatCommitment } from './home-view.ts';
import { DEMO_CALCS, DEMO_CONTRIBUTIONS, DEMO_USER } from './demo-donations.ts';
import { initialDemoState } from './goals/demo-state.ts';
import { findingText } from './recommendation-text.ts';

/**
 * Réconciliation entre modules (audit fonctionnel du 21 décembre 2026, démonstration Netlify).
 * Chaque montant affiché provient d'une seule source ; deux montants de natures différentes
 * restent distincts et sont expliqués, jamais ajustés pour coïncider.
 */
const records = { userId: DEMO_USER, calculations: DEMO_CALCS, contributions: DEMO_CONTRIBUTIONS };
const setup = () => {
  const data = getDemoHousehold();
  const s = buildSnapshot(data);
  const v = buildHomeView({ religiousEnabled: true, layoutPreference: null, snapshot: s, data, calendar: [], suggestions: [], zakatRecords: records });
  return { data, s, v };
};

describe('capacité d’épargne : accueil = plan = projets = recommandations', () => {
  it('avant correction, 450 € (accueil) et 1 173 € (recommandations) ; après, une seule capacité libre de 450 €', () => {
    const { s, v } = setup();
    const c = v.situation.capacity;
    expect(c).toMatchObject({ observedSurplusCents: 172_296, declaredCents: 50_000, plannedCents: 5_000, allocatedCents: 5_000, freeCents: 45_000 });
    expect(s.savingsPlan.freeCents).toBe(45_000);
    expect(capacityForGoal(s.savingsPlan, '__nouveau__').availableCents).toBe(45_000);
    const r4 = s.recommendations.find((r) => r.ruleId === 'R4')!;
    expect(r4.finding.params.freeCents).toBe(45_000);
    expect(r4.finding.params.freeCents).not.toBe(117_296); // ancien calcul : excédent observé − rythmes passés
    expect(findingText(r4)).toMatch(/Vous avez déclaré pouvoir épargner 500\s€/);
    expect(findingText(r4)).toContain('à confirmer');
  });

  it('modifier le montant prévu d’un projet change la capacité libre partout, à l’identique', () => {
    const state = initialDemoState();
    state.goals = state.goals.map((g) => (g.id === 'goal-omra' ? { ...g, monthlyCapacityCents: 15_000 } : g));
    const data = getDemoHousehold(state);
    const s = buildSnapshot(data);
    expect(s.capacity).toMatchObject({ plannedCents: 20_000, freeCents: 30_000 });
    expect(s.recommendations.find((r) => r.ruleId === 'R4')!.finding.params.freeCents).toBe(30_000);
    expect(capacityForGoal(s.savingsPlan, '__nouveau__').availableCents).toBe(30_000);
  });

  it('sans capacité déclarée : rien n’est réparti, l’estimation est « à confirmer »', () => {
    const data = { ...getDemoHousehold(), declaredSavingsCapacityCents: null };
    const s = buildSnapshot(data);
    expect(s.capacity).toMatchObject({ declaredCents: null, freeCents: null, potentialExtraCents: 172_296 });
    const r4 = s.recommendations.find((r) => r.ruleId === 'R4')!;
    expect(r4).toMatchObject({ finding: { code: 'capacity_to_confirm' }, impact: null });
    expect(capacityForGoal(s.savingsPlan, '__nouveau__').availableCents).toBe(null);
  });
});

describe('Zakat : calcul enregistré et estimation actuelle, côte à côte', () => {
  it('480 € enregistrés le 31/10, 418,63 € estimés au 09/11 : écart de 61,37 € expliqué, jamais corrigé', () => {
    const { s, v } = setup();
    const z = v.commitments!.zakat;
    expect(z.comparison).toMatchObject({
      referenceDate: s.asOf,
      saved: { asOf: '2026-10-31', dueCents: 48_000, assumptionsStored: false },
      current: { asOf: s.asOf, dueCents: 41_863, assumptions: { nisabBasis: 'silver', yearBasis: 'lunar', pricesAsOf: '2026-11-06' } },
      differenceCents: 6_137,
    });
    // Le montant restant se calcule par rapport au calcul enregistré, avec les contributions datées avant la référence
    expect(z.view.lines.find((l) => l.kind === 'declared')!.cents).toBe(25_000);
    expect(z.view.remainingCents).toBe(23_000);
    // Même modèle pour l'accueil, Mes engagements et la page Zakat
    expect(zakatCommitment(s, records).comparison).toEqual(z.comparison);
  });

  it('une contribution datée après la date de référence n’est pas comptée', () => {
    const { s } = setup();
    const late = { ...records, contributions: [...DEMO_CONTRIBUTIONS, { id: 'futur', owner_id: DEMO_USER, kind: 'zakat' as const, amount_cents: 10_000, paid_on: '2026-12-01', beneficiary_label: null, zakat_calculation_id: 'demo-calc' }] };
    const z = zakatCommitment(s, late);
    expect(z.view.lines.find((l) => l.kind === 'declared')!.cents).toBe(25_000);
    expect(z.comparison.ignoredFutureContributions).toBe(1);
  });

  it('calcul incomplet : aucune estimation présentée comme établie', () => {
    const data = getDemoHousehold();
    const s = buildSnapshot({ ...data, zakat: { ...data.zakat, choices: { ...data.zakat.choices, yearBasis: null } } });
    const z = zakatCommitment(s, null);
    expect(z.comparison.current).toMatchObject({ dueCents: null, incompleteReason: 'missing_choices' });
    expect(z.view.remainingCents).toBe(null);
  });

  it('sans consentement religieux : aucun engagement religieux sur l’accueil', () => {
    const data = getDemoHousehold();
    const s = buildSnapshot(data);
    const v = buildHomeView({ religiousEnabled: false, layoutPreference: null, snapshot: s, data, calendar: [], suggestions: [], zakatRecords: null });
    expect(v.commitments).toBe(null);
  });
});

describe('purification : un intérêt détecté n’est pas un montant à purifier', () => {
  it('24,57 € d’intérêts détectés, aucun montant confirmé, don déclaré à part et jamais déduit', () => {
    const { s, data, v } = setup();
    const p = v.commitments!.purification;
    expect(p).toEqual({
      detected: { count: 2, creditedCents: 2_457 },
      toDetermine: { count: 0, creditedCents: 0 },
      confirmedToPurifyCents: 0,
      purifiedCents: null,
      declaredGifts: { count: 1, cents: 2_457 },
    });
    expect(purificationOverview(s, data, records)).toEqual(p);
  });

  it('mode réel : décisions séparées (à déterminer, confirmé, réalisé)', () => {
    const data = { ...getDemoHousehold(), purificationItems: [
      { id: 'a', creditedCents: 1_000, amountToPurifyCents: null, status: 'detected' as const },
      { id: 'b', creditedCents: 2_000, amountToPurifyCents: null, status: 'confirmed' as const },
      { id: 'c', creditedCents: 1_500, amountToPurifyCents: 1_800, status: 'confirmed' as const },
      { id: 'd', creditedCents: 900, amountToPurifyCents: 900, status: 'purified' as const },
    ] };
    const s = buildSnapshot(data);
    expect(purificationOverview(s, data, null)).toEqual({
      detected: { count: 1, creditedCents: 1_000 }, toDetermine: { count: 1, creditedCents: 2_000 },
      confirmedToPurifyCents: 1_800, purifiedCents: 900, declaredGifts: { count: 0, cents: 0 },
    });
  });
});

describe('date de référence de la démonstration', () => {
  it('aucune donnée fictive de Zakat ou de dons n’est postérieure à la date de départ', () => {
    const { s } = setup();
    expect(DEMO_CONTRIBUTIONS.every((c) => c.paid_on <= s.asOf)).toBe(true);
    expect(DEMO_CALCS.every((c) => c.as_of <= s.asOf)).toBe(true);
  });
});
