import Link from 'next/link';
import type { ReactNode } from 'react';
import type { CapacityLedger } from '@amanah/engines';
import { formatCents } from '@/lib/format';

/**
 * Capacité d'épargne : six notions distinctes, mêmes définitions sur l'accueil, le plan d'épargne,
 * les projets et les recommandations (`capacityLedger`). Aucune ne s'additionne aux autres ni au
 * solde des comptes, et l'excédent observé n'est jamais présenté comme disponible.
 */
export function CapacityLedgerList({ c, tone = 'light', round = true }: { c: CapacityLedger; tone?: 'light' | 'dark'; round?: boolean }) {
  const perMonth = (cents: number) => `${formatCents(cents, { round })} / mois`;
  const dt = tone === 'dark' ? 'text-primary-100' : 'text-ink-muted';
  const link = tone === 'dark' ? 'text-ivory underline underline-offset-4' : 'text-primary-800 underline underline-offset-4';
  const row = (id: string, label: string, value: ReactNode, hint?: string) => (
    <div className="flex flex-wrap justify-between gap-x-3" data-testid={id}>
      <dt className={dt}>{label}{hint ? <span className="block text-xs">{hint}</span> : null}</dt>
      <dd className="tabular font-semibold">{value}</dd>
    </div>
  );
  const declared = c.declaredCents;
  return (
    <dl className="space-y-1.5 text-sm" data-testid="registre-capacite" data-free={c.freeCents ?? ''} data-declared={c.declaredCents ?? ''} data-planned={c.plannedCents} data-observed={c.observedSurplusCents ?? ''}>
      {row('excedent-observe', 'Excédent mensuel observé',
        c.observedSufficient && c.observedSurplusCents !== null
          ? (c.observedSurplusCents >= 0 ? perMonth(c.observedSurplusCents) : `déficit de ${perMonth(-c.observedSurplusCents)}`)
          : 'données insuffisantes',
        'constat sur vos relevés, pas une somme disponible')}
      {row('capacite-declaree', 'Capacité d’épargne déclarée',
        declared === null ? <Link href="/budget/plan-epargne" className={link}>Indiquer ma capacité</Link> : perMonth(declared),
        'ce que vous dites pouvoir épargner : seule cette capacité est répartie')}
      {row('capacite-planifiee', 'Capacité planifiée', perMonth(c.plannedCents), 'montants mensuels prévus pour vos projets')}
      {declared !== null ? row('capacite-affectee', 'Capacité déjà affectée', perMonth(c.allocatedCents),
        c.overcommittedCents > 0 ? `vos projets prévoient ${formatCents(c.overcommittedCents, { round })} de plus que votre capacité` : 'part des montants prévus couverte par votre capacité') : null}
      {row('capacite-libre', 'Capacité libre', c.freeCents === null ? 'à déterminer' : perMonth(c.freeCents),
        c.freeCents === null ? 'indiquez votre capacité pour la connaître' : 'déclarée, pas encore prévue pour un projet')}
      {c.potentialExtraCents !== null && c.potentialExtraCents > 0 ? row('potentiel-a-confirmer',
        declared === null ? 'Capacité potentielle, à confirmer' : 'Capacité supplémentaire potentielle, à confirmer',
        perMonth(c.potentialExtraCents), 'estimée d’après vos relevés ; jamais utilisée sans votre confirmation') : null}
    </dl>
  );
}

/** Phrase de lecture commune : ce que chaque montant est, et ce qu'il n'est pas. */
export function capacitySynthesis(c: CapacityLedger): string {
  const observed = c.observedSufficient
    ? `L’excédent observé est un constat sur vos ${c.observedMonths} derniers mois complets : ce n’est pas une somme disponible.`
    : `Nous disposons de moins de 3 mois complets d’opérations : importez au moins 3 mois pour connaître votre excédent observé.`;
  const plan = c.declaredCents === null
    ? ' Tant que vous n’avez pas déclaré votre capacité d’épargne, rien n’est réparti entre vos projets.'
    : ' Votre plan d’épargne ne répartit que la capacité que vous avez déclarée ; la capacité libre en fait partie.';
  return `${observed}${plan} Ces montants ne s’additionnent pas et ne s’ajoutent pas à votre solde.`;
}
