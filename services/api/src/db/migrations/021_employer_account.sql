-- Every business runs its own payroll on the shared registry. The account it
-- pays from (its Stellar sign-in or passkey wallet) is fixed the first time it
-- uses payroll, because its payees are tied to that account on chain.
alter table organizations add column employer_account text;
create unique index organizations_employer_account_idx on organizations (employer_account) where employer_account is not null;
