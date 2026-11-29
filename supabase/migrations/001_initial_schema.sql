-- 001_initial_schema.sql
-- Personal Finance Chatbot (Phase 1 MVP) - Idempotent Schema, Indexes, Expansion Tables & RLS

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Users table
CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    phone_number VARCHAR(20) NOT NULL UNIQUE,
    full_name TEXT,
    default_wallet_id UUID,
    currency VARCHAR(3) NOT NULL DEFAULT 'IDR',
    timezone TEXT NOT NULL DEFAULT 'Asia/Jakarta',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_users_phone
    ON users (phone_number);

-- 2. Wallets table
CREATE TABLE IF NOT EXISTS wallets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    type TEXT NOT NULL DEFAULT 'cash' CHECK (type IN ('cash', 'bank', 'ewallet', 'investment')),
    initial_balance BIGINT NOT NULL DEFAULT 0,
    current_balance BIGINT NOT NULL DEFAULT 0,
    is_archived BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_wallets_user_slug UNIQUE (user_id, slug)
);

-- Link users.default_wallet_id -> wallets(id) idempotently
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'fk_users_default_wallet'
    ) THEN
        ALTER TABLE users
            ADD CONSTRAINT fk_users_default_wallet
            FOREIGN KEY (default_wallet_id)
            REFERENCES wallets(id)
            ON DELETE SET NULL;
    END IF;
END $$;

-- 3. Categories table (user_id IS NULL = system category)
CREATE TABLE IF NOT EXISTS categories (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('expense', 'income')),
    icon TEXT NOT NULL DEFAULT '📌',
    color VARCHAR(20) NOT NULL DEFAULT '#64748B',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_system_unique
    ON categories (slug, type)
    WHERE user_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_user_unique
    ON categories (user_id, slug, type)
    WHERE user_id IS NOT NULL;

-- 4. Transactions table
CREATE TABLE IF NOT EXISTS transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    wallet_id UUID NOT NULL REFERENCES wallets(id) ON DELETE RESTRICT,
    category_id UUID NOT NULL REFERENCES categories(id) ON DELETE RESTRICT,
    type TEXT NOT NULL CHECK (type IN ('expense', 'income', 'transfer')),
    amount BIGINT NOT NULL CHECK (amount > 0),
    description TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'whatsapp' CHECK (source IN ('whatsapp', 'web', 'mobile')),
    external_message_id VARCHAR(128) UNIQUE,
    transaction_date TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_transactions_user_date
    ON transactions (user_id, transaction_date DESC)
    WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_transactions_user_category
    ON transactions (user_id, category_id, transaction_date);

-- 5. Category Rules table (deterministic keyword matching)
CREATE TABLE IF NOT EXISTS category_rules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    keyword VARCHAR(100) NOT NULL,
    category_id UUID NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
    priority INT NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_category_rules_system_keyword
    ON category_rules (LOWER(keyword), category_id)
    WHERE user_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_category_rules_priority
    ON category_rules (priority DESC);

-- 6. Expansion-ready tables (Phase 2 Web Dashboard & Phase 3 Mobile)
CREATE TABLE IF NOT EXISTS budgets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category_id UUID NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
    limit_amount BIGINT NOT NULL CHECK (limit_amount > 0),
    period_month VARCHAR(7) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_budgets_user_cat_month UNIQUE (user_id, category_id, period_month)
);

CREATE TABLE IF NOT EXISTS savings_goals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    linked_wallet_id UUID REFERENCES wallets(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    target_amount BIGINT NOT NULL CHECK (target_amount > 0),
    current_amount BIGINT NOT NULL DEFAULT 0 CHECK (current_amount >= 0),
    target_date DATE,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'paused')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 7. Row Level Security (RLS)
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE category_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE savings_goals ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "users_select_own" ON users;
CREATE POLICY "users_select_own" ON users
    FOR ALL USING (auth.uid() = id);

DROP POLICY IF EXISTS "wallets_own" ON wallets;
CREATE POLICY "wallets_own" ON wallets
    FOR ALL USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "categories_select_system_or_own" ON categories;
CREATE POLICY "categories_select_system_or_own" ON categories
    FOR SELECT USING (user_id IS NULL OR auth.uid() = user_id);

DROP POLICY IF EXISTS "categories_manage_own" ON categories;
CREATE POLICY "categories_manage_own" ON categories
    FOR ALL USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "transactions_own" ON transactions;
CREATE POLICY "transactions_own" ON transactions
    FOR ALL USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "category_rules_select_system_or_own" ON category_rules;
CREATE POLICY "category_rules_select_system_or_own" ON category_rules
    FOR SELECT USING (user_id IS NULL OR auth.uid() = user_id);

DROP POLICY IF EXISTS "category_rules_manage_own" ON category_rules;
CREATE POLICY "category_rules_manage_own" ON category_rules
    FOR ALL USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "budgets_own" ON budgets;
CREATE POLICY "budgets_own" ON budgets
    FOR ALL USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "savings_goals_own" ON savings_goals;
CREATE POLICY "savings_goals_own" ON savings_goals
    FOR ALL USING (auth.uid() = user_id);
