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
  if (!match) return respond(res, 401, { error: 'Sign in as an administrator to remove a student.' });

  const studentId = req.body?.studentId;
  if (!isUuid(studentId)) return respond(res, 400, { error: 'Choose a valid student enrollment.' });

  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !supabaseAnonKey || !serviceRoleKey) {
    console.error('Student removal configuration is incomplete.');
    return respond(res, 503, { error: 'Student removal is not configured on the server.' });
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
    console.error('Unable to verify student remover role:', callerProfileError.message);
    return respond(res, 500, { error: 'Unable to verify administrator permissions.' });
  }
  if (typeof callerProfile?.role !== 'string' || callerProfile.role.trim().toLowerCase() !== 'admin') {
    return respond(res, 403, { error: 'Only administrators can remove students.' });
  }

  const { data: student, error: studentError } = await adminClient
    .from('students')
    .select('id, full_name, user_id')
    .eq('id', studentId)
    .maybeSingle();
  if (studentError) {
    console.error('Unable to load student for removal:', studentError.message);
    return respond(res, 500, { error: 'Unable to load the student enrollment.' });
  }
  if (!student) return respond(res, 404, { error: 'Student enrollment not found.' });

  const userId = student.user_id;
  let hasAuthUser = false;
  if (userId) {
    const { data: studentProfile, error: studentProfileError } = await adminClient
      .from('profiles')
      .select('role')
      .eq('id', userId)
      .maybeSingle();
    if (studentProfileError) {
      console.error('Unable to verify linked student profile:', studentProfileError.message);
      return respond(res, 500, { error: 'Unable to verify the linked student profile.' });
    }
    if (studentProfile && (typeof studentProfile.role !== 'string' || studentProfile.role.trim().toLowerCase() !== 'student')) {
      return respond(res, 409, { error: 'The linked account is not a student account; refusing to remove it.' });
    }

    const { data: otherLinks, error: otherLinksError } = await adminClient
      .from('students')
      .select('id')
      .eq('user_id', userId)
      .neq('id', studentId)
      .limit(1);
    if (otherLinksError) {
      console.error('Unable to check other student account links:', otherLinksError.message);
      return respond(res, 500, { error: 'Unable to verify whether this login is linked to another student.' });
    }
    if (otherLinks.length) {
      return respond(res, 409, { error: 'This login is linked to another student too; remove the other enrollment first.' });
    }

    const { data: authUserResult, error: authUserError } = await adminClient.auth.admin.getUserById(userId);
    if (authUserError && authUserError.status !== 404) {
      console.error('Unable to verify linked student Auth account:', authUserError.message);
      return respond(res, 500, { error: 'Unable to verify the linked student login.' });
    }
    hasAuthUser = Boolean(authUserResult?.user);
  }

  const deleteRows = async (table, column, value, label) => {
    const { error } = await adminClient.from(table).delete().eq(column, value);
    if (!error) return null;
    console.error(`Unable to remove ${label} for student:`, error.message);
    return {
      error: `Unable to remove ${label}. Some earlier related records may already have been deleted; the student enrollment has not yet been removed.`,
      diagnosticCode: error.code || 'UNKNOWN'
    };
  };

  if (userId) {
    const sessionsFailure = await deleteRows('class_sessions', 'user_id', userId, 'student call history');
    if (sessionsFailure) return respond(res, 500, sessionsFailure);
  }
  const attendanceFailure = await deleteRows('attendance', 'student_id', studentId, 'student attendance history');
  if (attendanceFailure) return respond(res, 500, attendanceFailure);
  const paymentsFailure = await deleteRows('payments', 'student_id', studentId, 'student payment history');
  if (paymentsFailure) return respond(res, 500, paymentsFailure);

  if (userId && hasAuthUser) {
    const { error: unlinkError } = await adminClient
      .from('students')
      .update({ user_id: null })
      .eq('id', studentId);
    if (unlinkError) {
      console.error('Unable to detach student before Auth account removal:', unlinkError.message);
      return respond(res, 500, {
        error: 'Related history was removed, but the student login could not be safely detached. The enrollment and login remain.',
        diagnosticCode: unlinkError.code || 'UNKNOWN'
      });
    }

    const { error: deleteAuthError } = await adminClient.auth.admin.deleteUser(userId);
    if (deleteAuthError) {
      const { error: restoreLinkError } = await adminClient
        .from('students')
        .update({ user_id: userId })
        .eq('id', studentId);
      if (restoreLinkError) {
        console.error('Unable to restore student login link after Auth deletion failure:', restoreLinkError.message);
      }
      console.error('Unable to delete student Auth account:', deleteAuthError.message);
      return respond(res, 500, {
        error: restoreLinkError
          ? 'Related history was removed, and the login could not be deleted or relinked. Contact an administrator.'
          : 'Related history was removed, but the student login could not be deleted. The enrollment remains and can be retried.',
        diagnosticCode: deleteAuthError.code || 'UNKNOWN'
      });
    }
  }

  if (userId) {
    const { error: profileDeleteError } = await adminClient
      .from('profiles')
      .delete()
      .eq('id', userId);
    if (profileDeleteError) {
      console.error('Unable to remove student profile:', profileDeleteError.message);
      return respond(res, 500, {
        error: 'The login was removed, but the public student profile could not be cleaned up.',
        diagnosticCode: profileDeleteError.code || 'UNKNOWN'
      });
    }
  }

  const { error: studentDeleteError } = await adminClient
    .from('students')
    .delete()
    .eq('id', studentId);
  if (studentDeleteError) {
    console.error('Unable to remove student enrollment:', studentDeleteError.message);
    return respond(res, 500, {
      error: 'The login and related history were removed, but the student enrollment could not be removed.',
      diagnosticCode: studentDeleteError.code || 'UNKNOWN'
    });
  }

  return respond(res, 200, { studentId, fullName: student.full_name });
}
