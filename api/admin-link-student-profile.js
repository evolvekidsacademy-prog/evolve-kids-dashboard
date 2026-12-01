import process from 'node:process';
import { createClient } from '@supabase/supabase-js';

const respond = (res, status, body) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json(body);
};

const isUuid = (value) =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return respond(res, 405, { error: 'Method not allowed.' });
  }

  const authorization = req.headers.authorization;
  const match = typeof authorization === 'string' ? authorization.match(/^Bearer\s+(.+)$/i) : null;
  if (!match) return respond(res, 401, { error: 'Sign in as an administrator to link a student account.' });

  const studentId = req.body?.studentId;
  const userId = req.body?.userId;
  if (!isUuid(studentId) || !isUuid(userId)) {
    return respond(res, 400, { error: 'Choose a valid student and student login account.' });
  }

  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const missingVariables = [];
  if (!supabaseUrl) missingVariables.push('SUPABASE_URL or VITE_SUPABASE_URL');
  if (!supabaseAnonKey) missingVariables.push('SUPABASE_ANON_KEY or VITE_SUPABASE_ANON_KEY');
  if (!serviceRoleKey) missingVariables.push('SUPABASE_SERVICE_ROLE_KEY');
  if (missingVariables.length) {
    console.error(`Student profile linking configuration is incomplete: ${missingVariables.join(', ')}.`);
    return respond(res, 503, {
      error: `Student profile linking is missing server environment variable(s): ${missingVariables.join(', ')}.`
    });
  }

  const userClient = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { autoRefreshToken: false, persistSession: false }
  });
  const { data: userResult, error: userError } = await userClient.auth.getUser(match[1]);
  if (userError || !userResult.user) {
    return respond(res, 401, { error: 'Your sign-in has expired. Sign in again.' });
  }

  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false }
  });
  const { data: callerProfile, error: callerProfileError } = await adminClient
    .from('profiles')
    .select('role')
    .eq('id', userResult.user.id)
    .maybeSingle();
  if (callerProfileError) {
    console.error('Unable to verify student linker role:', {
      code: callerProfileError.code,
      message: callerProfileError.message
    });
    return respond(res, 500, {
      error: 'Unable to verify administrator permissions. Check that SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY belong to the same project and that the key is the server-side service-role key.',
      diagnosticCode: callerProfileError.code || 'UNKNOWN'
    });
  }
  if (typeof callerProfile?.role !== 'string' || callerProfile.role.trim().toLowerCase() !== 'admin') {
    return respond(res, 403, { error: 'Only administrators can link student accounts.' });
  }

  const { data: studentProfile, error: studentProfileError } = await adminClient
    .from('profiles')
    .select('id, email, full_name, role')
    .eq('id', userId)
    .maybeSingle();
  if (studentProfileError) {
    console.error('Unable to load student profile for linking:', studentProfileError.message);
    return respond(res, 500, { error: 'Unable to load the selected student profile.' });
  }
  if (!studentProfile || typeof studentProfile.role !== 'string' || studentProfile.role.trim().toLowerCase() !== 'student') {
    return respond(res, 400, { error: 'The selected account does not have the student role.' });
  }

  const { data: authUserResult, error: authUserError } = await adminClient.auth.admin.getUserById(userId);
  if (authUserError || !authUserResult.user) {
    return respond(res, 400, { error: 'The selected student profile has no matching Auth account.' });
  }

  const { data: student, error: studentError } = await adminClient
    .from('students')
    .select('id, user_id, full_name')
    .eq('id', studentId)
    .maybeSingle();
  if (studentError) {
    console.error('Unable to load student enrollment for linking:', studentError.message);
    return respond(res, 500, { error: 'Unable to load the student enrollment.' });
  }
  if (!student) return respond(res, 404, { error: 'Student enrollment not found.' });
  if (student.user_id && student.user_id !== userId) {
    return respond(res, 409, { error: 'This enrollment is already linked to another account.' });
  }

  const { data: otherLinks, error: otherLinksError } = await adminClient
    .from('students')
    .select('id')
    .eq('user_id', userId)
    .neq('id', studentId)
    .limit(1);
  if (otherLinksError) {
    console.error('Unable to check existing student account links:', otherLinksError.message);
    return respond(res, 500, { error: 'Unable to verify whether this account is already linked.' });
  }
  if (otherLinks.length) {
    return respond(res, 409, { error: 'This account is already linked to another student enrollment.' });
  }

  const { error: updateError } = await adminClient
    .from('students')
    .update({ user_id: userId })
    .eq('id', studentId);
  if (updateError) {
    console.error('Unable to link student enrollment:', updateError.message);
    return respond(res, 500, { error: 'Unable to link the student account.' });
  }

  return respond(res, 200, {
    studentId,
    userId,
    email: studentProfile.email,
    fullName: student.full_name
  });
}
