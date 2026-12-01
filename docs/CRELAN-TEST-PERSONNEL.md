# Test personnel : connecter VOTRE compte Crelan (mode restreint Enable Banking)

> **Procédure préparée, non exécutée.** Aucun compte réel n'a été connecté. Ne la lancez qu'après :
> (1) revue et fusion de la PR du connecteur, (2) votre accord explicite, (3) un essai réussi en
> sandbox (`docs/ENABLE-BANKING.md` § 8).
> Amanah Finance ne vous demandera **jamais** vos identifiants ni vos codes Crelan : vous ne les
> saisissez que dans l'application ou le site de Crelan.

## 0. Ce que permet le mode restreint (documentation Enable Banking, 29 novembre 2026)

- Une application de **production** est activée gratuitement en liant **vos propres comptes**.
- Usage prévu : évaluation et **usage individuel non commercial**. Seuls les comptes liés sont accessibles.
- Lier un compte n'autorise pas l'application : il faut **aussi** autoriser l'accès depuis Amanah Finance.
- Crelan figure parmi les banques belges prises en charge ; **ses comptes de cartes de crédit ne sont pas accessibles**.
- À lire avant de commencer : la section « Restriction of Use » des conditions d'Enable Banking.

## 1. Où faire tourner Amanah Finance pour ce test

Une application de production exige une adresse de retour en **HTTPS**. Deux possibilités, à choisir avec vous :

| | A. Sur votre PC | B. Déploiement privé (pour l'iPhone) |
|---|---|---|
| Données | Supabase local (Docker Desktop), sur votre PC | projet Supabase dédié, distinct de la démo |
| Adresse de retour | `https://localhost:3000/api/banque/retour` (`next dev --experimental-https`) | `https://<adresse privée>/api/banque/retour` |
| iPhone | non | oui |
| Accord nécessaire | celui-ci | **un accord séparé** pour créer le projet Supabase et le site (offres gratuites) |
| Incertitude | Enable Banking accepte-t-il `https://localhost` ? Non documenté : à vérifier à l'enregistrement | aucune sur l'adresse |

Le mode réel n'est **jamais** déployé sur l'adresse de la démonstration : la construction hébergée de la démo échoue si une variable Enable Banking ou Supabase est présente.

## 2. Créer votre compte développeur Enable Banking

1. Ouvrez le panneau de contrôle Enable Banking et saisissez votre adresse e-mail : le compte est créé à la première connexion, par un lien à usage unique reçu par e-mail.
2. Aucun moyen de paiement n'est nécessaire. **Si un écran en demande un, arrêtez-vous.**

## 3. Préparer ce que la production exige

L'enregistrement d'une application de **production** demande, en plus du nom, du certificat et de l'adresse de retour : une **description**, un **e-mail de protection des données**, l'adresse d'une **politique de confidentialité** et celle de **conditions d'utilisation**.

Amanah Finance n'a pas encore ces deux pages publiques. Elles sont à rédiger et valider par vous (je ne les invente pas), puis à publier sur l'adresse privée du § 1 (option B), par exemple `/confidentialite` et `/conditions`.

## 4. Générer la clé sur votre poste

```bash
mkdir -p ~/.amanah && cd ~/.amanah
openssl genrsa -out eb-perso.key 4096
openssl req -new -x509 -days 730 -key eb-perso.key -out eb-perso.crt -subj "/CN=Amanah Finance personnel"
chmod 600 eb-perso.key
```

- Windows : mêmes commandes dans « Git Bash » (OpenSSL est fourni avec Git), dossier `C:\Users\<vous>\.amanah` ; puis clic droit sur `eb-perso.key` → Propriétés → Sécurité : accès à votre seul compte.
- Ce dossier ne doit pas être synchronisé (OneDrive, iCloud, Dropbox).
- `eb-perso.crt` est **public** : c'est le seul fichier envoyé à Enable Banking.
- `eb-perso.key` est **secret** : jamais par e-mail, chat, ticket ni capture — ni à moi.

## 5. Enregistrer Amanah Finance (production)

1. Panneau de contrôle → formulaire d'enregistrement d'application.
2. Environnement : **PRODUCTION** (une application ne peut pas passer de sandbox à production).
3. Nom « Amanah Finance (personnel) », description courte, adresse de retour du § 1 à l'identique, e-mail de protection des données, adresses des deux pages du § 3.
4. Certificat : `eb-perso.crt`.
5. Notez l'`app_id` : c'est `ENABLE_BANKING_APP_ID`. L'application est **en attente** : elle ne s'active que lorsque vous liez vos propres comptes (§ 7) ou après un contrat.

## 6. Configurer les secrets sans les exposer

**A. Sur votre PC** — fichier `apps/web/.env.local` (ignoré par Git), en plus des variables Supabase du mode réel décrites dans `docs/DEPLOIEMENT.md` :

```
NEXT_PUBLIC_APP_MODE=live
ENABLE_BANKING_ENV=production
ENABLE_BANKING_APP_ID=<app_id>
ENABLE_BANKING_PRIVATE_KEY_B64=<clé encodée, voir ci-dessous>
ENABLE_BANKING_REDIRECT_URL=https://localhost:3000/api/banque/retour
ENABLE_BANKING_ALLOWED_EMAILS=<votre e-mail de connexion à Amanah Finance>
ENABLE_BANKING_CONSENT_DAYS=90
```

Encoder la clé (le résultat va dans le fichier, nulle part ailleurs) :
- Windows PowerShell : `[Convert]::ToBase64String([IO.File]::ReadAllBytes("$HOME\.amanah\eb-perso.key")) | Set-Clipboard`
- Mac / Linux / Git Bash : `base64 < ~/.amanah/eb-perso.key | tr -d '\n'`

Contrôles avant de lancer : `git check-ignore apps/web/.env.local` doit afficher le chemin ; `git status` ne doit pas lister ce fichier.

**B. Déploiement privé** — mêmes variables dans les variables d'environnement **serveur** de l'hébergeur (jamais préfixées `NEXT_PUBLIC_`), avec l'adresse HTTPS privée.

La liste `ENABLE_BANKING_ALLOWED_EMAILS` est obligatoire en production : personne d'autre que vous ne peut utiliser le connecteur.

## 7. Lier puis autoriser votre compte Crelan

1. Panneau de contrôle → votre application → **Activate by linking accounts**.
2. Choisissez **Crelan**, acceptez les conditions d'utilisation d'Enable Banking.
3. Authentifiez-vous **chez Crelan** (application Crelan Mobile ou lecteur de carte, selon ce que Crelan propose), choisissez les comptes.
4. L'application passe « Active » en mode restreint.
5. Lancez Amanah Finance (A : `pnpm --filter @amanah/web dev --experimental-https` ; B : l'adresse privée), connectez-vous avec l'e-mail autorisé.
6. **Mes comptes → Connecter une banque**. Le badge doit indiquer « Production restreinte : uniquement vos comptes liés ».
7. Choisissez Crelan, cochez l'accord, « Continuer vers ma banque », autorisez chez Crelan, revenez.
8. La connexion apparaît avec la mention « Connexion réelle » et le statut « Active ».

## 8. Vérifier que les données correspondent à Crelan

| Contrôle | Comment | Écart normal |
|---|---|---|
| Comptes | mêmes comptes, mêmes 4 derniers caractères d'IBAN | les cartes de crédit Crelan n'apparaissent pas |
| Soldes | comparez au solde **comptable** affiché par Crelan | le solde « disponible » peut différer (opérations en attente, réserve) |
| Opérations | les 10 dernières : date comptable, montant, sens | les opérations en attente n'apparaissent qu'une fois comptabilisées ; libellés parfois raccourcis |
| Doublons | « Actualiser les opérations » deux fois : « 0 nouvelle(s) opération(s) » | — |
| Relevé CSV déjà importé | aucune opération comptée deux fois sur la période commune | — |
| Virements entre vos comptes Crelan | non comptés comme dépenses (ou proposés « à confirmer ») | — |
| Date de mise à jour | affichée sous la connexion | lectures automatiques limitées par la banque (souvent 4 par jour) |

Signalez-moi tout écart avec un exemple **sans montant ni libellé réel** (par exemple « solde différent sur le compte …1234 »).

## 9. Révoquer immédiatement l'accès

Dans cet ordre, l'un suffit à couper l'accès, les suivants le confirment :
1. Amanah Finance → la connexion Crelan → **Déconnecter la banque** (ferme la session chez Enable Banking et, si possible, le consentement chez Crelan).
2. `enablebanking.com/data-sharing-consents` : vérifiez qu'aucun accès ne reste actif.
3. Application Crelan : gestion des accès accordés à des tiers (emplacement exact non documenté publiquement).
4. Pour effacer : « Supprimer les données de cette banque » dans Amanah Finance (vos relevés CSV sont conservés).
5. Pour tout arrêter : supprimez l'application dans le panneau de contrôle Enable Banking et effacez `eb-perso.key`.

**En cas de doute sur la clé** (fichier copié, partagé, perdu) : supprimez l'application dans le panneau de contrôle (la clé devient inutilisable), puis recommencez au § 4.

## 10. Ensuite : l'iPhone, puis les autres banques belges

- Pour ouvrir Amanah Finance sur l'iPhone, sélectionner Crelan et retrouver vos soldes et opérations, il faut l'option **B** (déploiement privé en mode réel) : à autoriser séparément, puis installation sur l'écran d'accueil comme pour la démo.
- Les autres banques belges proposées par Enable Banking passent par le même connecteur ; chacune doit aussi être liée dans le panneau tant que l'application reste en mode restreint.
- Ouvrir la connexion bancaire à d'autres personnes exige un contrat Enable Banking, la vérification de l'entreprise et un avis juridique.
