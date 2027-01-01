// A reply is bound to the speech source at the time the user opens the
// composer. Subsequent state, route or inbox updates cannot change it.
import { validReplyText } from '/src/shared/reply-text.js';
export function replyComposer(send) {
  const el = (id) => document.getElementById(id);
  const sheet = el('reply-sheet');
  const field = el('reply-text');
  const note = el('reply-note');
  const submit = el('reply-send');
  const refresh = el('reply-refresh');
  const captionButton = el('reply-btn');
  let access = null;
  let pinned = null;
  let ticket = null;
  let prepareId = null;
  let pending = null;
  let timer = 0;
  let preparedAt = 0;
  let deadline = 0;

  function expire() {
    ticket = null;
    prepareId = null;
    note.textContent = '確認の有効期限が切れました。宛先を再確認してください。';
    refresh.hidden = false;
    update();
  }

  function update() {
    const invalid = Boolean(field.value.trim()) && !validReplyText(field.value);
    field.setCustomValidity(invalid ? '使用できない文字が含まれています。' : '');
    submit.disabled = !ticket || !validReplyText(field.value);
  }
  function prepare() {
    if (!pinned || pinned.grantId !== access?.grantId || pending) return;
    ticket = null;
    preparedAt = Date.now();
    prepareId = window.crypto.randomUUID().replaceAll('-', '');
    refresh.hidden = true;
    note.textContent = '宛先を確認中…';
    clearTimeout(timer);
    timer = setTimeout(() => {
      note.textContent = '宛先を確認できませんでした。再確認してください。';
      refresh.hidden = false;
    }, 14000);
    update();
    send({
      type: 'reply.prepare',
      sessionId: pinned.sessionId,
      grantId: pinned.grantId,
      acceptsQueue: true,
      prepareId,
    });
  }
  function open(sessionId) {
    if (!access || sessionId !== access.sessionId || sheet.open) return;
    pinned = access;
    field.value = '';
    field.disabled = false;
    submit.textContent = '送信';
    el('reply-target').textContent = pinned.label + ' · ' + pinned.sessionId;
    sheet.showModal();
    field.focus();
    prepare();
  }
  function bind(button, sessionId) {
    button.dataset.replyTo = sessionId ?? '';
    button.hidden = !access || sessionId !== access.sessionId;
    button.onclick = () => open(sessionId);
  }
  function addButton(row, sessionId) {
    const b = document.createElement('button');
    b.className = 'chip reply';
    b.textContent = '返信';
    bind(b, sessionId);
    row.appendChild(b);
  }
  function change(next) {
    access = next;
    for (const b of document.querySelectorAll('[data-reply-to]')) {
      b.hidden = !access || b.dataset.replyTo !== access.sessionId;
    }
    if (!pinned || pinned.grantId === access?.grantId) return;
    el('reply-target').textContent = '';
    field.value = '';
    field.disabled = true;
    ticket = null;
    refresh.hidden = true;
    clearTimeout(timer);
    if (pending) uncertain();
    else note.textContent = '返信の許可が終了しました。';
    update();
  }
  function uncertain() {
    note.textContent = '送信結果が不明です。PC で確認してください。';
    refresh.textContent = '結果を確認';
    refresh.hidden = false;
  }
  function handle(msg) {
    switch (msg.type) {
      case 'reply.access':
        change(msg.access);
        break;
      case 'reply.ready':
        if (
          !pinned ||
          ticket ||
          pending ||
          msg.prepareId !== prepareId ||
          Boolean(pinned.queued) !== (msg.mode === 'queue') ||
          msg.grantId !== pinned.grantId ||
          msg.sessionId !== pinned.sessionId ||
          access?.grantId !== msg.grantId
        )
          return;
        clearTimeout(timer);
        refresh.hidden = true;
        // Start at the request, before the round trip. Never depend on PC/client clock agreement.
        deadline = preparedAt + Math.min(msg.validForMs ?? 90000, 90000) - 1000;
        if (deadline <= Date.now()) return expire();
        ticket = msg;
        timer = setTimeout(expire, deadline - Date.now());
        submit.textContent =
          msg.mode === 'queue'
            ? '順番待ちで送信'
            : msg.mode === 'steer'
              ? '実行中の指示に追加'
              : '送信';
        note.textContent =
          msg.mode === 'queue'
            ? 'Codex Desktop に送ります。15秒で届かなければ取り消しを試みますが、後から届く場合があります。'
            : msg.mode === 'steer'
              ? '進行中の作業に追加します。'
              : 'このセッションの続きとして送ります。';
        update();
        break;
      case 'reply.unavailable':
        if (
          !pinned ||
          ticket ||
          pending ||
          msg.grantId !== pinned.grantId ||
          msg.prepareId !== prepareId
        )
          return;
        clearTimeout(timer);
        ticket = null;
        note.textContent = '今は返信できません。PC の状態を確認してください。';
        refresh.hidden = false;
        update();
        break;
      case 'reply.result':
        if (!pending || msg.requestId !== pending) return;
        if (msg.outcome === 'pending') return;
        clearTimeout(timer);
        if (msg.outcome === 'unknown') {
          uncertain();
          return;
        }
        pending = null;
        refresh.textContent = '宛先を再確認';
        refresh.hidden = true;
        if (msg.outcome === 'accepted') {
          field.value = '';
          note.textContent = 'Codex がメッセージを受け付けました。';
        } else {
          note.textContent = '送信できませんでした。宛先をもう一度確認してください。';
          if (pinned?.grantId === access?.grantId) {
            field.disabled = false;
            refresh.hidden = false;
          }
        }
    }
  }
  function close() {
    pinned = ticket = pending = null;
    clearTimeout(timer);
    field.value = '';
    refresh.textContent = '宛先を再確認';
    sheet.close();
  }
  el('reply-close').onclick = close;
  sheet.oncancel = close;
  field.oninput = update;
  refresh.onclick = () => {
    if (pending) send({ type: 'reply.status', requestId: pending });
    else prepare();
  };
  submit.onclick = () => {
    if (!ticket || pending || !validReplyText(field.value) || ticket.grantId !== access?.grantId)
      return;
    clearTimeout(timer);
    if (Date.now() >= deadline) return expire();
    const { requestId, sessionId, grantId, mode } = ticket;
    ticket = null;
    pending = requestId;
    field.disabled = true;
    update();
    note.textContent = mode === 'queue' ? 'Codex Desktop の受信を確認中…' : '送信中…';
    timer = setTimeout(uncertain, mode === 'queue' ? 25000 : 14000);
    send({ type: 'reply.send', requestId, sessionId, grantId, mode, text: field.value });
  };
  return {
    caption: (sessionId) => bind(captionButton, sessionId),
    addButton,
    handle,
    snapshot(next) {
      change(next ?? null);
      if (pending) send({ type: 'reply.status', requestId: pending });
    },
    disconnect() {
      change(null);
      bind(captionButton, null);
      if (pending) uncertain();
    },
    revoke() {
      close();
      change(null);
    },
  };
}
