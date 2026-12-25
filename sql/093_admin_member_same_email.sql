-- An administrator who is also a member (December 2026): one person may have
-- two accounts, their member account and an administrator account, with the
-- same email (and mobile number). Manage Users allows the email and number of
-- the member's own record for a new administrator; the password typed at sign
-- in decides which account opens (authController.js findUserByIdentifier).
--
-- users.email was UNIQUE across every account. It is now unique among member
-- accounts, and unique among the other accounts (administrators and vendors),
-- so at most one member account and one administrator account share an email.
-- Rows that met the old rule meet both new ones.
--
-- Reversal (manual; fails while an email is on two accounts):
--   DROP INDEX IF EXISTS users_email_member_unique;
--   DROP INDEX IF EXISTS users_email_office_unique;
--   ALTER TABLE users ADD CONSTRAINT users_email_key UNIQUE (email);
DO $$
DECLARE
  unique_name TEXT;
BEGIN
  FOR unique_name IN
    SELECT c.conname FROM pg_constraint c
    WHERE c.conrelid = 'users'::regclass AND c.contype = 'u'
      AND c.conkey = ARRAY[(SELECT attnum FROM pg_attribute WHERE attrelid = 'users'::regclass AND attname = 'email')]
  LOOP
    EXECUTE format('ALTER TABLE users DROP CONSTRAINT %I', unique_name);
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS users_email_member_unique ON users (email) WHERE role = 'MEMBER';
CREATE UNIQUE INDEX IF NOT EXISTS users_email_office_unique ON users (email) WHERE role <> 'MEMBER';
