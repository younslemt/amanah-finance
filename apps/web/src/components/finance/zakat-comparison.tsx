import Link from 'next/link';
import type { ZakatComparison } from '@/lib/home-view';
import type { ZakatStatusView } from '@/lib/zakat-status';
import { formatCents, formatDate } from '@/lib/format';

const REASON: Record<string, string> = {
  missing_choices: 'des choix restent à faire',
  price_stale: 'le prix des métaux est trop ancien',
  no_calculation: 'aucun calcul',
};
const NISAB: Record<string, string> = { gold: 'or', silver: 'argent' };
const YEAR: Record<string, string> = { lunar: 'lunaire', solar: 'solaire' };

/** Phrase d'explication d'un écart, jamais une correction : les deux montants restent visibles. */
export function zakatGapText(c: ZakatComparison): string | null {
  if (!c.saved || c.differenceCents === null || c.differenceCents === 0) return null;
  return `Écart de ${formatCents(Math.abs(c.differenceCents))} : le calcul enregistré le ${formatDate(c.saved.asOf)} fige les biens, dettes, prix et choix de ce jour-là ; l’estimation actuelle reprend vos données au ${formatDate(c.current.asOf)}. Aucun des deux montants n’est ajusté pour coïncider. Le montant restant se calcule par rapport au calcul enregistré ; enregistrez un nouveau calcul pour changer de référence.`;
}

/**
 * Zakat : dernier calcul enregistré, estimation actuelle, hypothèses et contributions, côte à côte.
 * Même modèle sur l'accueil et la page Zakat (`zakatCommitment`). Jamais présenté comme une
 * obligation établie : le référentiel est provisoire et un calcul incomplet n'affiche aucun montant.
 */
export function ZakatComparisonBlock({ c, view, detailed = false, contributions = true }: { c: ZakatComparison; view: ZakatStatusView; detailed?: boolean; contributions?: boolean }) {
  const line = (k: string) => view.lines.find((l) => l.kind === k);
  const declared = line('declared')?.cents ?? 0;
  const matched = line('bank_matched')?.cents ?? 0;
  const confirmed = line('confirmed')?.cents ?? 0;
  const a = c.current.assumptions;
  const gap = zakatGapText(c);
  return (
    <div className="space-y-2 text-sm" data-testid="zakat-comparaison" data-reference={c.referenceDate}>
      <dl className="space-y-1.5">
        <div className="flex justify-between gap-3" data-testid="zakat-calcul-enregistre">
          <dt className="text-ink-muted">Dernier calcul enregistré{c.saved ? ` (du ${formatDate(c.saved.asOf)})` : ''}</dt>
          <dd className="tabular whitespace-nowrap font-semibold">
            {!c.saved ? 'aucun' : c.saved.dueCents === null ? 'incomplet' : formatCents(c.saved.dueCents)}
          </dd>
        </div>
        <div className="flex justify-between gap-3" data-testid="zakat-estimation-actuelle">
          <dt className="text-ink-muted">Estimation actuelle (au {formatDate(c.current.asOf)}, date de référence)</dt>
          <dd className="tabular whitespace-nowrap font-semibold">
            {c.current.dueCents === null ? `à compléter${c.current.incompleteReason ? ` : ${REASON[c.current.incompleteReason]}` : ''}` : formatCents(c.current.dueCents)}
          </dd>
        </div>
        {contributions ? (<>
        <div className="flex justify-between gap-3" data-testid="zakat-contributions">
          <dt className="text-ink-muted">Contributions déclarées{c.saved ? ' pour ce calcul' : ''}{declared ? ` — dont ${formatCents(matched)} rapprochées, ${formatCents(confirmed)} confirmées` : ''}</dt>
          <dd className="tabular whitespace-nowrap font-semibold">{formatCents(declared)}</dd>
        </div>
        <div className="flex justify-between gap-3 border-t border-mist pt-1.5" data-testid="zakat-reste-detail">
          <dt className="text-ink-muted">{view.remainingLabel}{c.saved ? `, par rapport au calcul du ${formatDate(c.saved.asOf)}` : ''}</dt>
          <dd className="tabular whitespace-nowrap font-semibold">{view.remainingCents === null ? 'non calculable' : formatCents(view.remainingCents)}</dd>
        </div>
        </>) : null}
      </dl>
      {gap ? <p className="text-xs text-ink-muted" data-testid="zakat-ecart">{gap}</p> : null}
      {c.ignoredFutureContributions > 0 ? (
        <p className="text-xs text-ink-muted" data-testid="zakat-contributions-futures">{c.ignoredFutureContributions} contribution(s) datée(s) après le {formatDate(c.referenceDate)} ne sont pas comptées.</p>
      ) : null}
      {detailed ? (
        <div className="rounded-md bg-mist p-3 text-xs" data-testid="zakat-hypotheses">
          <p className="font-medium">Hypothèses de l’estimation actuelle</p>
          {a ? (
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              <li>Référentiel {a.rulesetVersion}, provisoire : en attente de validation par un comité charia qualifié.</li>
              <li>Nisab : {a.nisabBasis ? NISAB[a.nisabBasis] : 'non choisi'} · année : {a.yearBasis ? YEAR[a.yearBasis] : 'non choisie'}.</li>
              <li>Prix des métaux : {a.pricesAsOf ? `du ${formatDate(a.pricesAsOf)}` : 'aucun prix saisi'}.</li>
            </ul>
          ) : <p className="mt-1">Calcul non lancé : des choix restent à faire.</p>}
          {c.saved ? (
            <p className="mt-2">{c.saved.assumptionsStored
              ? 'Le calcul enregistré conserve ses propres biens, dettes, prix et choix : voir l’historique des calculs.'
              : 'Calcul de démonstration : les biens, prix et choix de ce calcul enregistré ne sont pas conservés.'}</p>
          ) : null}
        </div>
      ) : null}
      <p className="text-xs text-ink-muted">Estimation indicative selon votre méthode : ni fatwa ni obligation établie. <Link href="/dons" className="underline">Contributions</Link></p>
    </div>
  );
}
