import { execFileSync } from 'node:child_process';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { apiToken, completeOnboarding, fakeUser, latestLink, rest, signIn, signUpAndConfirm } from './helpers';

/**
 * Connecteur Enable Banking de bout en bout, en mode réel, contre un serveur Enable Banking SIMULÉ
 * (e2e-live/fake-enable-banking.mjs, démarré par la CI). Données FICTIVES, aucune banque réelle.
 * Le serveur simulé vérifie la signature RS256 de chaque appel : la clé privée de l'application
 * reste côté serveur Next.js. Comme l'API réelle, il change les identifiants de comptes à chaque
 * session et pagine les opérations (dont une page vide portant une clé de suite).
 * Le compte manuel, la ligne CSV et le second membre du foyer sont préparés par fixture SQL sur la
 * base LOCALE et jetable de la CI (E2E_DB_URL).
 */
const MOCK = process.env.E2E_EB_MOCK_URL;
const DB = process.env.E2E_DB_URL;
test.skip(!MOCK || !DB, 'serveur Enable Banking simulé ou base locale absents');
test.skip(({ isMobile }) => isMobile, 'parcours bancaire exécuté une fois (ordinateur)');

const sql = (q: string) => execFileSync('psql', [DB!, '-v', 'ON_ERROR_STOP=1', '-At', '-c', q], { encoding: 'utf8' }).trim();
const euros = (s: string) => new RegExp(s.replace(/ /g, '[\\s\\u00a0\\u202f]'));
const mock = async (path: string) => (await fetch(`${MOCK}${path}`)).json();

/** Passe par la banque simulée ; renvoie l'adresse de retour reçue par l'application (pour le test de rejeu). */
async function viaBank(page: Page, form: Locator, submit: string, choice: 'Autoriser l’accès' | 'Refuser'): Promise<string> {
  let callback = '';
  const spy = (r: { url: () => string }) => { if (r.url().includes('/api/banque/retour')) callback = r.url(); };
  page.on('request', spy);
  await form.getByRole('button', { name: submit }).click();
  // En cas d'échec, le message affiché par le formulaire figure dans le rapport
  await expect.poll(async () => page.url().startsWith(MOCK!) ? 'banque'
    : (await form.getByRole('alert').textContent({ timeout: 200 }).catch(() => null)) ?? 'attente', { timeout: 15_000 }).toBe('banque');
  // Authentification forte chez la banque : aucun identifiant n'est saisi dans Amanah Finance
  await page.getByRole('link', { name: choice }).click();
  await expect(page).toHaveURL(/\/comptes\/banque\?resultat=/);
  page.off('request', spy);
  return callback;
}

async function connect(page: Page, choice: 'Autoriser l’accès' | 'Refuser') {
  await page.goto('/comptes/banque');
  const form = page.getByTestId('form-connecter-banque');
  await form.getByLabel('Votre banque').selectOption({ label: 'Mock ASPSP' });
  await form.getByRole('checkbox').check();
  return viaBank(page, form, 'Continuer vers ma banque', choice);
}

const connection = (page: Page, statut: string) => page.locator(`[data-testid="connexion-bancaire"][data-statut="${statut}"]`);

async function syncAndReload(page: Page) {
  await page.goto('/comptes/banque');
  await connection(page, 'active').first().getByTestId('form-synchroniser').getByRole('button').click();
  await page.waitForLoadState('networkidle');
  await page.goto('/comptes/banque');
}

test.describe.serial('Connexion bancaire Enable Banking (sandbox simulée)', () => {
  const A = fakeUser('a', 'banque');
  const B = fakeUser('b', 'banque');
  let hid = '';
  let replayUrl = '';

  test('connexion : compte existant relié, aucun doublon avec le CSV, virement interne, soldes, intérêts sans traitement religieux', async ({ page }) => {
    const { sentAt } = await signUpAndConfirm(page, A);
    await page.goto(await latestLink(A.email, 'signup', sentAt));
    await completeOnboarding(page, A.name);

    // Fixture : compte courant créé à la main (fin d'IBAN 6769) et salaire déjà importé par CSV
    const a = sql(`select id from auth.users where email = '${A.email}'`);
    hid = sql(`select household_id from public.household_members where user_id = '${a}'`);
    sql(`insert into public.accounts (household_id, name, type, iban_last4) values ('${hid}', 'Compte courant manuel', 'current', '6769');
         insert into public.transactions (household_id, account_id, booked_on, amount_cents, description, source, dedupe_hash)
         select '${hid}', id, greatest(date_trunc('month', now() at time zone 'utc')::date, (now() at time zone 'utc')::date - 20),
                245000, 'VIR SALAIRE CSV FICTIF', 'csv', 'csv-salaire-${hid}'
         from public.accounts where household_id = '${hid}' and name = 'Compte courant manuel';`);

    // Accès depuis Mes comptes ; environnement de test clairement signalé
    await page.goto('/comptes');
    await page.getByTestId('lien-connecter-banque').click();
    await expect(page.getByTestId('banque-environnement')).toHaveAttribute('data-env', 'sandbox');
    await expect(page.getByTestId('banque-engagements')).toContainText('ne demande ni ne voit jamais vos identifiants');
    await expect(page.getByTestId('banque-engagements')).toContainText('Aucun paiement ne peut être initié');
    const options = await page.getByTestId('form-connecter-banque').getByLabel('Votre banque').locator('option').allTextContents();
    expect(options).toEqual(['Choisir…', 'Banque Fictive Belge', 'Mock ASPSP']);

    // Sans accord explicite : refus
    const form = page.getByTestId('form-connecter-banque');
    await form.getByLabel('Votre banque').selectOption({ label: 'Mock ASPSP' });
    await form.evaluate((f) => (f as HTMLFormElement).noValidate = true);
    await form.getByRole('button', { name: 'Continuer vers ma banque' }).click();
    await expect(form.getByRole('alert').first()).toBeVisible();

    replayUrl = await connect(page, 'Autoriser l’accès');
    const result = page.getByTestId('banque-resultat');
    await expect(result).toHaveAttribute('data-resultat', 'connecte');
    // 3 sur le compte courant (le salaire, déjà importé par CSV, n'est pas doublé ; l'opération
    // en attente est écartée) + 2 sur l'épargne (après une page vide) ; le compte en couronnes est écarté
    await expect(result).toContainText('5 opération(s) importée(s)');
    await expect(result).toContainText('1 compte(s) existant(s) relié(s)');
    await expect(result).toContainText('1 compte(s) non pris en charge');

    const conn = connection(page, 'active');
    await expect(conn).toHaveCount(1);
    await expect(conn.getByTestId('nature-connexion')).toHaveText('Connexion de test : banque et données fictives');
    await expect(conn.getByTestId('statut-connexion')).toHaveText('Active');
    await expect(conn.getByTestId('dates-connexion')).toContainText('Dernière mise à jour');
    await expect(conn.getByTestId('compte-relie')).toHaveCount(2);
    await expect(conn.getByTestId('comptes-relies')).toContainText('Compte courant manuel (…6769)');
    await expect(conn.getByTestId('comptes-relies')).toContainText('Épargne fictive (…0404)');
    await expect(conn.getByTestId('comptes-relies')).toContainText(euros('1 335,65 €'));
    await expect(conn.getByTestId('comptes-relies')).toContainText(euros('5 203,21 €'));
    expect(await page.content()).not.toContain('BE71096123456769');
    expect(await page.content()).not.toContain('couronnes');

    // Moteurs existants : soldes alignés sur la banque, opérations au budget, une seule fois
    await page.goto('/comptes');
    await expect(page.getByTestId('liste-comptes')).toContainText(euros('1 335,65 €'));
    await expect(page.getByTestId('liste-comptes')).toContainText(euros('5 203,21 €'));
    await expect(page.getByTestId('liste-comptes')).not.toContainText('Compte à vue fictif');
    await page.goto('/budget');
    const ops = page.getByTestId('liste-operations');
    await expect(ops).toContainText('LOYER FICTIF');
    await expect(ops).toContainText('VIR SALAIRE CSV FICTIF');
    await expect(ops).not.toContainText('SALAIRE EMPLOYEUR FICTIF');
    await expect(ops).not.toContainText('EN ATTENTE FICTIF');
    // Virement entre les deux comptes reconnu (IBAN du foyer, même jour) : rien à confirmer
    await expect(ops).toContainText('VIREMENT VERS COMPTE EPARGNE FICTIF');
    await expect(page.getByTestId('virements-a-confirmer')).toHaveCount(0);
    // Intérêts détectés, mais aucun élément de purification sans consentement article 9
    expect(sql(`select count(*) from public.transactions where household_id = '${hid}' and is_interest`)).toBe('1');
    expect(sql(`select count(*) from public.purification_items where household_id = '${hid}'`)).toBe('0');
    expect(sql(`select count(*) from public.transactions where household_id = '${hid}' and amount_cents = 245000`)).toBe('1');
  });

  test('synchronisations successives sans doublon, en-têtes PSU, banque indisponible, limite, coupure réseau', async ({ page }) => {
    await signIn(page, A);
    // Lecture déclenchée par la personne : son adresse est transmise (limite des 4 lectures/jour)
    await page.setExtraHTTPHeaders({ 'x-forwarded-for': '203.0.113.9' });
    await page.goto('/comptes/banque');
    await connection(page, 'active').getByTestId('form-synchroniser').getByRole('button').click();
    await expect(connection(page, 'active').getByTestId('form-synchroniser').getByRole('status')).toContainText('0 nouvelle(s) opération(s)');
    expect(((await mock('/__psu')) as string[]).some((h) => h.startsWith('transactions '))).toBe(true);
    expect(sql(`select count(*) from public.transactions where household_id = '${hid}' and source = 'enable_banking'`)).toBe('5');

    for (const [mode, text] of [['503', 'ne répond pas'], ['limite', 'limite le nombre de lectures'], ['reseau', 'ne répond pas']] as const) {
      await mock(`/__panne?mode=${mode}`);
      await syncAndReload(page);
      const c = connection(page, 'active');
      await expect(c, `panne ${mode} : la connexion reste active`).toHaveCount(1);
      await expect(c.getByTestId('erreur-connexion')).toContainText(text);
    }
    // Liste des banques indisponible : signalé, aucun formulaire trompeur
    await mock('/__panne?mode=503');
    await page.goto('/comptes/banque');
    await expect(page.locator('main')).toContainText('La liste des banques n’a pas pu être chargée');
    await expect(page.getByTestId('form-connecter-banque')).toHaveCount(0);
    await mock('/__panne?mode=off');
    await syncAndReload(page);
    await expect(connection(page, 'active').getByTestId('erreur-connexion')).toHaveCount(0);
    expect(sql(`select count(*) from public.transactions where household_id = '${hid}' and source = 'enable_banking'`)).toBe('5');
  });

  test('autre membre du foyer : voit l’état et les opérations du foyer, jamais la référence ni la gestion', async ({ browser }) => {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const { sentAt } = await signUpAndConfirm(page, B);
    await page.goto(await latestLink(B.email, 'signup', sentAt));
    await completeOnboarding(page, B.name);
    const b = sql(`select id from auth.users where email = '${B.email}'`);
    sql(`delete from public.households where created_by = '${b}';
         insert into public.household_members (household_id, user_id, role) values ('${hid}', '${b}', 'member');`);

    await page.goto('/comptes/banque');
    const c = connection(page, 'active');
    await expect(c).toHaveCount(1);
    await expect(c.getByTestId('gestion-reservee')).toBeVisible();
    await expect(c.getByTestId('form-synchroniser')).toHaveCount(0);
    await expect(c.getByTestId('form-revoquer')).toHaveCount(0);
    await expect(c.getByTestId('form-supprimer-banque')).toHaveCount(0);

    // Même par l'API directe : aucune référence de session lisible, aucune modification possible
    const token = await apiToken(B);
    expect(await (await rest(token, 'bank_connection_secrets?select=consent_ref')).json()).toEqual([]);
    const id = sql(`select id from public.bank_connections where household_id = '${hid}' and status = 'active'`);
    expect(await (await rest(token, `bank_connections?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'revoked' }) })).json()).toEqual([]);
    expect(sql(`select status from public.bank_connections where id = '${id}'`)).toBe('active');
    expect(sql(`select count(*) from public.bank_connection_secrets where connection_id = '${id}' and consent_ref is not null`)).toBe('1');
    await ctx.close();
  });

  test('rejeu et retours falsifiés refusés, refus à la banque, expiration puis renouvellement sans doublon', async ({ page }) => {
    await signIn(page, A);
    // Rejeu de l'adresse de retour déjà utilisée : jeton consommé, refusé
    await page.goto(replayUrl);
    await expect(page.getByTestId('banque-resultat')).toContainText('Retour de la banque non reconnu');
    await page.goto('/api/banque/retour?code=falsifie&state=falsifie');
    await expect(page.getByTestId('banque-resultat')).toContainText('Retour de la banque non reconnu');
    await page.goto('/comptes/banque?resultat=echec&motif=%3Cscript%3E');
    await expect(page.getByTestId('banque-resultat')).toHaveCount(0);

    // Refus à la banque : signalé, aucune donnée
    await connect(page, 'Refuser');
    await expect(page.getByTestId('banque-resultat')).toContainText('Autorisation refusée ou annulée à la banque.');

    // Accès expiré côté banque : statut clair, renouvellement proposé
    await mock('/__expirer');
    await syncAndReload(page);
    const expired = connection(page, 'expired');
    await expect(expired).toHaveCount(1);
    await expect(expired.getByTestId('statut-connexion')).toHaveText('Expirée : autorisation à renouveler');
    await expect(expired.getByTestId('form-synchroniser')).toHaveCount(0);

    // Renouvellement : nouvelle session, nouveaux identifiants de comptes, MÊMES comptes Amanah
    const renew = expired.getByTestId('form-renouveler');
    await renew.getByRole('checkbox').check();
    await viaBank(page, renew, 'Renouveler l’autorisation', 'Autoriser l’accès');
    await expect(page.getByTestId('banque-resultat')).toContainText('0 opération(s) importée(s)');
    const active = connection(page, 'active');
    await expect(active).toHaveCount(1);
    await expect(active.getByTestId('compte-relie')).toHaveCount(2);
    expect(sql(`select count(*) from public.accounts where household_id = '${hid}'`)).toBe('2');
    expect(sql(`select count(*) from public.transactions where household_id = '${hid}' and source = 'enable_banking'`)).toBe('5');
    expect(((await mock('/__appels')) as string[]).filter((c) => c.startsWith('DELETE /sessions/')).length).toBeGreaterThanOrEqual(1);
  });

  test('déconnexion puis suppression : session fermée, opérations bancaires effacées, relevés CSV conservés', async ({ page }) => {
    await signIn(page, A);
    await page.goto('/comptes/banque');
    await connection(page, 'active').getByTestId('form-revoquer').getByRole('button', { name: 'Déconnecter la banque' }).click();
    await expect(connection(page, 'revoked')).toHaveCount(1);
    const calls = (await mock('/__appels')) as string[];
    expect(calls.some((c) => c.includes('/payments'))).toBe(false);
    expect(sql(`select count(*) from public.bank_connection_secrets s join public.bank_connections c on c.id = s.connection_id
                where c.household_id = '${hid}' and s.consent_ref is not null`)).toBe('0');
    await page.goto('/comptes');
    await expect(page.getByTestId('liste-comptes')).toContainText('Épargne fictive'); // données conservées après déconnexion

    await page.goto('/comptes/banque');
    const revoked = connection(page, 'revoked');
    await revoked.locator('summary').click();
    const del = revoked.getByTestId('form-supprimer-banque');
    await del.getByLabel('Tapez SUPPRIMER pour confirmer').fill('SUPPRIMER');
    await del.getByRole('button', { name: 'Supprimer définitivement' }).click();
    await expect(connection(page, 'revoked')).toHaveCount(0);
    expect(sql(`select count(*) from public.transactions where household_id = '${hid}' and source = 'enable_banking'`)).toBe('0');
    expect(sql(`select count(*) from public.transactions where household_id = '${hid}' and source = 'csv'`)).toBe('1');
    await page.goto('/comptes');
    await expect(page.getByTestId('liste-comptes')).toContainText('Compte courant manuel');
    await expect(page.getByTestId('liste-comptes')).not.toContainText('Épargne fictive');
  });
});
