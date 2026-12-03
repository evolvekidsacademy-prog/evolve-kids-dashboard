ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS payment_month date,
  ADD COLUMN IF NOT EXISTS evidence_path text,
  ADD COLUMN IF NOT EXISTS submitted_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'payments_payment_month_first_day_check'
      AND conrelid = 'public.payments'::regclass
  ) THEN
    ALTER TABLE public.payments
      ADD CONSTRAINT payments_payment_month_first_day_check
      CHECK (payment_month IS NULL OR EXTRACT(DAY FROM payment_month) = 1);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS payments_student_payment_month_idx
  ON public.payments (student_id, payment_month);

GRANT SELECT, INSERT ON TABLE public.payments TO authenticated;
GRANT UPDATE (status) ON TABLE public.payments TO authenticated;

DROP POLICY IF EXISTS payments_insert_admin ON public.payments;
DROP POLICY IF EXISTS payments_insert_admin_or_student_submission ON public.payments;
CREATE POLICY payments_insert_admin_or_student_submission
ON public.payments
FOR INSERT
TO authenticated
WITH CHECK (
  (SELECT public.current_profile_role()) = 'admin'
  OR (
    (SELECT public.current_profile_role()) = 'student'
    AND status = 'Pending'
    AND payment_month IS NOT NULL
    AND evidence_path IS NOT NULL
    AND submitted_by = (SELECT auth.uid())
    AND amount > 0
    AND paid_date IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.students AS student
      WHERE student.id = payments.student_id
        AND student.user_id = (SELECT auth.uid())
    )
    AND split_part(evidence_path, '/', 1) = (SELECT auth.uid())::text
    AND split_part(evidence_path, '/', 2) = student_id::text
    AND split_part(evidence_path, '/', 3) = to_char(payment_month, 'YYYY-MM')
    AND EXISTS (
      SELECT 1
      FROM storage.objects AS evidence
      WHERE evidence.bucket_id = 'payment-evidence'
        AND evidence.name = payments.evidence_path
    )
  )
);

DROP POLICY IF EXISTS payments_select_admin_or_own_student ON public.payments;
CREATE POLICY payments_select_admin_or_own_student
ON public.payments
FOR SELECT
TO authenticated
USING (
  (SELECT public.current_profile_role()) = 'admin'
  OR (
    (SELECT public.current_profile_role()) = 'student'
    AND EXISTS (
      SELECT 1
      FROM public.students AS student
      WHERE student.id = payments.student_id
        AND student.user_id = (SELECT auth.uid())
    )
  )
);

DROP POLICY IF EXISTS payments_update_admin ON public.payments;
CREATE POLICY payments_update_admin
ON public.payments
FOR UPDATE
TO authenticated
USING ((SELECT public.current_profile_role()) = 'admin')
WITH CHECK ((SELECT public.current_profile_role()) = 'admin');

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('payment-evidence', 'payment-evidence', false, 5242880, ARRAY['image/jpeg'])
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS payment_evidence_upload_own ON storage.objects;
CREATE POLICY payment_evidence_upload_own
ON storage.objects
FOR INSERT
TO authenticated
WITH CHECK (
  bucket_id = 'payment-evidence'
  AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
);

DROP POLICY IF EXISTS payment_evidence_read_own_or_admin ON storage.objects;
CREATE POLICY payment_evidence_read_own_or_admin
ON storage.objects
FOR SELECT
TO authenticated
USING (
  bucket_id = 'payment-evidence'
  AND (
    (storage.foldername(name))[1] = (SELECT auth.uid())::text
    OR (SELECT public.current_profile_role()) = 'admin'
  )
);

DROP POLICY IF EXISTS payment_evidence_delete_unlinked_own ON storage.objects;
CREATE POLICY payment_evidence_delete_unlinked_own
ON storage.objects
FOR DELETE
TO authenticated
USING (
  bucket_id = 'payment-evidence'
  AND (storage.foldername(name))[1] = (SELECT auth.uid())::text
  AND NOT EXISTS (
    SELECT 1
    FROM public.payments AS payment
    WHERE payment.evidence_path = storage.objects.name
  )
);
