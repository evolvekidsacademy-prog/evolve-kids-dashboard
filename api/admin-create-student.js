import process from 'node:process';
import { createClient } from '@supabase/supabase-js';

const respond = (res, status, body) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json(body);
};

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return respond(res, 405, { error: 'Method not allowed.' });
  }

  const authorization = req.headers.authorization;
  const match = typeof authorization === 'string' ? authorization.match(/^Bearer\s+(.+)$/i) : null;
  if (!match) return respond(res, 401, { error: 'Sign in as an administrator to add a student account.' });

  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const missingVariables = [];
  if (!supabaseUrl) missingVariables.push('SUPABASE_URL or VITE_SUPABASE_URL');
  if (!supabaseAnonKey) missingVariables.push('SUPABASE_ANON_KEY or VITE_SUPABASE_ANON_KEY');
  if (!serviceRoleKey) missingVariables.push('SUPABASE_SERVICE_ROLE_KEY');
  if (missingVariables.length) {
    console.error(`Student account configuration is incomplete: ${missingVariables.join(', ')}.`);
    return respond(res, 503, {
      error: `Student account setup is missing server environment variable(s): ${missingVariables.join(', ')}.`
    });
  }

  const fullName = typeof req.body?.fullName === 'string' ? req.body.fullName.trim() : '';
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (
    !fullName ||
    fullName.length > 120 ||
    email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    password.length < 8 ||
    password.length > 128
  ) {
    return respond(res, 400, { error: 'Enter a valid name, email address, and password (8–128 characters).' });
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
  const { data: callerProfile, error: profileError } = await adminClient
    .from('profiles')
    .select('role')
    .eq('id', userResult.user.id)
    .maybeSingle();
  if (profileError) {
    console.error('Unable to verify student account creator role:', {
      code: profileError.code,
      message: profileError.message
    });
    return respond(res, 500, {
      error: 'Unable to verify administrator permissions. Check that SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY belong to the same project and that the key is the server-side service-role key.',
      diagnosticCode: profileError.code || 'UNKNOWN'
    });
  }
  const callerRole = typeof callerProfile?.role === 'string' ? callerProfile.role.trim().toLowerCase() : '';
  if (callerRole !== 'admin') {
    return respond(res, 403, { error: 'Only administrators can add student accounts.' });
  }

  const { data: createdUserResult, error: createUserError } = await adminClient.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: fullName }
  });
  if (createUserError) {
    if (/already registered|already exists/i.test(createUserError.message)) {
      return respond(res, 409, { error: 'An account already exists for this email. Link the existing student profile instead.' });
    }
    console.error('Unable to create student account:', createUserError.message);
    return respond(res, 400, { error: createUserError.message });
  }

  const createdUser = createdUserResult.user;
  if (!createdUser?.id) {
    console.error('Student account creation succeeded without returning a user ID.');
    return respond(res, 500, { error: 'The account was created, but its profile could not be identified.' });
  }

  const { error: studentProfileError } = await adminClient
    .from('profiles')
    .upsert(
      {
        id: createdUser.id,
        email,
        full_name: fullName,
        role: 'student'
      },
      { onConflict: 'id' }
    );
  if (studentProfileError) {
    const { error: cleanupError } = await adminClient.auth.admin.deleteUser(createdUser.id);
    if (cleanupError) {
      console.error('Failed to clean up student Auth account after profile save failure:', cleanupError.message);
    }
    console.error('Unable to save student profile:', studentProfileError.message);
    return respond(res, 500, {
      error: cleanupError
        ? 'The account was created, but its student profile could not be saved or cleaned up. Contact an administrator before retrying.'
        : 'The student profile could not be saved; the incomplete account was removed.',
      diagnosticCode: studentProfileError.code || 'UNKNOWN'
    });
  }

  return respond(res, 200, { id: createdUser.id, email, fullName, role: 'student' });
}
