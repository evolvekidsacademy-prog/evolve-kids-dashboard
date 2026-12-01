GRANT SELECT (student_id) ON TABLE public.attendance TO service_role;
GRANT SELECT (student_id) ON TABLE public.payments TO service_role;
GRANT SELECT (user_id) ON TABLE public.class_sessions TO service_role;

GRANT DELETE ON TABLE
  public.profiles,
  public.students,
  public.attendance,
  public.payments,
  public.class_sessions
TO service_role;
