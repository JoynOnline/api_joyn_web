
BEGIN;

-- Safety guard: allow only the UAT database
DO $$
BEGIN
    IF current_database() <> 'joynonli1_UAT' THEN
        RAISE EXCEPTION 'Wrong database. Migration is allowed only on UAT.';
    END IF;
END $$;

-- Add columns used by the updated backend
ALTER TABLE public.activity_logs
    ADD COLUMN IF NOT EXISTS member_id UUID,
    ADD COLUMN IF NOT EXISTS member_name VARCHAR,
    ADD COLUMN IF NOT EXISTS activity_type VARCHAR,
    ADD COLUMN IF NOT EXISTS title VARCHAR,
    ADD COLUMN IF NOT EXISTS subtitle TEXT,
    ADD COLUMN IF NOT EXISTS amount NUMERIC;

-- Match MAIN nullability
ALTER TABLE public.activity_logs
    ALTER COLUMN user_id DROP NOT NULL,
    ALTER COLUMN user_name DROP NOT NULL,
    ALTER COLUMN module DROP NOT NULL,
    ALTER COLUMN action DROP NOT NULL;

-- Add the index present in MAIN
CREATE INDEX IF NOT EXISTS idx_activity_logs_biz
    ON public.activity_logs (business_id, created_at DESC);

COMMIT;
