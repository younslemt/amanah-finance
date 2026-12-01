# Connexion bancaire Enable Banking — documentation technique

> Mise à jour du 29 novembre 2026. Complète `docs/ETUDE-PSD2.md` (choix du fournisseur : GoCardless
> Bank Account Data n'accepte plus de nouveaux clients depuis juillet 2025, Enable Banking est retenu).
> Rien n'a été souscrit, signé ni payé. **Aucun compte bancaire réel n'a été connecté.**
> Procédure du test personnel Crelan : `docs/CRELAN-TEST-PERSONNEL.md` (à n'exécuter qu'avec votre accord).

## 1. Revue de l'architecture existante

| Élément | État avant ce chantier | Ce chantier |
|---|---|---|
| `packages/banking/src/provider.ts` — contrat `BankingProvider` | 6 méthodes (banques, consentement, retour, comptes, opérations, révocation) ; `demo` et `csv` seulement | **réutilisé** ; deux champs facultatifs ajoutés (`Institution.maxConsentDays`, `ProviderAccount.stableKey`), compatibles avec les autres fournisseurs |
| `packages/banking/src/adapters.ts` — `normalizeForImport` → `toImportPayload` | empreinte, catégorisation, détection d'intérêts pour le CSV | **réutilisé tel quel** ; ajout de fonctions pures de rapprochement entre sources |
| Table `bank_connections` (schéma initial) | lecture et écriture par tout membre avec droit d'écriture ; `consent_ref` lisible par tout le foyer | gestion réservée au titulaire ; référence déplacée dans `bank_connection_secrets` |
| Tables `accounts`, `transactions` | `connection_id`, `external_id`, `dedupe_hash`, `is_interest` | ajout de `accounts.provider_account_key` (identité stable, jamais l'IBAN) |
| Fonction SQL `import_transactions` | import par lot, unicité `(account_id, dedupe_hash)`, purification **uniquement** avec consentement article 9 | **inchangée**, utilisée par l'API comme par le CSV |
| RLS du foyer, consentements, protections religieuses | en place | inchangés pour les comptes et opérations |
| Moteurs (budget, épargne, Zakat, purification, virements internes) | en place | **non modifiés** : ils lisent les mêmes tables |

## 2. Vérification de la documentation Enable Banking (29 novembre 2026)

Pages consultées : guide de démarrage, référence de l'API, comptes liés (mode restreint), FAQ,
spécificités belges. Les liens sont en fin de document.

| Point | Ce que dit la documentation | Prise en compte |
|---|---|---|
| Authentification de l'application | JWT RS256, en-tête `typ=JWT`, `alg=RS256`, `kid` = identifiant d'application ; `iss=enablebanking.com`, `aud=api.enablebanking.com`, `iat`, `exp` ; durée maximale **24 h** (au-delà : refusé) ; l'exemple utilise 1 h | 1 h, signé côté serveur |
| Clés RSA | deux méthodes : (a) clé privée générée **sur votre poste** avec OpenSSL et certificat auto-signé ; seul le certificat **public** est envoyé ; (b) clé générée par le navigateur (SubtleCrypto) dans le formulaire, exportée après l'enregistrement. La clé privée ne doit jamais être exposée à un client, partagée ni intégrée à une application installée sur un appareil | méthode (a) recommandée : la clé ne passe par aucun site ; elle reste sur votre poste puis dans les variables du serveur, jamais dans GitHub |
| Enregistrement de l'application | panneau de contrôle (formulaire) ou `POST https://enablebanking.com/api/applications` (JWT distinct de celui des appels d'API) ; champs : `name`, `certificate`, `environment`, `redirect_urls`, plus **en production** `description`, `gdpr_email`, `privacy_url`, `terms_url` ; réponse : `app_id`, qui devient le `kid` du JWT | enregistrement par le panneau, plus simple ; adresses de politique de confidentialité et de conditions à publier avant la production |
| Sandbox ou production | une application ne passe pas de l'une à l'autre ; sandbox activée automatiquement ; production « en attente » jusqu'aux formalités contractuelles **ou** jusqu'à ce que vous autorisiez vos propres comptes | deux applications distinctes : « sandbox » puis « personnel » |
| Consentement | `POST /auth` : `access.valid_until`, `aspsp {name, country}`, `state`, `redirect_url` (doit être enregistrée), `psu_type` ; réponse : `url` vers laquelle rediriger | lecture seule (`balances`, `transactions`), aucune option de paiement |
| Retour | redirection vers l'adresse enregistrée avec `code` (ou `error`) et `state` ; `POST /sessions {code}` → `session_id` et comptes autorisés ; certaines informations ne sont données qu'une fois | jeton `state` vérifié puis consommé avant l'appel |
| Comptes, soldes | `GET /accounts/{uid}/details`, `/balances` (types ISO : CLBD, CLAV, ITAV…) | solde comptable de préférence, devise contrôlée |
| Opérations, pagination | `GET /accounts/{uid}/transactions` (`date_from`, `date_to`, `continuation_key`) ; répéter tant qu'une clé est renvoyée ; **une page vide peut porter une clé** ; taille des pages variable | lecture jusqu'à l'absence de clé, plafond de sécurité de 50 pages |
| Durée des sessions | fixée par `valid_until` ; maximum propre à chaque banque (`maximum_consent_validity`, le plus souvent 180 jours) ; une session peut **expirer plus tôt** (`EXPIRED_SESSION`) | durée plafonnée à celle de la banque ; expiration → renouvellement |
| Lectures en arrière-plan | beaucoup de banques limitent à **4 par jour** les lectures faites sans la personne ; les en-têtes `Psu-*` signalent qu'elle est présente ; `ASPSP_RATE_LIMIT_EXCEEDED` : réessayer après 6 h | en-têtes PSU sur les lectures déclenchées par la personne ; message « limite » distinct |
| En-têtes PSU | `Psu-Ip-Address`, `Psu-User-Agent`, `Psu-Referer`, `Psu-Accept*`, `Psu-Geo-Location` ; si la banque en exige (`required_psu_headers`), tous ou aucun, sinon `PSU_HEADER_NOT_PROVIDED` | repli automatique sans en-têtes si la banque en exige d'autres |
| Révocation | `DELETE /sessions/{id}` ; la documentation indique que le consentement à la banque est fermé « si possible » ; la personne peut aussi gérer ses accès sur `enablebanking.com/data-sharing-consents` | les deux sont proposés |
| Banques belges | redirection majoritaire, application bancaire sur mobile ; Crelan figure parmi les principales banques ; **Crelan ne donne pas accès aux comptes de cartes de crédit** | liste lue en direct depuis l'API |
| Mode personnel restreint | application de **production** activée en liant ses propres comptes ; pour l'évaluation et l'**usage individuel non commercial** ; seuls les comptes liés sont accessibles ; il faut **aussi** autoriser l'accès par l'API ; conditions, politique de confidentialité et e-mail de contact non vérifiés en mode restreint | procédure Crelan |
| Production complète | contrat et vérification de l'entreprise (KYB) ; une application ne peut pas être rendue publique avant contrat | hors périmètre |

**Incertitudes documentaires (signalées, non devinées)**
- La liste complète des codes d'erreur n'est pas lisible dans la partie consultée de la référence : le connecteur traite les codes documentés et se rabat sur le code HTTP pour les autres.
- Le nom exact du champ d'identité stable d'un compte (`identification_hash`) n'a pas été confirmé dans la référence (la page produit mentionne une « identification hash » par compte lié). S'il est absent, le renouvellement retrouve le compte par la fin d'IBAN et la devise, sans jamais deviner en cas d'ambiguïté.
- Le nom exact de Crelan dans `GET /aspsps`, sa durée maximale de consentement et sa méthode d'authentification ne sont pas publiés : ils seront lus en direct.
- La documentation ne dit pas comment délier un compte lié du mode restreint, ni si ce lien expire.
- Les valeurs admises de `transaction_status` et `strategy` ne sont pas détaillées : le connecteur ne les utilise pas et filtre lui-même les opérations comptabilisées (`BOOK`).
- Les conditions d'utilisation (« Restriction of Use ») ne sont pas résumées par la page des comptes liés : à lire avant le test personnel.

## 3. Architecture

```
iPhone / navigateur ──► Amanah Finance (serveur Next.js)
                          │  action serveur : jeton state (32 octets aléatoires), empreinte SHA-256
                          │  dans bank_connection_secrets, valeur dans un cookie httpOnly limité à /api/banque
                          ▼
                       Enable Banking (JWT RS256 signé par la clé privée du serveur)
                          ▼
                       Banque (Crelan…) : authentification forte CHEZ la banque, choix des comptes
                          ▼
                       /api/banque/retour?code&state ──► vérification cookie + empreinte + titulaire,
                          jeton consommé, POST /sessions, comptes reliés, synchronisation
                          ▼
                       import_transactions (fonction SQL commune) ──► moteurs existants
```

- **Compatibilité multi-fournisseurs** : `EnableBankingProvider` implémente `BankingProvider` ; un futur fournisseur (Tink, Salt Edge) implémente le même contrat. Les rapprochements (`dropOverlap`, `dropKnownReferences`, `matchExistingAccount`) sont indépendants du fournisseur.
- **Lecture seule** : le corps de `POST /auth` ne demande que `balances` et `transactions` ; aucun appel de paiement n'existe dans le code ; la CI vérifie qu'aucune route `/payments` n'est appelée.
- **Server only** : `bank-sync.ts` importe `server-only` ; le contrôle de dépendances interdit à tout composant client d'importer le connecteur.

## 4. Sécurité

| Exigence | Mise en œuvre | Vérification |
|---|---|---|
| Clé privée côté serveur seulement | variables `ENABLE_BANKING_PRIVATE_KEY(_B64)` lues par le serveur ; jamais dans le dépôt | contrôle de dépendances ; recherche de la clé dans les fichiers envoyés au navigateur (CI de la démo) |
| Journaux sans secret ni donnée bancaire | codes d'erreur seulement | étape CI « Journaux sans donnée bancaire ni secret » (IBAN, libellés, `Bearer`, `PRIVATE KEY`, `sess-`) |
| Références de session protégées | `bank_connection_secrets`, RLS : titulaire seulement | test SQL : autre membre, lecteur, autre foyer |
| Isolation entre membres du foyer | synchroniser, renouveler, révoquer, supprimer : titulaire seulement (RLS + serveur) ; les autres membres voient l'état et les opérations du foyer, comme pour le reste des comptes | tests SQL et parcours (second membre, API directe) |
| Retours falsifiés, rejeu | `state` hexadécimal de 64 caractères, comparé au cookie ET à l'empreinte, consommé avant tout appel ; cookie effacé au retour | parcours : état inventé refusé, adresse de retour rejouée refusée |
| Sessions expirées | `EXPIRED/REVOKED/CLOSED_SESSION` → statut « expirée », renouvellement proposé | parcours |
| Erreurs d'API, pannes | délai de 30 s par appel, coupure réseau, 5xx, 429 distingués ; messages choisis par code, jamais reflétés | tests unitaires et parcours (503, limite, coupure) |
| Données reçues contrôlées | identifiants au format attendu, montants exacts (pas de flottant), dates valides, devise prise en charge sinon écartée, réponses malformées refusées | tests unitaires |
| Limitation des accès | `ENABLE_BANKING_ALLOWED_EMAILS` obligatoire en production ; mode démo : connexion bancaire impossible | tests de configuration |
| RGPD et protections religieuses | seuls 4 caractères d'IBAN stockés ; suppression des données d'une banque ; intérêts marqués mais purification seulement avec consentement article 9 | parcours : intérêt détecté, 0 élément de purification sans consentement |

## 5. Intégration financière

| Point | Règle |
|---|---|
| Signes | `credit_debit_indicator` CRDT positif, DBIT négatif |
| Montants | chaîne décimale → centimes entiers, sans flottant |
| Devises | devise du compte prise en charge (EUR, GBP, USD, MAD, CHF) ; compte d'une autre devise écarté et signalé ; opération dans une autre devise que son compte ignorée et signalée ; solde dans une autre devise ignoré |
| Dates | date comptable (`booking_date`), à défaut date de valeur ; date invalide écartée |
| Soldes | solde de la banque (CLBD, sinon ITBD, CLAV, ITAV, XPCD) ; le solde de départ du compte absorbe l'historique non importé, le solde affiché égale celui de la banque |
| En attente | jamais importées ; importées une fois comptabilisées |
| Virements entre comptes | moteur existant `matchInternalTransfers` (IBAN du foyer, libellé, même jour) : neutralisés s'ils sont certains, à confirmer sinon |
| Doublons API / API | référence bancaire (`entry_reference`) déjà enregistrée, puis empreinte du pipeline commun, recouvrement de 7 jours |
| Doublons CSV / API | chaque opération d'une autre source sur le même compte (date, montant) absorbe au plus une opération identique, dans les deux sens ; un compte manuel de même fin d'IBAN et devise est **relié** plutôt que dupliqué |
| Catégorisation, intérêts | règles et détection existantes (`normalizeForImport`) |

## 6. Interface (`Mes comptes → Connecter une banque`, mode réel uniquement)

Choix de la banque, accord explicite, redirection ; par connexion : nature (« Connexion de test :
banque et données fictives » ou « Connexion réelle »), statut (active, expirée, révoquée, en
erreur), comptes reliés avec fin d'IBAN et solde, date et heure de dernière mise à jour, message
d'erreur compréhensible, « Actualiser les opérations », « Renouveler l'autorisation » (expirée, en
erreur, révoquée, ou à moins de 14 jours de l'échéance), « Déconnecter la banque », suppression des
données. Un autre membre voit « Connectée par un autre membre du foyer » et aucune action.

## 7. Tests automatisés

- **Unitaires** (`packages/banking/test`) : JWT, montants, comptes, consentement en lecture seule, plafond de la banque, en-têtes PSU et repli, pannes réseau et délais, limites, pagination (y compris page vide), réponses malformées, devises, identité stable, rapprochements CSV/API, références, choix du compte à relier.
- **SQL** (`supabase/tests/bank_connections.test.sql`) : titulaire, autre membre avec droit d'écriture, lecteur, autre foyer, format du jeton, unicité des comptes, suppression en cascade.
- **Parcours réel** (`apps/web/e2e-live/banque.spec.ts`, Supabase local + serveur Enable Banking simulé vérifiant les signatures) : connexion avec compte manuel relié et salaire CSV non doublé, plusieurs comptes, compte en devise étrangère écarté, virement interne reconnu, intérêts sans purification, synchronisations successives, en-têtes PSU, banque indisponible, limite, coupure réseau, second membre (interface et API directe), rejeu, état falsifié, refus, expiration, renouvellement sans doublon, déconnexion, suppression avec relevés CSV conservés.

## 8. Configuration du portail Enable Banking (sandbox)

1. Ouvrez le panneau de contrôle Enable Banking et saisissez votre e-mail : le compte se crée par un lien à usage unique. **Aucun moyen de paiement n'est demandé ; si un écran en demande un, arrêtez-vous.**
2. Générez la clé et le certificat **sur votre poste**, hors du dossier du projet et de tout dossier synchronisé :
   ```bash
   mkdir -p ~/.amanah && cd ~/.amanah
   openssl genrsa -out eb-sandbox.key 4096
   openssl req -new -x509 -days 730 -key eb-sandbox.key -out eb-sandbox.crt -subj "/CN=Amanah Finance sandbox"
   chmod 600 eb-sandbox.key
   ```
   Sous Windows, OpenSSL est fourni avec Git (« Git Bash ») : mêmes commandes, dossier `C:\Users\<vous>\.amanah`.
3. Formulaire d'enregistrement : environnement **SANDBOX**, nom « Amanah Finance (sandbox) », adresse de retour `http://localhost:3000/api/banque/retour`, certificat : **`eb-sandbox.crt` uniquement** (jamais le `.key`).
4. Notez l'`app_id` affiché : c'est `ENABLE_BANKING_APP_ID`. L'application sandbox est activée automatiquement ; utilisez la banque « Mock ASPSP ».
5. Dans `apps/web/.env.local` (ignoré par Git ; vérifiez avec `git check-ignore apps/web/.env.local`) :
   ```
   ENABLE_BANKING_ENV=sandbox
   ENABLE_BANKING_APP_ID=<app_id>
   ENABLE_BANKING_PRIVATE_KEY_B64=<résultat de : base64 < ~/.amanah/eb-sandbox.key | tr -d '\n'>
   ENABLE_BANKING_REDIRECT_URL=http://localhost:3000/api/banque/retour
   ```
6. Lancez l'application en mode réel avec Supabase local (`docs/DEPLOIEMENT.md`), puis Comptes → Connecter une banque → Mock ASPSP.

Variante : laisser le formulaire générer la clé dans le navigateur ; le fichier exporté après l'enregistrement se range et s'encode de la même façon.

## 9. Coûts et limites

| Poste | Coût | Limite |
|---|---|---|
| Sandbox Enable Banking | 0 € | banques et données fictives |
| Production restreinte (vos comptes liés) | 0 € | évaluation et usage individuel non commercial ; seuls les comptes liés |
| Production pour d'autres personnes | sur devis, selon le volume, **minimum de facturation mensuel** | contrat, KYB, avis juridique |
| Lectures en arrière-plan | — | souvent 4 par jour et par compte, fixé par la banque |
| Durée d'un accès | — | maximum de la banque (souvent 180 jours) ; expiration anticipée possible |
| Crelan | — | pas d'accès aux comptes de cartes de crédit |
| Hébergement privé pour l'iPhone (mode réel) | 0 € tant que les offres gratuites suffisent | à autoriser séparément ; jamais sur l'adresse de la démonstration |

## Sources

- Enregistrement de l'application et certificat : https://enablebanking.com/docs/api/reference/#certificate-upload-and-application-registration
- Guide de démarrage : https://enablebanking.com/docs/api/quick-start
- Référence de l'API : https://enablebanking.com/docs/api/latest/
- Comptes liés (mode restreint) : https://enablebanking.com/docs/api/linked-accounts/
- FAQ (tarifs, durée, 4 lectures par jour, pagination) : https://enablebanking.com/docs/faq
- Spécificités belges : https://enablebanking.com/docs/markets/be/
