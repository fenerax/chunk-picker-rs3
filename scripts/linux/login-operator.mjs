// Operator controls for one registry login. They act on the running service
// only: revoking sessions needs its live session store and open clients.
export const LOGIN_COMMANDS = Object.freeze({ 'login-revoke-sessions': 'revoke-sessions', 'login-suspend': 'suspend', 'login-unsuspend': 'unsuspend' });

export async function runLoginCommand({ command, argument, extra, perform }) {
  if (!Object.hasOwn(LOGIN_COMMANDS, command)) throw new TypeError('Unknown login command.');
  if (!argument || extra !== undefined) throw new TypeError('Login commands take one registry account ID.');
  return perform({ action: LOGIN_COMMANDS[command], accountId: argument });
}

export async function loginOperation({ registry, revokeSessions }, body) {
  if (!body || Object.keys(body).length !== 2 || !Object.values(LOGIN_COMMANDS).includes(body.action) || typeof body.accountId !== 'string') {
    throw Object.assign(new Error('Use an action (revoke-sessions, suspend or unsuspend) and a registry account ID.'), { status: 400 });
  }
  if (body.action === 'unsuspend') {
    // An interrupted suspension may have left sessions on disk; end them before the suspension stops refusing them.
    if (registry.loginSuspended(body.accountId)) await revokeSessions(body.accountId);
    return registry.unsuspendLogin(body.accountId);
  }
  let result;
  // Suspend first, so no new session can start while the old ones are revoked.
  if (body.action === 'suspend') result = await registry.suspendLogin(body.accountId);
  else if (registry.getAccount(body.accountId)) result = { accountId: body.accountId, suspended: registry.loginSuspended(body.accountId) };
  else throw Object.assign(new Error('Account not found.'), { status: 404 });
  await revokeSessions(body.accountId);
  return { ...result, sessionsRevoked: true };
}
