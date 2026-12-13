-- =============================================================================
-- Connecteur Enable Banking (sandbox, puis production restreinte aux comptes du fondateur)
--
-- La table bank_connections existe depuis le schéma initial, sous la RLS du foyer. Le parcours
-- bancaire exige deux protections de plus, démontrées nécessaires :
--   1. la référence de session bancaire et l'empreinte anti-CSRF ne doivent être lisibles que
--      par la personne qui a connecté SA banque : elles quittent la table partagée du foyer pour
--      bank_connection_secrets, réservée à son propriétaire ;
--   2. synchroniser, renouveler, révoquer ou supprimer une connexion est réservé à cette même
--      personne : un autre membre du foyer, même avec droit d'écriture, voit l'état de la
--      connexion (banque, statut, dates) mais ne peut ni l'utiliser ni la modifier.
-- Les comptes et opérations importés restent des données du foyer, partagées selon les règles
-- existantes (RLS et consentements inchangés).
-- Aucun identifiant bancaire, aucun jeton d'accès, aucun IBAN complet n'est stocké.
-- =============================================================================

alter table public.bank_connections
  add column if not exists aspsp_name    text check (char_length(aspsp_name) <= 120),
  add column if not exists aspsp_country char(2) check (aspsp_country ~ '^[A-Z]{2}$'),
  add column if not exists environment   text check (environment in ('sandbox', 'production')),
  add column if not exists requested_by  uuid default auth.uid() references auth.users (id) on delete set null,
  add column if not exists revoked_at    timestamptz,
  add column if not exists last_error    text check (char_length(last_error) <= 200);

-- La référence de session n'est plus jamais écrite dans la table partagée du foyer
alter table public.bank_connections
  add constraint bank_connections_consent_ref_not_shared check (consent_ref is null);
comment on column public.bank_connections.consent_ref is
  'Inutilisé : la référence de session est dans bank_connection_secrets (propriétaire seulement).';

-- Gestion réservée à la personne qui a connecté la banque (lecture : membres du foyer, inchangée)
drop policy household_insert on public.bank_connections;
drop policy household_update on public.bank_connections;
drop policy household_delete on public.bank_connections;
create policy bank_connection_owner_insert on public.bank_connections for insert
  with check (public.can_write_household(household_id) and requested_by = auth.uid());
create policy bank_connection_owner_update on public.bank_connections for update
  using (public.can_write_household(household_id) and requested_by = auth.uid())
  with check (public.can_write_household(household_id) and requested_by = auth.uid());
create policy bank_connection_owner_delete on public.bank_connections for delete
  using (public.can_write_household(household_id) and requested_by = auth.uid());

create table public.bank_connection_secrets (
  connection_id uuid primary key references public.bank_connections (id) on delete cascade,
  household_id  uuid not null references public.households (id) on delete cascade,
  owner_id      uuid not null default auth.uid() references auth.users (id) on delete cascade,
  -- Identifiant de session Enable Banking : inutilisable sans la clé privée du serveur
  consent_ref   text check (char_length(consent_ref) between 1 and 200),
  -- SHA-256 du jeton anti-CSRF de la redirection bancaire ; effacé au retour (usage unique)
  state_hash    text check (state_hash ~ '^[0-9a-f]{64}$'),
  updated_at    timestamptz not null default now()
);
alter table public.bank_connection_secrets enable row level security;
create policy bank_connection_secrets_owner on public.bank_connection_secrets for all to authenticated
  using (owner_id = auth.uid() and public.can_write_household(household_id))
  with check (
    owner_id = auth.uid() and public.can_write_household(household_id)
    and exists (
      select 1 from public.bank_connections c
      where c.id = connection_id and c.household_id = bank_connection_secrets.household_id and c.requested_by = auth.uid()
    )
  );
revoke all on public.bank_connection_secrets from anon;
grant select, insert, update, delete on public.bank_connection_secrets to authenticated;
comment on table public.bank_connection_secrets is
  'Références de session bancaire et jetons anti-CSRF : visibles et modifiables par leur seul propriétaire.';

-- Identité stable d'un compte distant d'une session à l'autre (identification_hash d'Enable
-- Banking ; empreinte, jamais l'IBAN) : un renouvellement d'autorisation retrouve les mêmes comptes.
alter table public.accounts
  add column if not exists provider_account_key text check (char_length(provider_account_key) between 1 and 128);

-- Un compte bancaire distant n'est rattaché qu'une fois à une connexion
create unique index if not exists accounts_connection_external_key
  on public.accounts (connection_id, external_id)
  where connection_id is not null and external_id is not null;
create unique index if not exists accounts_connection_provider_key
  on public.accounts (connection_id, provider_account_key)
  where connection_id is not null and provider_account_key is not null;

create index if not exists bank_connections_household_status_idx on public.bank_connections (household_id, status);
