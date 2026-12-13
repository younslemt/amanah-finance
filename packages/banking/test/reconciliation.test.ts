import { describe, expect, it } from 'vitest';
import { dropKnownReferences, dropOverlap, matchExistingAccount, normalizeForImport, overlapCounts, type ExistingAccount } from '../src/adapters.ts';
import type { ProviderTransaction } from '../src/provider.ts';

const tx = (bookedOn: string, amountCents: number, description: string, externalId?: string): ProviderTransaction =>
  ({ bookedOn, amountCents, currency: 'EUR', description, ...(externalId ? { externalId } : {}) }) as ProviderTransaction;

describe('rapprochements entre sources (données fictives)', () => {
  it('relevé CSV puis API : chaque opération CSV absorbe une seule opération bancaire identique', () => {
    const csv = [tx('2026-11-03', -850_00, 'DOMICILIATION LOYER FICTIF'), tx('2026-11-05', -12_00, 'BOULANGERIE')];
    const api = [
      tx('2026-11-03', -850_00, 'Loyer fictif novembre', 'r1'),
      tx('2026-11-05', -12_00, 'Boulangerie fictive', 'r2'),
      tx('2026-11-05', -12_00, 'Boulangerie fictive', 'r3'), // deuxième achat réel le même jour
      tx('2026-11-06', 2_450_00, 'Salaire fictif', 'r4'),
    ];
    const r = dropOverlap(api, overlapCounts(csv));
    expect(r.overlaps.map((t) => t.externalId)).toEqual(['r1', 'r2']);
    expect(r.fresh.map((t) => t.externalId)).toEqual(['r3', 'r4']);
  });

  it('API puis relevé CSV : les lignes déjà reçues par la banque ne sont pas réimportées', () => {
    const api = [tx('2026-11-03', -850_00, 'Loyer fictif', 'r1')];
    const csv = [tx('2026-11-03', -850_00, 'DOMICILIATION LOYER'), tx('2026-11-04', -5_00, 'CAFE')];
    expect(dropOverlap(csv, overlapCounts(api)).fresh.map((t) => t.description)).toEqual(['CAFE']);
  });

  it('synchronisations successives : la référence bancaire déjà enregistrée écarte l’opération même si son libellé a changé', () => {
    const second = [tx('2026-11-03', -850_00, 'Loyer fictif (libellé complété)', 'r1'), tx('2026-11-07', -9_99, 'Abonnement', 'r9')];
    const r = dropKnownReferences(second, new Set(['r1']));
    expect(r.fresh.map((t) => t.externalId)).toEqual(['r9']);
    // et l'empreinte du pipeline commun reste la seconde barrière
    const first = normalizeForImport([tx('2026-11-07', -9_99, 'Abonnement', 'r9')], [], new Set());
    expect(normalizeForImport(r.fresh, [], new Set(first.toInsert.map((t) => t.dedupeHash))).toInsert).toEqual([]);
  });

  it('compte à relier : même compte, renouvellement (identité stable ou fin d’IBAN), compte manuel, sinon création', () => {
    const existing: ExistingAccount[] = [
      { id: 'a-relie', connectionId: 'c1', externalId: 'uid-ancien', stableKey: 'idh-1', ibanLast4: '6769', currency: 'EUR', archived: false },
      { id: 'a-manuel', connectionId: null, externalId: null, stableKey: null, ibanLast4: '0404', currency: 'EUR', archived: false },
      { id: 'a-manuel-usd', connectionId: null, externalId: null, stableKey: null, ibanLast4: '1111', currency: 'USD', archived: false },
      { id: 'a-ambigu-1', connectionId: null, externalId: null, stableKey: null, ibanLast4: '2222', currency: 'EUR', archived: false },
      { id: 'a-ambigu-2', connectionId: null, externalId: null, stableKey: null, ibanLast4: '2222', currency: 'EUR', archived: false },
    ];
    expect(matchExistingAccount({ externalId: 'uid-ancien', currency: 'EUR' }, 'c1', existing)).toEqual({ id: 'a-relie', reason: 'meme_compte' });
    expect(matchExistingAccount({ externalId: 'uid-neuf', stableKey: 'idh-1', currency: 'EUR' }, 'c1', existing)).toEqual({ id: 'a-relie', reason: 'renouvellement' });
    expect(matchExistingAccount({ externalId: 'uid-neuf', ibanLast4: '6769', currency: 'EUR' }, 'c1', existing)).toEqual({ id: 'a-relie', reason: 'renouvellement' });
    expect(matchExistingAccount({ externalId: 'uid-x', ibanLast4: '0404', currency: 'EUR' }, 'c1', existing)).toEqual({ id: 'a-manuel', reason: 'compte_manuel' });
    expect(matchExistingAccount({ externalId: 'uid-y', ibanLast4: '1111', currency: 'EUR' }, 'c1', existing)).toBeNull(); // devise différente
    expect(matchExistingAccount({ externalId: 'uid-z', ibanLast4: '2222', currency: 'EUR' }, 'c1', existing)).toBeNull(); // ambigu : jamais deviné
    expect(matchExistingAccount({ externalId: 'uid-w', ibanLast4: '6769', currency: 'EUR' }, 'c2', existing)).toBeNull(); // autre connexion
  });
});
