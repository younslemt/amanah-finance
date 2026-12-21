/**
 * Vue d'ensemble du foyer : assemble les résultats des moteurs pour l'interface.
 * Fonction pure, sans React ni Supabase : testable seule et réutilisable en natif.
 */
import {
  analyzeFinances, recommend, type AnalysisBudget, type AnalysisCategory, type CategoryNature, type FinancialAnalysis, type Recommendation,
  buildSavingsPlan, calculateZakat, capacityLedger, type CapacityLedger, isArchived, computeNetWorth, detectInterest, isPlannable, type SavingsPlan, observedMonthlyPace, planEmergencyFund, planGoal, summarizeMonth,
  type Goal, type GoalAllocation, type GoalPlan, type MetalPrice, type MonthSummary,
  summarizePurification, type PurificationCandidate, type PurificationItem, type PurificationSummary, type Transaction, type WealthSummary, type ZakatAsset, type ZakatLiability,
  type PreparedZakat, type PriceEntry, type ZakatChoices, type ZakatResult, prepareZakat,
} from '@amanah/engines';

export interface HouseholdAccount { id: string; name: string; type: string; balanceCents: number; ibanLast4?: string; countsAsReserve?: boolean | null }

export interface HouseholdData {
  asOf: string;
  accounts: HouseholdAccount[];
  transactions: Transaction[];
  categories: AnalysisCategory[];
  budget: Array<{ categorySlug: string; limitCents: number }>;
  /** Plafonds de tous les mois chargés (dépassements répétés, budget reconduit). */
  budgetHistory?: AnalysisBudget[];
  /** Nature fixe / variable choisie par le foyer. */
  natureOverrides?: Record<string, CategoryNature>;
  /** Séries écartées par le foyer (« pas une dépense récurrente »). */
  notRecurring?: string[];
  /** Recommandations écartées, faites ou reportées par la personne connectée. */
  hiddenRecommendations?: string[];
  /** Décisions du foyer sur les rapprochements de virements (clé « débit|crédit »). */
  transferDecisions?: Array<[string, 'confirmed' | 'rejected']>;
  goals: Goal[];
  allocations: GoalAllocation[];
  /** Tous les actifs, y compris les soldes de comptes (voir accountsToAssets). */
  assets: ZakatAsset[];
  liabilities: ZakatLiability[];
  prices: { gold: MetalPrice | null; silver: MetalPrice | null };
  /** Prix saisis (personnels ou de référence), avec leur source. */
  priceEntries?: PriceEntry[];
  /** Capacité d'épargne mensuelle déclarée par le foyer (prime sur l'estimation). */
  declaredSavingsCapacityCents?: number | null;
  /** Choix Zakat de la personne connectée : rien n'est supposé. */
  zakat: { choices: ZakatChoices };
  emergencyFundMonths: 3 | 6;
  /** Mode réel : éléments de purification visibles (consentement article 9) ; absent en démonstration. */
  purificationItems?: PurificationItem[];
}

export interface HouseholdSnapshot {
  asOf: string;
  isEmpty: boolean;
  totalBalanceCents: number;
  wealth: WealthSummary;
  month: MonthSummary;
  previousMonths: MonthSummary[];
  emergencyFund: ReturnType<typeof planEmergencyFund>;
  goals: Array<{ goal: Goal; plan: GoalPlan }>;
  /** Résultat nul tant qu'un choix méthodologique nécessaire manque (voir prepared.missing). */
  zakat: { result: ZakatResult | null; prepared: PreparedZakat };
  purification: { candidates: PurificationCandidate[]; detectedCreditedCents: number; summary: PurificationSummary | null };
  /** Analyse financière des mois complets (Sprint 3). */
  analysis: FinancialAnalysis;
  recommendations: Recommendation[];
  /** Plan d'épargne des projets (Sprint 5). */
  savingsPlan: SavingsPlan;
  /** Définitions de capacité communes à l'accueil, au plan, aux projets et aux recommandations. */
  capacity: CapacityLedger;
}

const LIQUID = new Set(['current', 'savings', 'regulated_savings', 'cash']);

/** Les soldes de comptes liquides deviennent des actifs : une seule source de vérité, pas de double saisie. */
export function accountsToAssets(accounts: HouseholdAccount[]): ZakatAsset[] {
  return accounts
    .filter((a) => LIQUID.has(a.type) && a.balanceCents > 0)
    .map((a) => ({ id: `account:${a.id}`, kind: a.type === 'cash' ? 'cash' : 'bank_balance', label: a.name, valueCents: a.balanceCents }));
}

export function previousMonthKeys(asOf: string, count: number): string[] {
  const [y, m] = asOf.split('-').map(Number);
  const keys: string[] = [];
  for (let i = 1; i <= count; i++) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    keys.push(d.toISOString().slice(0, 7));
  }
  return keys;
}

export function buildSnapshot(data: HouseholdData): HouseholdSnapshot {
  const currentMonth = data.asOf.slice(0, 7);
  const month = summarizeMonth(currentMonth, data.transactions, data.categories, data.budget);
  const previousMonths = previousMonthKeys(data.asOf, 3).map((k) => summarizeMonth(k, data.transactions, data.categories, data.budget));

  // Dépenses essentielles moyennes sur les mois disponibles
  const complete = previousMonths.filter((m) => m.expenseCents > 0);
  const avgEssential = complete.length ? Math.round(complete.reduce((s, m) => s + m.essentialExpenseCents, 0) / complete.length) : 0;
  const totalBalance = data.accounts.filter((a) => LIQUID.has(a.type)).reduce((s, a) => s + a.balanceCents, 0);

  // Rythme observé sur 3 mois ; sans historique, le statut reste « à déterminer »
  const goals = data.goals.map((goal) => ({
    goal,
    plan: planGoal(goal, data.allocations, data.asOf, observedMonthlyPace(data.allocations, goal.id, data.asOf)),
  }));
  // Les sommes affectées aux objectifs restent sur les comptes : la réserve = liquidités non affectées
  // Projets archivés : hors calcul (comme avant leur conservation pour consultation)
  const allocated = goals.filter((g) => !isArchived(g.goal)).reduce((s, g) => s + g.plan.savedCents, 0);
  const emergencyFund = planEmergencyFund(avgEssential, data.emergencyFundMonths, Math.max(0, totalBalance - allocated));

  const prepared = prepareZakat({
    asOf: data.asOf, currency: 'EUR', choices: data.zakat.choices,
    assets: data.assets, liabilities: data.liabilities, prices: data.prices,
  });
  const zakat = { result: prepared.input ? calculateZakat(prepared.input) : null, prepared };

  const candidates = detectInterest(data.transactions);

  const analysis = analyzeFinances({
    asOf: data.asOf,
    transactions: data.transactions,
    categories: data.categories,
    budgets: data.budgetHistory ?? data.budget.map((b) => ({ ...b, month: currentMonth })),
    accounts: data.accounts.map((a) => ({ id: a.id, type: a.type, balanceCents: a.balanceCents, countsAsReserve: a.countsAsReserve, ibanLast4: a.ibanLast4 })),
    transferDecisions: new Map(data.transferDecisions ?? []),
    natureOverrides: data.natureOverrides,
    notRecurring: new Set(data.notRecurring ?? []),
    reserveMonths: data.emergencyFundMonths,
  });
  // Plan d'épargne : répartition de la capacité DÉCLARÉE entre projets, sans double allocation
  const savingsPlan = buildSavingsPlan({
    asOf: data.asOf, estimatedCapacityCents: analysis.capacity.estimatedCents,
    declaredCapacityCents: data.declaredSavingsCapacityCents ?? null, goals, allocations: data.allocations,
  });
  const capacity = capacityLedger(savingsPlan, {
    observedCents: analysis.capacity.observedCents, estimatedCents: analysis.capacity.estimatedCents,
    monthsUsed: analysis.capacity.monthsUsed, sufficient: analysis.reliability !== 'insufficient',
  });
  const recommendations = recommend({
    analysis, hidden: new Set(data.hiddenRecommendations ?? []),
    // Projets en pause ou réalisés : hors planification (pas de recommandation de rattrapage)
    goals: goals.filter((g) => isPlannable(g.goal)).map((g) => ({ ...g, paceCents: observedMonthlyPace(data.allocations, g.goal.id, data.asOf) })),
    asOf: data.asOf, allocations: data.allocations,
    // Même capacité que l'accueil et le plan : déclarée, moins les montants déjà prévus
    declaredCapacity: { declaredCents: capacity.declaredCents, plannedCents: capacity.plannedCents },
  });

  return {
    asOf: data.asOf,
    isEmpty: data.accounts.length === 0 && data.transactions.length === 0 && data.goals.length === 0 && data.assets.length === 0,
    totalBalanceCents: totalBalance,
    wealth: computeNetWorth(data.assets, data.liabilities, data.prices, data.asOf),
    month,
    previousMonths,
    emergencyFund,
    goals,
    zakat,
    purification: { candidates, detectedCreditedCents: candidates.reduce((s, c) => s + c.creditedCents, 0), summary: data.purificationItems ? summarizePurification(data.purificationItems) : null },
    analysis,
    recommendations,
    savingsPlan,
    capacity,
  };
}
