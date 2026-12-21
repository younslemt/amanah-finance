import { expect, test, type Page } from '@playwright/test';

/**
 * Non-régression de cohérence entre modules (audit fonctionnel du 21 décembre 2026).
 * Démonstration : données fictives, date de référence simulée du 9 novembre 2026.
 * Chaque montant vient d'une seule source : il doit être identique d'un écran à l'autre,
 * et deux montants de natures différentes restent distincts (jamais additionnés).
 */
const attr = async (page: Page, testId: string, name: string) => (await page.getByTestId(testId).first().getAttribute(name)) ?? '';
const cents = (t: string) => Number(t.replace(/[^\d,-]/g, '').replace(',', '.')) * 100;

test('accueil ↔ budget : mêmes revenus et dépenses du mois', async ({ page }) => {
  await page.goto('/dashboard');
  const income = await attr(page, 'ma-situation', 'data-income');
  const expense = await attr(page, 'ma-situation', 'data-expense');
  await page.goto('/budget');
  expect(await attr(page, 'budget-synthese-mois', 'data-income')).toBe(income);
  expect(await attr(page, 'budget-synthese-mois', 'data-expense')).toBe(expense);
});

test('budget ↔ plan d’épargne ↔ projets ↔ recommandations : une seule capacité libre', async ({ page }) => {
  await page.goto('/dashboard');
  const home = page.getByTestId('capacite-disponible').getByTestId('registre-capacite');
  await expect(home).toHaveAttribute('data-free', '45000');
  await expect(home).toHaveAttribute('data-declared', '50000');
  await expect(home).toHaveAttribute('data-planned', '5000');
  await expect(home).toHaveAttribute('data-observed', '172296');

  await page.goto('/budget');
  await expect(page.getByTestId('resume-plan')).toHaveAttribute('data-planned', '5000');
  await expect(page.getByTestId('resume-plan')).toHaveAttribute('data-capacity', '50000');

  await page.goto('/budget/plan-epargne');
  await expect(page.getByTestId('synthese-plan').getByTestId('registre-capacite')).toHaveAttribute('data-free', '45000');

  // Projet : capacité encore libre = déclarée − montants prévus pour les AUTRES projets
  await page.goto('/goals/goal-omra');
  await expect(page.getByTestId('capacite-projet')).toHaveAttribute('data-engaged', '5000');
  await expect(page.getByTestId('capacite-projet')).toHaveAttribute('data-available', '45000');

  // Recommandations : même capacité libre (et non 1 173 € tirés de l'excédent observé)
  await page.goto('/recommandations');
  const r4 = page.locator('[data-testid="recommandation"][data-rule="R4"]');
  await expect(r4).toHaveAttribute('data-free', '45000');
  await expect(r4).toContainText('Vous avez déclaré pouvoir épargner');
  await expect(r4).not.toContainText(/1[\s\u202f\u00a0]?173/);
});

test('modifier un projet : conservé après actualisation, répercuté à l’identique sur tous les écrans', async ({ page }) => {
  await page.goto('/budget/plan-epargne');
  const form = page.getByTestId('form-plan-epargne');
  await form.getByLabel('Montant mensuel pour « Omra en famille » (€)').fill('150');
  await form.getByRole('button', { name: 'Enregistrer le plan' }).click();
  await expect(form.getByRole('status')).toBeVisible();
  await page.reload();
  await expect(page.getByTestId('synthese-plan').getByTestId('registre-capacite')).toHaveAttribute('data-planned', '20000');
  await expect(page.getByTestId('synthese-plan').getByTestId('registre-capacite')).toHaveAttribute('data-free', '30000');

  await page.goto('/dashboard');
  await expect(page.getByTestId('capacite-disponible').getByTestId('registre-capacite')).toHaveAttribute('data-free', '30000');
  await page.goto('/recommandations');
  await expect(page.locator('[data-testid="recommandation"][data-rule="R4"]')).toHaveAttribute('data-free', '30000');
  // Le projet modifié ne se compte pas lui-même parmi les engagements des autres
  await page.goto('/goals/goal-omra');
  await expect(page.getByTestId('capacite-projet')).toHaveAttribute('data-engaged', '5000');
  await expect(page.getByTestId('capacite-projet')).toHaveAttribute('data-available', '45000');
  await page.goto('/goals/goal-hajj');
  await expect(page.getByTestId('capacite-projet')).toHaveAttribute('data-engaged', '20000');
  await expect(page.getByTestId('capacite-projet')).toHaveAttribute('data-available', '30000');
});

test('accueil ↔ Zakat : même calcul enregistré, même estimation actuelle, écart expliqué', async ({ page }) => {
  await page.goto('/dashboard');
  const home = page.getByTestId('zakat-accueil');
  const saved = await home.getByTestId('zakat-calcul-enregistre').locator('dd').innerText();
  const current = await home.getByTestId('zakat-estimation-actuelle').locator('dd').innerText();
  const remaining = await home.getByTestId('zakat-reste-detail').locator('dd').innerText();
  expect(cents(saved)).toBe(48_000);
  expect(cents(current)).toBe(41_863);
  expect(cents(remaining)).toBe(23_000); // 480 € enregistrés − 250 € déclarés, jamais l'estimation actuelle

  await page.goto('/zakat');
  const detail = page.getByTestId('zakat-comparaison');
  await expect(detail).toHaveAttribute('data-reference', '2026-11-09');
  expect(await detail.getByTestId('zakat-calcul-enregistre').locator('dd').innerText()).toBe(saved);
  expect(await detail.getByTestId('zakat-estimation-actuelle').locator('dd').innerText()).toBe(current);
  expect(await detail.getByTestId('zakat-reste-detail').locator('dd').innerText()).toBe(remaining);
  await expect(detail.getByTestId('zakat-ecart')).toContainText(/61,37/);
  await expect(detail.getByTestId('zakat-hypotheses')).toContainText('provisoire');
  await expect(detail.getByTestId('zakat-hypotheses')).toContainText('argent');
  await expect(detail.getByTestId('zakat-hypotheses')).toContainText('6 novembre 2026');
  await expect(detail.getByTestId('zakat-hypotheses')).toContainText('ne sont pas conservés');
  await expect(detail).toContainText('ni fatwa ni obligation établie');
  // Le calcul détaillé reste celui de l'estimation actuelle
  await expect(page.locator('main')).toContainText(/418,63/);
});

test('accueil ↔ purification : intérêts détectés, jamais présentés comme un montant à purifier', async ({ page }) => {
  await page.goto('/dashboard');
  const home = page.getByTestId('purification-accueil');
  const detected = await home.getByTestId('purification-detectes').locator('dd').innerText();
  expect(cents(detected)).toBe(2_457);
  await expect(home.getByTestId('purification-a-determiner')).toContainText('à déterminer');
  expect(cents(await home.getByTestId('purification-confirme').locator('dd').innerText())).toBe(0);
  await expect(home).toContainText('Un intérêt détecté n’est pas un montant à purifier');

  await page.goto('/purification');
  const synth = page.getByTestId('synthese-purification');
  await expect(synth).toContainText('Intérêts détectés (net crédité)');
  await expect(synth).toContainText(detected);
  await expect(synth).toContainText('Base de calcul choisie');
  await expect(synth).toContainText('Montant à déterminer');
  await expect(synth).toContainText('Montant confirmé à purifier');
  await expect(synth).toContainText('Purification déclarée comme réalisée');
  await expect(page.getByTestId('purification-avertissement')).toContainText('n’est pas un montant à purifier');
});

test('date de référence simulée : visible, et utilisée par les modules à échéance', async ({ page }) => {
  await page.goto('/dashboard');
  await expect(page.getByTestId('date-demo')).toHaveText('09/11/2026');
  await page.goto('/zakat');
  await expect(page.locator('main')).toContainText('date de référence du 9 novembre 2026');
  await expect(page.getByTestId('zakat-estimation-actuelle')).toContainText('9 novembre 2026');
  // Dons : rien de postérieur à la date de référence (fixtures datées au plus tard le 5 novembre)
  await page.goto('/dons');
  await expect(page.locator('main')).not.toContainText('12 novembre 2026');
});
