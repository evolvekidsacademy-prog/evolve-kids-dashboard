GRANT USAGE ON SCHEMA public TO service_role;

GRANT SELECT ON TABLE public.profiles, public.students TO service_role;
GRANT INSERT (id, email, full_name, role) ON TABLE public.profiles TO service_role;
GRANT UPDATE (email, full_name, role) ON TABLE public.profiles TO service_role;
GRANT UPDATE (user_id) ON TABLE public.students TO service_role;
