import 'server-only';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  dropKnownReferences, dropOverlap, matchExistingAccount, normalizeForImport, overlapCounts, toImportPayload,
  type ExistingAccount, type ProviderTransaction,
} from '@amanah/banking';
import { ConsentDeniedError, EnableBankingError, EnableBankingProvider, type PsuHeaders } from '@amanah/banking/enable-banking';
import type { CategorizationRule, Currency } from '@amanah/engines';
import { isDemoMode } from '../env.ts';
import type { SessionContext } from '../supabase/session.ts';
import { bankAccessAllowed, enableBankingSettings, syncSince, type EnableBankingSettings } from './config.ts';

/**
 * Connexion bancaire Enable Banking — opérations CÔTÉ SERVEUR uniquement (actions et route de retour).
 * - Jamais d'identifiant ni de code bancaire : la personne s'authentifie chez sa banque.
 * - Lecture seule : aucune initiation de paiement n'existe dans ce module.
 * - Référence de session et jeton anti-CSRF dans bank_connection_secrets, lisibles par la seule
 *   personne qui a connecté la banque (RLS) ; elle seule synchronise, renouvelle, révoque, supprime.
 * - Jeton anti-CSRF (`state`) aléatoire, à usage unique : empreinte SHA-256 en base, valeur dans
 *   un cookie httpOnly ; effacé au premier retour, valide ou non (pas de rejeu).
 * - Import par la fonction SQL commune : empreinte, référence bancaire, recouvrement avec le CSV.
 * - Journaux : codes d'erreur seulement, jamais de montant, de libellé, d'IBAN ni de jeton.
 */
export { psuHeadersFrom } from '@amanah/banking/enable-banking';
export const STATE_COOKIE = 'amanah_eb_state';
export const STATE_MAX_AGE_S = 15 * 60;

export function bankSettings(): EnableBankingSettings {
  return enableBankingSettings(process.env, isDemoMode);
}

export function canUseBanking(ctx: Pick<SessionContext, 'email' | 'canWrite'>, s = bankSettings()): boolean {
  return bankAccessAllowed(s, ctx);
}

function providerFor(s: Extract<EnableBankingSettings, { configured: true }>, psuHeaders?: PsuHeaders) {
  return new EnableBankingProvider({ applicationId: s.applicationId, privateKey: s.privateKey, baseUrl: s.baseUrl, psuHeaders });
}

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
const sameHex = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Motif d'échec présentable (aucun détail technique ni donnée bancaire). */
export type BankFailure = 'refus' | 'etat' | 'expire' | 'indisponible' | 'limite' | 'fournisseur' | 'autorisation' | 'banque' | 'inattendu';

/** Messages présentables, choisis par code (jamais de texte reçu de l'extérieur). */
export const BANK_FAILURE_MESSAGE: Record<BankFailure, string> = {
  refus: 'Autorisation refusée ou annulée à la banque.',
  etat: 'Retour de la banque non reconnu : recommencez la connexion.',
  expire: 'L’accès a expiré ou a été retiré : renouvelez l’autorisation.',
  indisponible: 'La banque ou le fournisseur ne répond pas pour le moment : réessayez plus tard.',
  limite: 'La banque limite le nombre de lectures par jour : réessayez dans quelques heures.',
  fournisseur: 'Le fournisseur a refusé la demande : réessayez ou contactez le support.',
  autorisation: 'Connexion bancaire non autorisée pour votre compte.',
  banque: 'Cette banque n’est pas proposée par le fournisseur.',
  inattendu: 'Erreur inattendue : aucune donnée n’a été modifiée.',
};

export function bankErrorMessage(e: unknown): { status: 'expired' | 'error'; code: BankFailure; message: string } {
  const out = (status: 'expired' | 'error', code: BankFailure) => ({ status, code, message: BANK_FAILURE_MESSAGE[code] });
  if (e instanceof ConsentDeniedError) return out('error', 'refus');
  if (e instanceof EnableBankingError) {
    if (e.reconsent) return out('expired', 'expire');
    if (e.code === 'UNKNOWN_ASPSP') return out('error', 'banque');
    if (e.rateLimited) return out('error', 'limite');
    if (e.retryable) return out('error', 'indisponible');
    return out('error', 'fournisseur');
  }
  return out('error', 'inattendu');
}

const log = (step: string, e: unknown) =>
  console.error(`[banque] ${step}`, e instanceof EnableBankingError ? `${e.status} ${e.code ?? ''}` : e instanceof Error ? e.name : 'erreur');

export async function listBanks(country: 'BE' = 'BE') {
  const s = bankSettings();
  if (!s.configured) return [];
  return providerFor(s).listInstitutions(country);
}

type OwnedConnection = { id: string; status: string; aspsp_name: string | null; aspsp_country: string | null; expires_at: string | null; last_synced_at: string | null };

/** Connexion du foyer appartenant à la personne connectée (sinon null : autre membre ou autre foyer). */
async function ownedConnection(ctx: SessionContext, connectionId: string): Promise<OwnedConnection | null> {
  if (!UUID.test(connectionId)) return null;
  const { data } = await ctx.supabase.from('bank_connections').select('id, status, aspsp_name, aspsp_country, expires_at, last_synced_at, requested_by')
    .eq('id', connectionId).eq('household_id', ctx.householdId).maybeSingle();
  if (!data || data.requested_by !== ctx.userId) return null;
  return data as OwnedConnection;
}

async function secretOf(ctx: SessionContext, connectionId: string): Promise<{ consent_ref: string | null; state_hash: string | null } | null> {
  const { data } = await ctx.supabase.from('bank_connection_secrets').select('consent_ref, state_hash').eq('connection_id', connectionId).maybeSingle();
  return (data as { consent_ref: string | null; state_hash: string | null } | null) ?? null;
}

/**
 * Démarre une connexion (nouvelle banque) ou un renouvellement (connexion existante, même banque) :
 * jeton anti-CSRF, adresse de la banque. Rien n'est lu chez la banque à ce stade.
 */
export async function startConnection(ctx: SessionContext, input: { institutionId?: string; renewConnectionId?: string }):
  Promise<{ redirectUrl: string; cookie: string }> {
  const s = bankSettings();
  if (!s.configured || !canUseBanking(ctx, s)) throw new Error('connexion bancaire non autorisée');
  const state = randomBytes(32).toString('hex');
  let connectionId: string;
  let institutionId: string;
  if (input.renewConnectionId) {
    const c = await ownedConnection(ctx, input.renewConnectionId);
    if (!c || !c.aspsp_name || !c.aspsp_country) throw new Error('connexion introuvable');
    connectionId = c.id;
    institutionId = `${c.aspsp_country}:${c.aspsp_name}`;
    const { error } = await ctx.supabase.from('bank_connection_secrets')
      .upsert({ connection_id: c.id, household_id: ctx.householdId, owner_id: ctx.userId, state_hash: sha256(state), updated_at: new Date().toISOString() }, { onConflict: 'connection_id' });
    if (error) { log('renouvellement', error); throw new Error('renouvellement impossible'); }
  } else {
    institutionId = String(input.institutionId ?? '');
    const sep = institutionId.indexOf(':');
    if (sep !== 2) throw new Error('banque invalide');
    const { data, error } = await ctx.supabase.from('bank_connections').insert({
      household_id: ctx.householdId, provider: 'enable_banking', status: 'pending', environment: s.env, requested_by: ctx.userId,
      aspsp_country: institutionId.slice(0, sep), aspsp_name: institutionId.slice(sep + 1).slice(0, 120), scope: ['balances', 'transactions'],
    }).select('id').single();
    if (error) { log('création', error); throw new Error('connexion impossible'); }
    connectionId = data.id as string;
    const { error: sErr } = await ctx.supabase.from('bank_connection_secrets')
      .insert({ connection_id: connectionId, household_id: ctx.householdId, owner_id: ctx.userId, state_hash: sha256(state) });
    if (sErr) { log('création (référence)', sErr); await ctx.supabase.from('bank_connections').delete().eq('id', connectionId); throw new Error('connexion impossible'); }
  }
  try {
    const r = await providerFor(s).startConsent({ institutionId, redirectUri: s.redirectUrl, validDays: s.consentDays, state });
    return { redirectUrl: r.redirectUrl, cookie: `${connectionId}.${state}` };
  } catch (e) {
    log('autorisation', e);
    await ctx.supabase.from('bank_connection_secrets').update({ state_hash: null }).eq('connection_id', connectionId);
    if (!input.renewConnectionId) {
      await ctx.supabase.from('bank_connections').update({ status: 'error', last_error: bankErrorMessage(e).message }).eq('id', connectionId);
    }
    throw e;
  }
}

/**
 * Retour de la banque : jeton vérifié (cookie ET empreinte en base, propriétaire de la connexion),
 * consommé immédiatement (pas de rejeu), session créée, comptes reliés sans doublon, synchronisation.
 */
export async function completeConnection(
  ctx: SessionContext, q: { code?: string; state?: string; error?: string }, cookie: string | undefined, psu?: PsuHeaders,
): Promise<{ ok: true; connectionId: string; imported: number; linkedManual: number; skippedAccounts: number } | { ok: false; code: BankFailure }> {
  const s = bankSettings();
  if (!s.configured || !canUseBanking(ctx, s)) return { ok: false, code: 'autorisation' };
  const [connectionId, cookieState] = (cookie ?? '').split('.');
  if (!connectionId || !cookieState || !q.state || !/^[0-9a-f]{64}$/.test(q.state) || !sameHex(sha256(q.state), sha256(cookieState))) {
    return { ok: false, code: 'etat' };
  }
  const c = await ownedConnection(ctx, connectionId);
  const secret = c ? await secretOf(ctx, c.id) : null;
  if (!c || !secret?.state_hash || !sameHex(secret.state_hash, sha256(q.state))) return { ok: false, code: 'etat' };
  // Usage unique : le jeton est effacé avant tout appel au fournisseur
  const { error: consumeErr } = await ctx.supabase.from('bank_connection_secrets').update({ state_hash: null, updated_at: new Date().toISOString() })
    .eq('connection_id', c.id).eq('state_hash', secret.state_hash);
  if (consumeErr) { log('jeton', consumeErr); return { ok: false, code: 'inattendu' }; }

  const provider = providerFor(s, psu);
  const renewal = c.status !== 'pending';
  try {
    const session = await provider.completeSession({ state: q.state, code: q.code, error: q.error });
    const previousRef = secret.consent_ref;
    const { error: secErr } = await ctx.supabase.from('bank_connection_secrets').update({ consent_ref: session.grant.consentRef }).eq('connection_id', c.id);
    if (secErr) throw secErr;
    const { error } = await ctx.supabase.from('bank_connections').update({
      status: 'active', expires_at: session.grant.expiresAt, last_error: null, revoked_at: null,
    }).eq('id', c.id);
    if (error) throw error;
    // Ancienne session (renouvellement) : fermée chez le fournisseur, sans bloquer
    if (renewal && previousRef && previousRef !== session.grant.consentRef) {
      await provider.revokeConsent({ provider: 'enable_banking', consentRef: previousRef, secretRef: 'none', expiresAt: '' }).catch((e) => log('ancienne session', e));
    }

    const { data: rows, error: accErr } = await ctx.supabase.from('accounts')
      .select('id, connection_id, external_id, provider_account_key, iban_last4, currency, archived').eq('household_id', ctx.householdId);
    if (accErr) throw accErr;
    const existing: ExistingAccount[] = (rows ?? []).map((r) => ({
      id: r.id as string, connectionId: (r.connection_id as string | null) ?? null, externalId: (r.external_id as string | null) ?? null,
      stableKey: (r.provider_account_key as string | null) ?? null, ibanLast4: (r.iban_last4 as string | null) ?? null,
      currency: String(r.currency), archived: Boolean(r.archived),
    }));
    let linkedManual = 0;
    for (const a of session.accounts) {
      const match = matchExistingAccount(a, c.id, existing);
      if (match) {
        if (match.reason === 'compte_manuel') linkedManual++;
        const { error: uErr } = await ctx.supabase.from('accounts').update({
          connection_id: c.id, external_id: a.externalId, provider_account_key: a.stableKey ?? null, archived: false,
          ...(a.ibanLast4 ? { iban_last4: a.ibanLast4 } : {}),
        }).eq('id', match.id).eq('household_id', ctx.householdId);
        if (uErr) throw uErr;
        const e = existing.find((x) => x.id === match.id)!;
        Object.assign(e, { connectionId: c.id, externalId: a.externalId, stableKey: a.stableKey ?? null });
        continue;
      }
      const { data: created, error: aErr } = await ctx.supabase.from('accounts').insert({
        household_id: ctx.householdId, connection_id: c.id, external_id: a.externalId, provider_account_key: a.stableKey ?? null,
        name: a.name, type: a.type, currency: a.currency, iban_last4: a.ibanLast4 ?? null, opening_balance_cents: 0,
      }).select('id').single();
      if (aErr) throw aErr;
      existing.push({ id: created.id as string, connectionId: c.id, externalId: a.externalId, stableKey: a.stableKey ?? null, ibanLast4: a.ibanLast4 ?? null, currency: a.currency, archived: false });
    }
    const sync = await syncConnection(ctx, c.id, psu);
    return { ok: true, connectionId: c.id, imported: sync.ok ? sync.imported : 0, linkedManual, skippedAccounts: session.skippedAccounts };
  } catch (e) {
    log('retour', e);
    const m = bankErrorMessage(e);
    // Un renouvellement refusé laisse la connexion dans son état précédent (données conservées)
    await ctx.supabase.from('bank_connections').update(renewal ? { last_error: m.message } : { status: m.status, last_error: m.message }).eq('id', c.id);
    return { ok: false, code: m.code };
  }
}

async function categorizationRules(ctx: SessionContext): Promise<CategorizationRule[]> {
  const { data, error } = await ctx.supabase.from('categorization_rules').select('pattern, category_slug, direction, priority');
  if (error) throw error;
  return (data ?? []).map((r) => ({
    pattern: r.pattern as string, categorySlug: r.category_slug as string,
    direction: (r.direction as 'credit' | 'debit' | null) ?? undefined, priority: r.priority as number,
  }));
}

/** Ce qui est déjà enregistré sur le compte depuis `since` : empreintes, références bancaires, lignes CSV. */
async function existingOnAccount(ctx: SessionContext, accountId: string, since: string) {
  const hashes = new Set<string>();
  const references = new Set<string>();
  const otherSources: Array<Pick<ProviderTransaction, 'bookedOn' | 'amountCents'>> = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await ctx.supabase.from('transactions').select('dedupe_hash, external_id, source, booked_on, amount_cents')
      .eq('account_id', accountId).gte('booked_on', since).order('id').range(from, from + 999);
    if (error) throw error;
    for (const r of data ?? []) {
      hashes.add(r.dedupe_hash as string);
      if (r.source === 'enable_banking') { if (r.external_id) references.add(r.external_id as string); }
      else otherSources.push({ bookedOn: r.booked_on as ProviderTransaction['bookedOn'], amountCents: Number(r.amount_cents) as ProviderTransaction['amountCents'] });
    }
    if (!data || data.length < 1000) return { hashes, references, otherSources };
  }
}

async function transactionsSum(ctx: SessionContext, accountId: string): Promise<number> {
  let sum = 0;
  for (let from = 0; ; from += 1000) {
    const { data, error } = await ctx.supabase.from('transactions').select('amount_cents').eq('account_id', accountId).order('id').range(from, from + 999);
    if (error) throw error;
    for (const r of data ?? []) sum += Number(r.amount_cents);
    if (!data || data.length < 1000) return sum;
  }
}

export type SyncResult = { ok: true; imported: number; duplicates: number; ignored: number } | { ok: false; code: BankFailure; message: string };

/**
 * Synchronisation : opérations comptabilisées depuis la dernière fois (7 jours de recouvrement),
 * sans doublon (référence bancaire, empreinte, recouvrement avec un relevé CSV du même compte),
 * opérations dans une autre devise que le compte ignorées, solde aligné sur la banque.
 * `psu` : présent quand la personne déclenche elle-même la lecture.
 */
export async function syncConnection(ctx: SessionContext, connectionId: string, psu?: PsuHeaders): Promise<SyncResult> {
  const fail = (code: BankFailure): SyncResult => ({ ok: false, code, message: BANK_FAILURE_MESSAGE[code] });
  const s = bankSettings();
  if (!s.configured || !canUseBanking(ctx, s)) return fail('autorisation');
  const c = await ownedConnection(ctx, connectionId);
  if (!c) return fail('autorisation');
  const secret = await secretOf(ctx, c.id);
  if (c.status !== 'active' || !secret?.consent_ref) return fail('expire');
  if (c.expires_at && Date.parse(c.expires_at) <= Date.now()) {
    await ctx.supabase.from('bank_connections').update({ status: 'expired', last_error: BANK_FAILURE_MESSAGE.expire }).eq('id', c.id);
    return fail('expire');
  }
  const grant = { provider: 'enable_banking' as const, consentRef: secret.consent_ref, secretRef: 'none', expiresAt: c.expires_at ?? '' };
  const provider = providerFor(s, psu);
  const today = new Date().toISOString().slice(0, 10);
  const since = syncSince(c.last_synced_at, today);
  let imported = 0, duplicates = 0, ignored = 0;
  try {
    const rules = await categorizationRules(ctx);
    const { data: accounts, error } = await ctx.supabase.from('accounts').select('id, external_id, currency').eq('connection_id', c.id).eq('archived', false);
    if (error) throw error;
    for (const a of accounts ?? []) {
      const received: ProviderTransaction[] = await provider.fetchTransactions(grant, a.external_id as string, since);
      const sameCurrency = received.filter((t) => t.currency === a.currency);
      ignored += received.length - sameCurrency.length;
      const known = await existingOnAccount(ctx, a.id as string, since);
      const byReference = dropKnownReferences(sameCurrency, known.references);
      const byOverlap = dropOverlap(byReference.fresh, overlapCounts(known.otherSources));
      const prepared = normalizeForImport(byOverlap.fresh, rules, known.hashes);
      duplicates += byReference.known.length + byOverlap.overlaps.length + prepared.duplicates.length;
      if (prepared.toInsert.length > 0) {
        const { data, error: rpcErr } = await ctx.supabase.rpc('import_transactions', {
          p_household_id: ctx.householdId, p_account_id: a.id, p_source: 'enable_banking', p_file_name: null, p_profile: 'enable_banking',
          p_error_count: 0, p_rows: toImportPayload(prepared.toInsert),
        });
        if (rpcErr) throw rpcErr;
        const r = data as { imported: number; duplicates: number };
        imported += r.imported;
        duplicates += r.duplicates;
      }
      // Solde affiché = solde de la banque : le solde de départ absorbe l'historique non importé
      const balance = await provider.fetchBalanceCents(a.external_id as string, a.currency as Currency);
      if (balance !== undefined) {
        await ctx.supabase.from('accounts').update({ opening_balance_cents: balance - await transactionsSum(ctx, a.id as string) }).eq('id', a.id);
      }
    }
    await ctx.supabase.from('bank_connections').update({ last_synced_at: new Date().toISOString(), last_error: null }).eq('id', c.id);
    return { ok: true, imported, duplicates, ignored };
  } catch (e) {
    log('synchronisation', e);
    const m = bankErrorMessage(e);
    await ctx.supabase.from('bank_connections').update({ status: m.status === 'expired' ? 'expired' : 'active', last_error: m.message }).eq('id', c.id);
    return fail(m.code);
  }
}

/** Révocation : session fermée chez Enable Banking, référence effacée ; comptes et opérations conservés. */
export async function revokeConnection(ctx: SessionContext, connectionId: string): Promise<{ ok: boolean; message: string }> {
  const s = bankSettings();
  if (!s.configured || !canUseBanking(ctx, s)) return { ok: false, message: BANK_FAILURE_MESSAGE.autorisation };
  const c = await ownedConnection(ctx, connectionId);
  if (!c) return { ok: false, message: 'Seule la personne qui a connecté cette banque peut la gérer.' };
  const secret = await secretOf(ctx, c.id);
  if (secret?.consent_ref) {
    try {
      await providerFor(s).revokeConsent({ provider: 'enable_banking', consentRef: secret.consent_ref, secretRef: 'none', expiresAt: '' });
    } catch (e) {
      log('révocation', e);
      return { ok: false, message: 'La révocation n’a pas abouti chez le fournisseur : réessayez.' };
    }
  }
  const { error: sErr } = await ctx.supabase.from('bank_connection_secrets').update({ consent_ref: null, state_hash: null }).eq('connection_id', c.id);
  const { error } = await ctx.supabase.from('bank_connections').update({ status: 'revoked', revoked_at: new Date().toISOString() }).eq('id', c.id);
  if (error || sErr) { log('révocation (base)', error ?? sErr); return { ok: false, message: 'Révocation enregistrée chez le fournisseur, mais pas ici : réessayez.' }; }
  return { ok: true, message: 'Accès révoqué. Vos comptes et opérations déjà importés sont conservés.' };
}

/**
 * Suppression : révocation, puis effacement de tout ce que cette banque a importé. Un compte
 * manuel relié à la banque (relevés CSV) est conservé avec ses opérations CSV et détaché ;
 * un compte créé par la connexion est supprimé.
 */
export async function deleteConnectionData(ctx: SessionContext, connectionId: string): Promise<{ ok: boolean; message: string }> {
  const revoked = await revokeConnection(ctx, connectionId);
  if (!revoked.ok) return revoked;
  const fail = (step: string, e: unknown) => { log(step, e); return { ok: false, message: 'Suppression incomplète : réessayez.' }; };
  const { data: accounts, error: lErr } = await ctx.supabase.from('accounts').select('id').eq('connection_id', connectionId).eq('household_id', ctx.householdId);
  if (lErr) return fail('suppression (lecture)', lErr);
  for (const a of accounts ?? []) {
    const { error: tErr } = await ctx.supabase.from('transactions').delete().eq('account_id', a.id).eq('source', 'enable_banking');
    if (tErr) return fail('suppression des opérations', tErr);
    const { count, error: cErr } = await ctx.supabase.from('transactions').select('id', { count: 'exact', head: true }).eq('account_id', a.id);
    if (cErr) return fail('suppression (comptage)', cErr);
    const { error } = (count ?? 0) > 0
      ? await ctx.supabase.from('accounts').update({ connection_id: null, external_id: null, provider_account_key: null }).eq('id', a.id)
      : await ctx.supabase.from('accounts').delete().eq('id', a.id);
    if (error) return fail('suppression des comptes', error);
  }
  const { error } = await ctx.supabase.from('bank_connections').delete().eq('id', connectionId).eq('household_id', ctx.householdId);
  if (error) return fail('suppression de la connexion', error);
  return { ok: true, message: 'Accès révoqué et opérations importées de cette banque supprimées (vos relevés CSV sont conservés).' };
}
