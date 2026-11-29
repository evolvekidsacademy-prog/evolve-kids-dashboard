GRANT USAGE ON SCHEMA public TO authenticated;
GRANT SELECT, INSERT ON TABLE public.students TO authenticated;
GRANT UPDATE (sessions_completed, fee_status) ON TABLE public.students TO authenticated;
