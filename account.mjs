import {
  acceptInvite, getUser, handleAuthCallback, login, logout, requestPasswordRecovery, signup, updateUser
} from '@netlify/identity';

const modes = {
  login: { title: 'Sign in', action: 'Sign in', explanation: 'Use the same account on your phone and Mac to sync your courses, sessions, and timer.' },
  signup: { title: 'Create account', action: 'Create account', explanation: 'Use an email you can open on either device.' },
  reset: { title: 'Reset password', action: 'Send reset link', explanation: 'Enter the email address for your timecard account.' },
  recovery: { title: 'Choose a new password', action: 'Save password', explanation: 'Set a new password for your timecard account.' },
  invite: { title: 'Set your password', action: 'Create account', explanation: 'Choose a password to finish accepting your invitation.' }
};

export function setupAccount(cloud, { readGuest }) {
  const get = id => document.getElementById(id);
  const dialog = get('account-dialog');
  const form = get('account-form');
  const title = get('account-title');
  const modeSwitch = get('account-switch');
  const reset = get('account-reset');
  const email = get('account-email');
  const password = get('account-password');
  const message = get('account-message');
  const actionMessage = get('account-action-message');
  const signedIn = get('account-signed-in');
  const open = get('account-open');
  const submit = get('account-submit');
  let mode = 'login';
  let inviteToken;
  let busy = false;

  function setMessage(target, text, error = false) {
    target.textContent = text;
    target.toggleAttribute('data-error', error);
  }

  function hasImportableData(user) {
    if (!user) return false;
    try {
      if (cloud.hasImportedGuest) return false;
      const guest = readGuest();
      return Boolean(guest.courses.length || guest.sessions.length || guest.active || guest.quarters.length > 1);
    } catch {
      return false;
    }
  }

  function updateAccount() {
    const user = cloud.user;
    const completingAccount = mode === 'recovery' || mode === 'invite';
    const showAccount = Boolean(user) && !completingAccount;
    signedIn.hidden = !showAccount;
    form.hidden = showAccount;
    open.textContent = user ? 'Cloud account' : 'Sign in to sync';
    title.textContent = showAccount ? 'Cloud account' : modes[mode].title;
    get('account-signed-email').textContent = showAccount ? user.email : '';
    const importable = showAccount && hasImportableData(user);
    get('account-import').hidden = !importable;
    get('import-copy').hidden = !importable;
  }

  function setMode(next) {
    mode = next;
    const setting = modes[mode];
    const needsEmail = !['recovery', 'invite'].includes(mode);
    const needsPassword = mode !== 'reset';
    get('account-description').textContent = setting.explanation;
    get('account-email-field').hidden = email.disabled = !needsEmail;
    get('account-password-field').hidden = password.disabled = !needsPassword;
    password.autocomplete = mode === 'login' ? 'current-password' : 'new-password';
    password.minLength = mode === 'login' ? 1 : 8;
    password.value = '';
    submit.textContent = setting.action;
    modeSwitch.textContent = mode === 'login' ? 'Create account' : 'Back to sign in';
    modeSwitch.hidden = !needsEmail;
    reset.hidden = mode !== 'login';
    setMessage(message, '');
    updateAccount();
    if (dialog.open && !form.hidden) (needsEmail ? email : password).focus();
  }

  function updateStatus({ state, message: detail }) {
    const indicator = get('sync-status');
    indicator.dataset.sync = state;
    get('sync-text').textContent = detail || 'Saved in this browser';
  }

  async function accountAction(button, action) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    modeSwitch.disabled = true;
    reset.disabled = true;
    try {
      await action();
    } catch {
      const feedback = form.hidden ? actionMessage : message;
      setMessage(feedback, 'Couldn’t complete that request. Check your connection and try again.', true);
    } finally {
      busy = false;
      button.disabled = false;
      modeSwitch.disabled = false;
      reset.disabled = false;
    }
  }

  open.addEventListener('click', () => {
    setMessage(actionMessage, '');
    updateAccount();
    dialog.showModal();
    if (!form.hidden) (email.disabled ? password : email).focus();
  });
  get('account-close').addEventListener('click', () => dialog.close());
  modeSwitch.addEventListener('click', () => setMode(mode === 'login' ? 'signup' : 'login'));
  reset.addEventListener('click', () => setMode('reset'));

  form.addEventListener('submit', event => {
    event.preventDefault();
    const operation = mode;
    const address = email.value.trim();
    const secret = password.value;
    accountAction(submit, async () => {
      setMessage(message, '');
      if (operation === 'reset') {
        try {
          await requestPasswordRecovery(address);
        } catch (error) {
          if (![400, 404].includes(error.status)) throw error;
        }
        setMessage(message, 'If an account exists for this address, you’ll receive a password reset link.');
        return;
      }
      if (operation === 'signup') {
        try {
          await signup(address, secret);
        } catch {
          setMessage(message, 'Couldn’t create the account. Check the email and password, or try signing in.', true);
          return;
        }
        setMode('login');
        setMessage(message, 'Check your email for a confirmation link before signing in.');
        return;
      }
      if (operation === 'login') {
        try {
          await login(address, secret);
        } catch {
          setMessage(message, 'Couldn’t sign in. Check your email and password, and confirm your email if you just registered.', true);
          return;
        }
      } else if (operation === 'recovery') {
        await updateUser({ password: secret });
      } else {
        await acceptInvite(inviteToken, secret);
        inviteToken = undefined;
      }
      setMode('login');
      await cloud.sync();
      if (!cloud.user) setMessage(message, 'You signed in, but cloud sync is unreachable. Try again when you’re online.', true);
    });
  });

  get('account-sync').addEventListener('click', event => accountAction(event.currentTarget, async () => {
    setMessage(actionMessage, '');
    await cloud.sync();
  }));
  get('account-import').addEventListener('click', event => accountAction(event.currentTarget, async () => {
    const userId = cloud.user?.id;
    if (!userId || !hasImportableData(cloud.user)) return;
    const imported = await cloud.importGuest(readGuest());
    if (imported === false || cloud.user?.id !== userId) return;
    setMessage(actionMessage, 'Browser data copied to your account. Check the sync status to see when it’s saved online.');
    updateAccount();
  }));
  get('account-sign-out').addEventListener('click', event => accountAction(event.currentTarget, async () => {
    await logout();
    cloud.clearAccount();
    setMode('login');
    dialog.close();
  }));

  async function start() {
    const isAuthLink = /(?:^#|&)(?:access_token|confirmation_token|recovery_token|invite_token|email_change_token|error_description)=/.test(location.hash);
    try {
      if (isAuthLink) {
        const result = await handleAuthCallback();
        if (result?.type === 'recovery' || result?.type === 'invite') {
          inviteToken = result.token;
          setMode(result.type);
          if (!dialog.open) dialog.showModal();
          password.focus();
          return;
        }
      }
      await getUser();
    } catch {
      if (isAuthLink) {
        setMode('login');
        if (!dialog.open) dialog.showModal();
        setMessage(message, 'This account link could not be used. Request a fresh link or try signing in.', true);
      }
    }
    await cloud.sync();
  }

  return { start, updateAccount, updateStatus };
}
