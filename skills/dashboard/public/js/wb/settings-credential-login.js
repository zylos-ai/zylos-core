import { copyText, element, icon } from './plain-text.js';

/*
 * The subscription sign-in panel of the credentials card. The machine runs the engine's own sign-in and hands back a
 * link (and, for a device code sign-in, the code to enter there); the person signs in in their own browser, and the
 * machine saves the credential once the engine reports success. Every state shown comes from the machine: a countdown
 * reaching zero only means the wait for authorization is over, not that the sign-in failed.
 *
 * The authorization code exists only in the panel's field: it is never kept in the page's state, drafts or storage, and
 * the field is emptied once the code is sent and when the panel closes.
 */

const LOGINS = '/api/instance/credential-logins';
const POLL_MS = 2000;
const CODE_LIMIT = 4096;

/** Minutes and seconds left until `expiresAt`, or null once it has passed or is not a time. */
function remainingText(expiresAt, now = Date.now()) {
  const at = typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN;
  if (!Number.isFinite(at) || at <= now) return null;
  const seconds = Math.ceil((at - now) / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

/**
 * What the panel shows for a failed sign-in, and what it offers next: `restart` (start again), `rename` (back to the
 * name), `close` (close, read the list again and say why on the card), or `stay` (the request was refused: adding goes
 * back to the name, signing in again offers to start again). `hint` is the machine's advice for entering the device
 * code, when it gave one.
 */
function loginFailure(code, { hint = null, needsCode = false, submitted = false } = {}, t = key => key) {
  switch (code) {
    case 'LOGIN_FAILED': {
      const next = needsCode && submitted ? t('wb.cred.login.codeOnce') : hint ?? t('wb.cred.login.startAgain');
      return { text: [t('wb.cred.login.failed'), next].join(''), next: 'restart' };
    }
    case 'LOGIN_EXPIRED': return { text: t('wb.cred.login.expired'), next: 'restart' };
    case 'LOGIN_NOT_FOUND': return { text: t('wb.cred.login.interrupted'), next: 'restart' };
    case 'CREDENTIAL_VERIFY_FAILED': return { text: t('wb.cred.login.verifyFailed'), next: 'restart' };
    case 'CREDENTIAL_NAME_TAKEN': return { text: t('wb.cred.login.nameTaken'), next: 'rename' };
    case 'CREDENTIAL_NOT_FOUND': return { text: t('wb.cred.login.removed'), next: 'close' };
    case 'CREDENTIAL_RUNTIME_MISMATCH':
    case 'CREDENTIAL_UNAVAILABLE': return { text: t('wb.cred.error.' + code), next: 'close' };
    case 'INVALID_ARGUMENT': return { text: t('wb.cred.error.INVALID_ARGUMENT'), next: 'stay' };
    default: return { text: t('wb.cred.login.error'), next: 'restart' };
  }
}

const errorCode = answer => answer?.ok === false && typeof answer.data?.error?.code === 'string' ? answer.data.error.code : null;
const succeeded = answer => answer?.ok === true && answer.data?.ok === true;

/**
 * One sign-in, from asking for the link to its end, drawn into `box`.
 *
 * - `start` is the body for starting: `{ runtime, name }` to add a credential, `{ runtime, replaceId }` to sign one in
 *   again. Signing in again may first need the affected session groups confirmed: `confirmRestart(error)` asks and
 *   resolves true to go on.
 * - `finish(result)` ends the panel: `{ state: 'succeeded', restart }`, `{ state: 'closed', settled? }` (cancelled or
 *   closed: read the list again; `settled`, when present, resolves once the machine has handled the cancel, to null or
 *   the text to show, and the list is read only then), `{ state: 'close', text }` (read the list again and show the
 *   text) or `{ state: 'rename', text }` (back to the name, with the text as its error).
 *
 * Returns `{ cancel(), detach() }`: `cancel` is the person closing the panel (the sign-in is cancelled on the machine);
 * `detach` stops drawing and polling without cancelling, as when the page goes away.
 */
export function runLogin(box, { document, t, request, start, confirmRestart = async () => false, finish }) {
  let login = null, done = false, abandoned = false, timer = null, ticker = null, submitted = false;
  // `starting` while a start is in flight; `settleLate` ends the cancel of a start still in flight once that start has
  // answered. A code on its way is marked on its own sign-in (`login.sending`), so an older sign-in's late answer
  // touches nothing of the current one.
  let starting = false, settleLate = null;

  const panel = element(document, 'div', undefined, 'wb-cred-login');
  const message = element(document, 'p', '', 'wb-cred-login-msg');
  message.setAttribute('role', 'status');
  const steps = element(document, 'div', undefined, 'wb-cred-login-steps');
  const error = element(document, 'p', '', 'wb-note wb-txt-warn');
  error.setAttribute('role', 'alert');
  const acts = element(document, 'div', undefined, 'wb-modal-acts');
  const cancelButton = element(document, 'button', t('btn.cancel'), 'wb-btn');
  cancelButton.type = 'button';
  cancelButton.addEventListener('click', () => cancel());
  panel.append(message, steps, error, acts);
  box.append(panel);

  // The code field is made once per sign-in, so emptying it is never missed by a redraw.
  const code = element(document, 'input', undefined, 'wb-input');
  code.type = 'password'; code.autocomplete = 'off'; code.spellcheck = false;
  code.setAttribute('autocapitalize', 'off');
  code.setAttribute('aria-label', t('wb.cred.login.pasteCode'));
  code.maxLength = CODE_LIMIT;
  const submit = element(document, 'button', t('wb.cred.login.submit'), 'wb-btn wb-btn-primary');
  submit.type = 'button';
  const syncSubmit = () => { submit.disabled = !code.value.trim(); };
  code.addEventListener('input', () => { error.hidden = true; syncSubmit(); });
  code.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); void sendCode(); } });
  submit.addEventListener('click', () => void sendCode());

  function stopTimers() {
    clearTimeout(timer); timer = null;
    clearInterval(ticker); ticker = null;
  }

  function end(result) {
    if (done) return;
    done = true;
    stopTimers();
    code.value = '';
    panel.remove();
    finish(result);
  }

  function show(text, { buttons = [cancelButton], alert = '' } = {}) {
    message.textContent = text;
    message.hidden = !text;
    error.textContent = alert;
    error.hidden = !alert;
    acts.replaceChildren(...buttons);
    // Moving the buttons takes focus off Cancel, so it is put back after each redraw; the code field takes it next
    // when one is shown.
    cancelButton.focus?.();
  }

  function restartButton() {
    const again = element(document, 'button', t('wb.cred.login.restart'), 'wb-btn wb-btn-primary');
    again.type = 'button';
    again.addEventListener('click', () => { void begin(); });
    return again;
  }

  function fail(code) {
    stopTimers();
    const failure = loginFailure(code, { hint: login?.hint ?? null, needsCode: login?.needsCode === true, submitted }, t);
    // A refused start of a new credential goes back to its name, where what was typed can be corrected.
    const next = failure.next === 'stay' && 'name' in start ? 'rename' : failure.next;
    if (next === 'rename' || next === 'close') { end({ state: next, text: failure.text }); return; }
    login = null;
    steps.replaceChildren();
    show('', { buttons: [cancelButton, restartButton()], alert: failure.text });
  }

  function step(number, label, ...content) {
    const wrap = element(document, 'div', undefined, 'wb-cred-login-step');
    wrap.append(element(document, 'span', t('wb.cred.login.step', { n: number, text: label }), 'wb-fld-l'), ...content);
    return wrap;
  }

  // The waiting state: the link, then the device code to enter there or the field for the authorization code.
  function drawWaiting() {
    const link = element(document, 'a', login.url, 'wb-cred-login-link');
    link.href = login.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const parts = [];
    if (login.hint) parts.push(element(document, 'p', login.hint, 'wb-note wb-cred-login-hint'));
    if (typeof login.userCode === 'string') {
      parts.push(step(1, t('wb.cred.login.openLink'), link));
      const row = element(document, 'div', undefined, 'wb-cred-login-coderow');
      const shown = element(document, 'code', login.userCode, 'wb-cred-login-code');
      const copy = element(document, 'button', undefined, 'wb-btn wb-btn-sm');
      copy.type = 'button';
      copy.append(icon(document, 'copy', 'xs'), element(document, 'span', t('wb.cred.login.copy')));
      copy.addEventListener('click', async () => {
        const copied = await copyText(login?.userCode ?? '', document.defaultView);
        copy.lastChild.textContent = t(copied ? 'wb.cred.login.copied' : 'wb.cred.login.copyFailed');
      });
      row.append(shown, copy);
      parts.push(step(2, t('wb.cred.login.enterCode'), row));
    } else {
      parts.push(step(1, login.needsCode ? t('wb.cred.login.openLinkSignIn') : t('wb.cred.login.openLink'), link));
    }
    if (login.needsCode) {
      code.value = '';
      code.disabled = false;
      syncSubmit();
      parts.push(step(2, t('wb.cred.login.pasteCode'), code, element(document, 'small', t('wb.cred.login.codeNote'), 'wb-note')));
    }
    const countdown = element(document, 'p', '', 'wb-note wb-cred-login-countdown');
    parts.push(countdown);
    steps.replaceChildren(...parts);
    show('', { buttons: login.needsCode ? [cancelButton, submit] : [cancelButton] });
    const tick = () => {
      const left = remainingText(login?.expiresAt);
      if (left) countdown.textContent = t(login.needsCode ? 'wb.cred.login.left' : 'wb.cred.login.waitingLeft', { time: left });
      else {
        // The wait for authorization is over; the machine says whether the sign-in still finishes.
        countdown.textContent = t('wb.cred.login.confirming');
        clearInterval(ticker); ticker = null;
        code.disabled = true; submit.disabled = true;
      }
    };
    tick();
    clearInterval(ticker);
    ticker = setInterval(tick, 1000);
    if (login.needsCode) code.focus?.();
  }

  function drawVerifying() {
    clearInterval(ticker); ticker = null;
    code.value = '';
    steps.replaceChildren();
    show(t('wb.cred.login.verifying'));
  }

  function schedulePoll() {
    clearTimeout(timer);
    timer = setTimeout(() => { void poll(); }, POLL_MS);
  }

  async function poll() {
    if (done || !login) return;
    const current = login;
    let answer;
    try { answer = await request('GET', LOGINS + '/' + encodeURIComponent(current.loginId)); }
    catch { answer = undefined; }
    if (done || login !== current) return;
    if (succeeded(answer)) {
      error.hidden = true;
      const state = answer.data.state;
      if (state === 'succeeded') { end({ state: 'succeeded', restart: answer.data.restart ?? null }); return; }
      if (state === 'cancelled') { end({ state: 'closed' }); return; }
      if (state === 'expired') { fail('LOGIN_EXPIRED'); return; }
      if (state === 'failed') { fail(answer.data.error?.code ?? 'CREDENTIAL_ERROR'); return; }
      if (state === 'verifying' && !panel.classList.contains('is-verifying')) {
        panel.classList.add('is-verifying');
        drawVerifying();
      }
      // Still waiting after a send whose answer was lost: the machine never took the code, so it can be entered again
      // while there is time left.
      if (state === 'waiting' && current.needsCode && code.disabled && !current.sending && remainingText(current.expiresAt)) {
        code.disabled = false;
        syncSubmit();
      }
      schedulePoll();
      return;
    }
    if (errorCode(answer) === 'LOGIN_NOT_FOUND') { fail('LOGIN_NOT_FOUND'); return; }
    // Any other failure to read the state is taken as a passing interruption: keep asking, do not judge it expired.
    error.textContent = t('wb.cred.login.reconnecting');
    error.hidden = false;
    schedulePoll();
  }

  async function sendCode() {
    if (done || !login?.needsCode || submit.disabled) return;
    const value = code.value.trim();
    if (!value || /[\r\n]/.test(value) || value.length > CODE_LIMIT) {
      error.textContent = t('wb.cred.error.INVALID_ARGUMENT'); error.hidden = false; return;
    }
    const current = login;
    submit.disabled = true; code.disabled = true;
    // The code is spent either way: the field is emptied as it is sent, and whether it was taken is the machine's state
    // to tell.
    code.value = '';
    let answer;
    current.sending = true;
    try { answer = await request('POST', LOGINS + '/' + encodeURIComponent(current.loginId) + '/code', { code: value }); }
    catch { answer = undefined; }
    finally { current.sending = false; }
    // An answer for a sign-in that is no longer shown changes nothing on the panel.
    if (done || login !== current) return;
    submitted = true;
    if (succeeded(answer)) {
      panel.classList.add('is-verifying');
      drawVerifying();
      schedulePoll();
      return;
    }
    const failure = errorCode(answer);
    if (failure === 'INVALID_ARGUMENT') {
      // A second send, or a send the machine no longer takes: its state says what happened.
      code.disabled = false; syncSubmit();
      error.textContent = t('wb.cred.error.INVALID_ARGUMENT'); error.hidden = false;
      schedulePoll();
      return;
    }
    if (failure === 'LOGIN_NOT_FOUND' || failure === 'LOGIN_EXPIRED') { fail(failure); return; }
    // Any other answer leaves the outcome unknown (a relay may have lost the machine's reply): keep asking for the state.
    error.textContent = t('wb.cred.login.reconnecting'); error.hidden = false;
    schedulePoll();
  }

  async function begin() {
    stopTimers();
    login = null; submitted = false;
    panel.classList.remove('is-verifying');
    steps.replaceChildren();
    show(t('wb.cred.login.preparing'));
    starting = true;
    let answer;
    try {
      // Every start asks with the original request: who would restart may have changed since the last confirmation, so
      // only the request made right after this start's own confirmation carries it.
      answer = await request('POST', LOGINS, { ...start });
      if (!done && !abandoned && errorCode(answer) === 'CONFIRMATION_REQUIRED') {
        if (!(await confirmRestart(answer.data.error))) { starting = false; end({ state: 'closed' }); return; }
        if (!done && !abandoned) answer = await request('POST', LOGINS, { ...start, confirmed: true });
        else answer = undefined;
      }
    } catch { answer = undefined; }
    starting = false;
    const started = succeeded(answer) && typeof answer.data.loginId === 'string' ? answer.data : null;
    if (abandoned) {
      // Closed by the person while the link was being prepared: nobody has the link, so the sign-in that started
      // meanwhile is cancelled now, and the cancel ends once that is done.
      const outcome = started ? cancelOn(started.loginId) : Promise.resolve(null);
      void outcome.then(text => settleLate?.(text));
      return;
    }
    // The page went away: the sign-in goes on until it expires, as one whose link is already shown does.
    if (done) return;
    if (!started) { fail(errorCode(answer) ?? 'CREDENTIAL_ERROR'); return; }
    // The link is the server's: it answers a fixed error instead of a link that does not start with https://. The hint
    // comes with the device code in both of the page's languages; the one shown follows the page.
    const hint = started.userCodeHint?.[document.documentElement?.lang?.startsWith('en') ? 'en' : 'zh'];
    login = { loginId: started.loginId, url: started.url, userCode: typeof started.userCode === 'string' ? started.userCode : undefined,
      hint: typeof hint === 'string' && hint ? hint : null, needsCode: started.needsCode === true, expiresAt: started.expiresAt };
    drawWaiting();
    schedulePoll();
  }

  // Cancels a sign-in on the machine; resolves once the machine has answered, to null or the text to show.
  function cancelOn(loginId) {
    return request('DELETE', LOGINS + '/' + encodeURIComponent(loginId)).then(answer => {
      if (succeeded(answer)) return null;
      const failure = errorCode(answer);
      // Already gone is what the person asked for.
      if (failure === 'LOGIN_NOT_FOUND') return null;
      return loginFailure(failure ?? 'CREDENTIAL_ERROR', {}, t).text;
    }, () => loginFailure('CREDENTIAL_ERROR', {}, t).text);
  }

  // The panel closes at once; the list is read again only after the machine has handled the cancel, since a code sent
  // just before may still have saved the credential.
  function cancel() {
    if (done) return;
    const current = login;
    abandoned = true;
    let settled;
    if (current) settled = cancelOn(current.loginId);
    else if (starting) settled = new Promise(resolve => { settleLate = resolve; });
    else settled = Promise.resolve(null);
    end({ state: 'closed', settled });
  }

  void begin();
  return {
    cancel,
    detach() { if (done) return; done = true; stopTimers(); code.value = ''; },
  };
}
