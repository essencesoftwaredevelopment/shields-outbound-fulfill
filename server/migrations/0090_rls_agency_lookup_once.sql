-- 0090_rls_agency_lookup_once.sql
-- These policies called current_agency_id() for every row read. The browser's
-- get_job_stage_counts reads about 163k rows on a 47k-store job, so it took 13s
-- (0.9s without RLS) and hit the 8s limit on browser queries. Wrapped in a
-- SELECT, the lookup runs once per query. Who can see what does not change.
-- Same form as 0065.
--
-- ALTER POLICY needs each table to itself for a moment. One transaction per
-- table, so none is held while waiting for the next. The 9s limit is just above
-- the 8s cap on browser queries, which are what it usually has to wait for.

BEGIN;
SET LOCAL lock_timeout = '9s';
ALTER POLICY job_domains_agency ON public.job_domains
    USING (agency_id = (SELECT current_agency_id()));
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '9s';
ALTER POLICY contacts_agency ON public.contacts
    USING (agency_id = (SELECT current_agency_id()));
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '9s';
ALTER POLICY jobs_agency_select ON public.jobs
    USING (agency_id = (SELECT current_agency_id()));
ALTER POLICY jobs_agency_update ON public.jobs
    USING (agency_id = (SELECT current_agency_id()));
COMMIT;
