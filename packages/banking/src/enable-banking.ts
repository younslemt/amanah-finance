/**
 * Fournisseur Enable Banking (accès aux comptes, AIS uniquement) — CÔTÉ SERVEUR SEULEMENT.
 *
 * Implémente le contrat `BankingProvider` du projet ; aucun système bancaire parallèle.
 * - Authentification de l'application : JWT RS256 signé avec la clé privée de l'application
 *   (`kid` = identifiant d'application), durée courte (1 h, maximum autorisé : 24 h).
 * - L'utilisateur s'authentifie CHEZ SA BANQUE (redirection) : aucun identifiant ni code
 *   bancaire ne transite par Amanah Finance.
 * - Aucune initiation de paiement : seuls les accès « balances » et « transactions » sont demandés.
 * - Montants convertis en centimes sans passer par des nombres flottants.
 *
 * Référence : https://enablebanking.com/docs/api/latest/ (POST /auth, POST /sessions,
 * GET /sessions/{id}, DELETE /sessions/{id}, GET /aspsps, GET /accounts/{id}/details|balances|transactions).
 */
import { createSign } from 'node:crypto';
import type { Cents, Currency, IsoDate } from '@amanah/engines';
import type {
  BankingProvider, ConsentCallback, ConsentGrant, Country, Institution, ProviderAccount, ProviderTransaction, StartConsentInput,
} from './provider.ts';

export const ENABLE_BANKING_API = 'https://api.enablebanking.com';

export interface EnableBankingConfig {
  applicationId: string;
  /** Clé privée RSA au format PEM : variable d'environnement du serveur, jamais dans le navigateur. */
  privateKey: string;
  /** Uniquement pour les tests automatisés (serveur simulé). Par défaut : API officielle. */
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Horloge injectable (tests). */
  now?: () => number;
  /** Plafond de pages de transactions lues par synchronisation (sécurité). */
  maxPages?: number;
  /** Délai maximal d'un appel (ms). */
  timeoutMs?: number;
  /**
   * En-têtes « PSU » (adresse IP, navigateur de la personne) envoyés quand la personne déclenche
   * elle-même la synchronisation : beaucoup de banques limitent à 4 par jour les lectures faites
   * en son absence. Jamais pour une lecture automatique.
   */
  psuHeaders?: PsuHeaders;
}

/** En-têtes PSU documentés par Enable Banking (lecture des comptes, soldes, opérations). */
export type PsuHeaders = Partial<Record<'Psu-Ip-Address' | 'Psu-User-Agent' | 'Psu-Referer' | 'Psu-Accept' | 'Psu-Accept-Charset' | 'Psu-Accept-Encoding' | 'Psu-Accept-language', string>>;

/**
 * En-têtes PSU à partir de la requête de la personne. Valeurs contrôlées (pas de retour à la ligne,
 * longueur bornée, adresse IP au bon format) : rien d'autre ne quitte le serveur.
 */
export function psuHeadersFrom(get: (name: string) => string | null | undefined): PsuHeaders | undefined {
  const clean = (v: string | null | undefined, max = 300) => {
    const t = (v ?? '').replace(/[\r\n\t]/g, ' ').trim();
    return t ? t.slice(0, max) : undefined;
  };
  const ip = clean((get('x-forwarded-for') ?? get('x-real-ip') ?? '').split(',')[0], 45);
  if (!ip || !(/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) || /^[0-9a-f:]{2,45}$/i.test(ip))) return undefined;
  const out: PsuHeaders = { 'Psu-Ip-Address': ip };
  const pairs: Array<[keyof PsuHeaders, string]> = [
    ['Psu-User-Agent', 'user-agent'], ['Psu-Referer', 'referer'], ['Psu-Accept', 'accept'],
    ['Psu-Accept-Charset', 'accept-charset'], ['Psu-Accept-Encoding', 'accept-encoding'], ['Psu-Accept-language', 'accept-language'],
  ];
  for (const [k, h] of pairs) { const v = clean(get(h)); if (v) out[k] = v; }
  return out;
}

/** Codes d'erreur de l'API qui imposent un nouveau consentement de l'utilisateur. */
const RECONSENT = new Set(['EXPIRED_SESSION', 'REVOKED_SESSION', 'CLOSED_SESSION', 'SESSION_DOES_NOT_EXIST', 'WRONG_SESSION_STATUS']);
const RETRYABLE = new Set(['ASPSP_TIMEOUT', 'ASPSP_RATE_LIMIT_EXCEEDED', 'ASPSP_ERROR', 'NETWORK_ERROR', 'TIMEOUT']);

export class EnableBankingError extends Error {
  readonly status: number;
  readonly code: string | null;
  /** L'accès a expiré ou a été révoqué : il faut repasser par la banque. */
  readonly reconsent: boolean;
  /** Erreur passagère (banque indisponible, limite de fréquence) : réessayer plus tard. */
  readonly retryable: boolean;
  constructor(status: number, code: string | null, message: string) {
    super(message);
    this.name = 'EnableBankingError';
    this.status = status;
    this.code = code;
    this.reconsent = code !== null && RECONSENT.has(code);
    this.retryable = status === 429 || status >= 500 || (code !== null && RETRYABLE.has(code));
  }
  /** Limite de fréquence fixée par la banque (souvent 4 lectures par jour sans la personne). */
  get rateLimited(): boolean { return this.status === 429 || this.code === 'ASPSP_RATE_LIMIT_EXCEEDED'; }
}

/** L'utilisateur a refusé ou annulé à la banque (paramètre `error` du retour). */
export class ConsentDeniedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`Autorisation refusée ou annulée à la banque (${reason}).`);
    this.name = 'ConsentDeniedError';
    this.reason = reason;
  }
}

// ---------------------------------------------------------------------------
// Fonctions pures (testées séparément)
// ---------------------------------------------------------------------------

const b64url = (input: Buffer | string) => Buffer.from(input).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

/** JWT d'application (RS256). `ttlSeconds` ≤ 86 400 (limite de l'API). */
export function signApplicationJwt(applicationId: string, privateKey: string, nowMs: number, ttlSeconds = 3600): string {
  if (ttlSeconds <= 0 || ttlSeconds > 86_400) throw new Error('Durée du JWT hors limites (1 s à 24 h).');
  const iat = Math.floor(nowMs / 1000);
  const header = b64url(JSON.stringify({ typ: 'JWT', alg: 'RS256', kid: applicationId }));
  const payload = b64url(JSON.stringify({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat, exp: iat + ttlSeconds }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${b64url(signer.sign(privateKey))}`;
}

/** « 1234.5 » → 123450 centimes, exactement (aucun flottant). Signe selon CRDT / DBIT. */
export function parseAmountCents(amount: string, indicator: 'CRDT' | 'DBIT' | undefined): Cents {
  const m = /^\s*(-?)(\d+)(?:\.(\d{1,2}))?\s*$/.exec(amount);
  if (!m) throw new Error(`montant illisible : ${amount}`);
  const cents = Number(m[2]) * 100 + Number((m[3] ?? '').padEnd(2, '0') || '0');
  const negativeInText = m[1] === '-';
  // L'API donne un montant positif et un indicateur ; un montant déjà signé est respecté
  const negative = indicator === 'DBIT' ? true : indicator === 'CRDT' ? false : negativeInText;
  return (negative ? -cents : cents) as Cents;
}

export function ibanLast4(iban: string | null | undefined): string | undefined {
  const clean = iban?.replace(/\s/g, '').toUpperCase();
  return clean && /^[A-Z0-9]{8,34}$/.test(clean) ? clean.slice(-4) : undefined;
}

/** Type de compte ISO 20022 (cash_account_type) → type Amanah. */
export function mapAccountType(cashAccountType: string | null | undefined): ProviderAccount['type'] {
  switch (cashAccountType) {
    case 'CACC': case 'CASH': case 'TRAN': return 'current';
    case 'SVGS': case 'MOMA': case 'ONDP': return 'savings';
    case 'CARD': return 'credit_card';
    case 'LOAN': case 'MGLD': return 'loan';
    default: return 'other';
  }
}

const CURRENCIES: ReadonlySet<string> = new Set(['EUR', 'GBP', 'USD', 'MAD', 'CHF']);
/** Devise prise en charge, sinon null : une devise inconnue n'est JAMAIS requalifiée en euros. */
export const supportedCurrency = (c: string | null | undefined): Currency | null =>
  (c && CURRENCIES.has(c.toUpperCase()) ? c.toUpperCase() : null) as Currency | null;

export interface EbTransaction {
  entry_reference?: string | null;
  transaction_id?: string | null;
  transaction_amount: { amount: string; currency: string };
  credit_debit_indicator?: 'CRDT' | 'DBIT';
  status?: string;
  booking_date?: string | null;
  value_date?: string | null;
  transaction_date?: string | null;
  remittance_information?: string[] | null;
  creditor?: { name?: string | null } | null;
  debtor?: { name?: string | null } | null;
  creditor_account?: { iban?: string | null } | null;
  debtor_account?: { iban?: string | null } | null;
}

/** Transaction Enable Banking → transaction normalisée du projet ; null si non comptabilisée. */
export function mapTransaction(t: EbTransaction): ProviderTransaction | null {
  if (t.status && t.status !== 'BOOK') return null; // en attente, annulée, rejetée : jamais importée
  const bookedOn = (t.booking_date ?? t.value_date ?? t.transaction_date ?? '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(bookedOn) || Number.isNaN(Date.parse(bookedOn))) return null;
  const cur = supportedCurrency(t.transaction_amount?.currency);
  if (!cur || typeof t.transaction_amount.amount !== 'string') return null; // jamais de montant douteux
  const debit = t.credit_debit_indicator === 'DBIT';
  const counterparty = debit ? t.creditor : t.debtor;
  const counterpartyAccount = debit ? t.creditor_account : t.debtor_account;
  const remittance = (t.remittance_information ?? []).map((s) => s.trim()).filter(Boolean).join(' ');
  const description = (remittance || counterparty?.name || (debit ? 'Paiement' : 'Crédit')).slice(0, 500);
  return {
    externalId: (t.entry_reference ?? t.transaction_id ?? undefined)?.slice(0, 128) || undefined,
    bookedOn: bookedOn as IsoDate,
    amountCents: parseAmountCents(t.transaction_amount.amount, t.credit_debit_indicator),
    currency: cur,
    description,
    counterpartyName: counterparty?.name?.slice(0, 200) ?? undefined,
    counterpartyIbanLast4: ibanLast4(counterpartyAccount?.iban),
  };
}

/** Identifiant d'établissement stable : « BE:Nom de la banque » (l'API identifie par nom + pays). */
export const institutionId = (country: string, name: string) => `${country}:${name}`;
export function parseInstitutionId(id: string): { country: Country; name: string } {
  const sep = id.indexOf(':');
  const country = id.slice(0, sep) as Country;
  const name = id.slice(sep + 1);
  if (sep !== 2 || !name || !['BE', 'FR', 'LU', 'NL'].includes(country)) throw new Error('Établissement inconnu.');
  return { country, name };
}

// ---------------------------------------------------------------------------
// Fournisseur
// ---------------------------------------------------------------------------

export interface EnableBankingSession {
  grant: ConsentGrant;
  accounts: ProviderAccount[];
  /** Comptes autorisés mais non importables (devise non prise en charge). */
  skippedAccounts: number;
}

type EbAccount = {
  uid?: unknown; identification_hash?: unknown; account_id?: { iban?: string | null } | null;
  name?: string | null; product?: string | null; currency?: string | null; cash_account_type?: string | null;
};

const invalid = (what: string) => new EnableBankingError(0, 'INVALID_RESPONSE', `Réponse du fournisseur inattendue (${what}).`);
const safeId = (v: unknown, max = 128): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max && /^[\w.:\-]+$/.test(v) ? v : null);

/** Compte reçu → compte du projet, ou null si inutilisable (identifiant absent, devise non prise en charge). */
function mapAccount(a: EbAccount, uid: string): ProviderAccount | null {
  const cur = supportedCurrency(a.currency);
  if (!cur) return null;
  const out: ProviderAccount = {
    externalId: uid,
    name: (a.name || a.product || 'Compte bancaire').slice(0, 120),
    type: mapAccountType(a.cash_account_type),
    currency: cur,
  };
  const last4 = ibanLast4(a.account_id?.iban);
  if (last4) out.ibanLast4 = last4;
  if (typeof a.identification_hash === 'string' && /^[\x21-\x7e]{1,128}$/.test(a.identification_hash)) out.stableKey = a.identification_hash;
  return out;
}

export class EnableBankingProvider implements BankingProvider {
  readonly id = 'enable_banking' as const;
  readonly requiresConsent = true;
  private readonly cfg: Required<Omit<EnableBankingConfig, 'fetchImpl' | 'now' | 'psuHeaders'>> & { fetchImpl: typeof fetch; now: () => number; psuHeaders?: PsuHeaders };

  constructor(cfg: EnableBankingConfig) {
    if (!cfg.applicationId || !cfg.privateKey.includes('PRIVATE KEY')) throw new Error('Configuration Enable Banking incomplète.');
    this.cfg = {
      applicationId: cfg.applicationId, privateKey: cfg.privateKey,
      baseUrl: (cfg.baseUrl ?? ENABLE_BANKING_API).replace(/\/+$/, ''),
      fetchImpl: cfg.fetchImpl ?? fetch, now: cfg.now ?? Date.now, maxPages: cfg.maxPages ?? 50,
      timeoutMs: cfg.timeoutMs ?? 30_000, psuHeaders: cfg.psuHeaders,
    };
  }

  private async call<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, withPsu = false): Promise<T> {
    const psu = withPsu ? this.cfg.psuHeaders : undefined;
    let res: Response;
    try {
      res = await this.cfg.fetchImpl(`${this.cfg.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${signApplicationJwt(this.cfg.applicationId, this.cfg.privateKey, this.cfg.now())}`,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(psu ?? {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
      });
    } catch (e) {
      // Panne réseau ou délai dépassé : aucune donnée reçue, erreur passagère
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      throw new EnableBankingError(0, timeout ? 'TIMEOUT' : 'NETWORK_ERROR', timeout ? 'Délai dépassé.' : 'Fournisseur injoignable.');
    }
    const text = await res.text();
    let json: unknown = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    if (!res.ok) {
      const err = (json ?? {}) as { error?: unknown; message?: unknown };
      const code = safeId(err.error, 64);
      // En-têtes PSU incomplets pour cette banque : on relit comme une lecture en arrière-plan
      if (psu && code === 'PSU_HEADER_NOT_PROVIDED') return this.call<T>(method, path, body, false);
      // Le message de l'API ne contient pas de données de compte ; il reste néanmoins tronqué
      throw new EnableBankingError(res.status, code, `Enable Banking ${res.status}${code ? ` ${code}` : ''} : ${String(err.message ?? 'erreur').slice(0, 160)}`);
    }
    if (json === null || typeof json !== 'object') throw invalid(path.split('?')[0]!);
    return json as T;
  }

  async listInstitutions(country: Country): Promise<Institution[]> {
    const r = await this.call<{ aspsps?: unknown }>('GET', `/aspsps?country=${encodeURIComponent(country)}&psu_type=personal&service=AIS`);
    if (!Array.isArray(r.aspsps)) throw invalid('aspsps');
    const list = r.aspsps as Array<{ name?: unknown; country?: unknown; bic?: unknown; psu_types?: unknown; maximum_consent_validity?: unknown }>;
    return list
      .filter((a) => typeof a.name === 'string' && a.name.length > 0 && a.name.length <= 120 && a.country === country)
      .filter((a) => !Array.isArray(a.psu_types) || a.psu_types.includes('personal'))
      .map((a) => {
        const maxSeconds = typeof a.maximum_consent_validity === 'number' ? a.maximum_consent_validity : undefined;
        return {
          id: institutionId(country, a.name as string), name: a.name as string,
          bic: typeof a.bic === 'string' && a.bic ? a.bic : undefined, country,
          maxConsentDays: maxSeconds && maxSeconds > 0 ? Math.floor(maxSeconds / 86_400) : undefined,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  }

  /**
   * Durée d'accès effectivement demandée : la demande de la personne, plafonnée à 180 jours et à
   * la durée maximale publiée par la banque. Vérifie au passage que la banque existe.
   */
  async consentDays(institutionIdValue: string, requested: number): Promise<number> {
    const { country } = parseInstitutionId(institutionIdValue);
    const bank = (await this.listInstitutions(country)).find((b) => b.id === institutionIdValue);
    if (!bank) throw new EnableBankingError(0, 'UNKNOWN_ASPSP', 'Banque inconnue du fournisseur.');
    const cap = Math.min(180, bank.maxConsentDays && bank.maxConsentDays >= 1 ? bank.maxConsentDays : 180);
    return Math.min(Math.max(1, Math.floor(requested)), cap);
  }

  async startConsent(input: StartConsentInput): Promise<{ redirectUrl: string; consentRef: string }> {
    const { country, name } = parseInstitutionId(input.institutionId);
    const days = await this.consentDays(input.institutionId, input.validDays);
    const validUntil = new Date(this.cfg.now() + days * 86_400_000).toISOString();
    const r = await this.call<{ url?: unknown; authorization_id?: unknown }>('POST', '/auth', {
      // Lecture seule : soldes et opérations. Aucune initiation de paiement n'est jamais demandée.
      access: { valid_until: validUntil, balances: true, transactions: true },
      aspsp: { name, country },
      state: input.state,
      redirect_url: input.redirectUri,
      psu_type: 'personal',
      language: 'fr',
    });
    const url = typeof r.url === 'string' ? r.url : '';
    const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(this.cfg.baseUrl + '/');
    if (!/^https:\/\/[^\s]+$/.test(url) && !(local && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(url))) throw invalid('adresse de la banque');
    return { redirectUrl: url, consentRef: safeId(r.authorization_id) ?? '' };
  }

  /** Retour de la banque : la vérification du `state` est faite par l'appelant AVANT cet appel. */
  async completeSession(callback: ConsentCallback): Promise<EnableBankingSession> {
    if (callback.error) throw new ConsentDeniedError(callback.error.replace(/[^\w.\-]/g, '').slice(0, 60) || 'refus');
    if (!callback.code || callback.code.length > 512) throw new ConsentDeniedError('code_absent');
    const r = await this.call<{ session_id?: unknown; access?: { valid_until?: unknown }; accounts?: unknown }>('POST', '/sessions', { code: callback.code });
    const sessionId = safeId(r.session_id, 200);
    const validUntil = typeof r.access?.valid_until === 'string' && !Number.isNaN(Date.parse(r.access.valid_until)) ? r.access.valid_until : null;
    if (!sessionId || !validUntil || !Array.isArray(r.accounts)) throw invalid('session');
    const accounts: ProviderAccount[] = [];
    let skipped = 0;
    for (const a of r.accounts as EbAccount[]) {
      const uid = safeId(a?.uid);
      const mapped = uid ? mapAccount(a, uid) : null;
      if (mapped) accounts.push(mapped); else skipped++;
    }
    return { grant: { provider: 'enable_banking', consentRef: sessionId, secretRef: 'none', expiresAt: validUntil }, accounts, skippedAccounts: skipped };
  }

  async completeConsent(callback: ConsentCallback): Promise<ConsentGrant> {
    return (await this.completeSession(callback)).grant;
  }

  /** État de la session (AUTHORIZED, EXPIRED, REVOKED…). */
  async sessionStatus(grant: ConsentGrant): Promise<string> {
    const r = await this.call<{ status?: unknown }>('GET', `/sessions/${encodeURIComponent(grant.consentRef)}`);
    return typeof r.status === 'string' ? r.status : 'UNKNOWN';
  }

  async fetchAccounts(grant: ConsentGrant): Promise<ProviderAccount[]> {
    const s = await this.call<{ accounts?: unknown }>('GET', `/sessions/${encodeURIComponent(grant.consentRef)}`);
    if (!Array.isArray(s.accounts)) throw invalid('comptes');
    const out: ProviderAccount[] = [];
    for (const raw of s.accounts) {
      const uid = safeId(raw);
      if (!uid) continue;
      const d = await this.call<EbAccount>('GET', `/accounts/${encodeURIComponent(uid)}/details`, undefined, true);
      const mapped = mapAccount(d, uid);
      if (mapped) out.push({ ...mapped, balanceCents: await this.fetchBalanceCents(uid) });
    }
    return out;
  }

  /** Solde comptable ou disponible (CLBD, ITBD, CLAV, ITAV, XPCD), en centimes ; undefined sinon. */
  async fetchBalanceCents(accountUid: string, expectedCurrency?: Currency): Promise<Cents | undefined> {
    const r = await this.call<{ balances?: unknown }>('GET', `/accounts/${encodeURIComponent(accountUid)}/balances`, undefined, true);
    if (!Array.isArray(r.balances)) throw invalid('soldes');
    const balances = r.balances as Array<{ balance_type?: unknown; balance_amount?: { amount?: unknown; currency?: unknown } }>;
    for (const type of ['CLBD', 'ITBD', 'CLAV', 'ITAV', 'XPCD']) {
      const b = balances.find((x) => x.balance_type === type);
      if (!b || typeof b.balance_amount?.amount !== 'string') continue;
      // Solde dans une autre devise que le compte : ignoré plutôt que mal interprété
      if (expectedCurrency && supportedCurrency(b.balance_amount.currency as string) !== expectedCurrency) continue;
      return parseAmountCents(b.balance_amount.amount, undefined);
    }
    return undefined;
  }

  /**
   * Opérations comptabilisées depuis `since`. Suit `continuation_key` jusqu'au bout : une page vide
   * peut porter une clé (documentation Enable Banking), on ne s'arrête donc qu'en l'absence de clé.
   */
  async fetchTransactions(_grant: ConsentGrant, accountExternalId: string, since: IsoDate): Promise<ProviderTransaction[]> {
    const out: ProviderTransaction[] = [];
    let continuation: string | null = null;
    for (let page = 0; page < this.cfg.maxPages; page++) {
      const q = new URLSearchParams({ date_from: since });
      if (continuation) q.set('continuation_key', continuation);
      const r: { transactions?: unknown; continuation_key?: unknown } =
        await this.call('GET', `/accounts/${encodeURIComponent(accountExternalId)}/transactions?${q.toString()}`, undefined, true);
      if (!Array.isArray(r.transactions)) throw invalid('opérations');
      for (const t of r.transactions as EbTransaction[]) {
        let mapped: ProviderTransaction | null = null;
        try { mapped = t && typeof t === 'object' ? mapTransaction(t) : null; } catch { mapped = null; } // montant illisible : ignoré
        if (mapped && mapped.bookedOn >= since) out.push(mapped);
      }
      continuation = typeof r.continuation_key === 'string' && r.continuation_key ? r.continuation_key.slice(0, 2048) : null;
      if (!continuation) return out;
    }
    throw new EnableBankingError(0, 'TOO_MANY_PAGES', 'Trop de pages de transactions : synchronisation interrompue.');
  }

  /** Révocation : ferme la session chez Enable Banking (et le consentement à la banque si possible). */
  async revokeConsent(grant: ConsentGrant): Promise<void> {
    try {
      await this.call('DELETE', `/sessions/${encodeURIComponent(grant.consentRef)}`);
    } catch (e) {
      // Déjà fermée, expirée ou inconnue : l'accès n'existe plus, la révocation est acquise
      if (e instanceof EnableBankingError && (e.reconsent || e.status === 404)) return;
      throw e;
    }
  }
}
