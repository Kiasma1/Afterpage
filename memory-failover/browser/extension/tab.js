(() => {
  'use strict';
  if (globalThis.__projectMemoryTab) return;
  globalThis.__projectMemoryTab = true; // isolated extension world
  const gpt = location.origin === 'https://chatgpt.com';
  if (!gpt && location.origin !== 'https://gemini.google.com') return;
  const stable = () => !new URL(location.href).searchParams.has('temporary-chat') &&
    (gpt ? /^(?:\/g\/[\w-]+)?\/c\/[\w-]+\/?$/.test(location.pathname)
    : /^\/(?:u\/\d+\/)?app\/[\w-]+\/?$/.test(location.pathname));
  let target = '', route = '', note = '', pending, timer, saving = false, lastSaved = '', generation = 0;
  const badge = async (failed = false) => {
    // Reloading an unpacked extension can invalidate the old tab synchronously.
    try { await chrome.runtime.sendMessage({action:'badge',active:!!target,failed}); }
    catch { /* No badge channel remains in an unloaded tab. */ }
  };
  const state = () => ({project:target,stable:stable(),note:note ||
    (!stable() ? '请先完成第一轮，取得固定对话地址后再开启双写。' : '')});
  const norm = v => v.replace(/\s+/g,' ').trim();
  // Gemini labels the visible query lines aria-hidden to avoid announcing them
  // twice. Only exempt the rendered lines, never the screen-reader duplicate.
  const ignored = 'details,[hidden],[aria-hidden=true]:not(user-query .query-text .query-text-line),.sr-only,.cdk-visually-hidden,' +
    'elicitations,.hide-from-message-actions,[data-testid*="reasoning" i],[data-testid*="thinking" i],' +
    '[data-test-id*="thought" i],[class*="thinking" i],[class*="thoughts" i],[class*="reasoning" i],model-thoughts,thinking-panel';
  const omit = ignored + ',script,style,button,[role=button],input,textarea,select,[contenteditable=true],copy-button';
  function visible(el) {
    return el && !el.closest(ignored)
      && el.getClientRects().length && getComputedStyle(el).visibility === 'visible';
  }
  const all = (root,s) => [...root.querySelectorAll(s)].filter(visible);
  // Read rendered message text only. Never use the content of a hidden subtree.
  function rendered(el) {
    if (!visible(el) || el.matches(omit)) return '';
    if (!el.querySelector(omit)) return el.innerText || '';
    let text = '';
    for (const child of el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) text += child.nodeValue;
      else if (child.nodeType === Node.ELEMENT_NODE) {
        const value = rendered(child);
        if (value) text += value + (getComputedStyle(child).display === 'inline' ? '' : '\n');
      }
    }
    return text;
  }
  const user = () => all(document, gpt ? '[data-message-author-role="user"],[data-user-message-bubble]' : 'user-query').at(-1);
  function question(u) {
    if (!u) return '';
    const body = u.querySelector(gpt ? '.whitespace-pre-wrap' : '.query-text');
    if (!gpt && body?.querySelector('.query-text-line'))
      return all(body,'.query-text-line').map(rendered).join('\n').trim();
    return rendered(body || u).trim();
  }
  function pair() {
    if (document.hidden || all(document,'[data-testid="stop-button"],[aria-label*="Stop generating"],[aria-label*="停止生成"],[data-is-streaming="true"],.result-streaming,.streaming-animation,.stop-response').length) return;
    const u = user();
    const a = all(document, gpt ? '[data-message-author-role="assistant"],[data-chatgpt-assistant-response][data-final-response]' : 'model-response').at(-1);
    if (!u || !a || !(u.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING)) return;
    const modern = gpt && a.matches('[data-chatgpt-assistant-response][data-final-response]');
    const complete = '[data-talvt-turn-state="complete"]';
    const turn = modern ? a.closest(complete) : gpt ? a.closest('article, [data-testid^="conversation-turn-"], [data-turn]') : a;
    if (!turn) return;
    if (modern && u.closest(complete) !== turn) return;
    // Require the response-level action bar, never a code block's copy button.
    const done = modern ? 'button[aria-label="复制"],button[aria-label="Copy"]' : gpt ? 'button[data-testid="copy-turn-action-button"]' :
      'copy-button,button[data-test-id="copy-button"],.copy-button,button[aria-label*="Copy"],button[aria-label*="复制"]';
    if (!all(turn, done).some(btn=>!btn.closest('pre,code,.markdown,message-content,[data-response-body]'))) return;
    const bodies = all(a, modern ? '[data-response-body] [data-dil-response]' : gpt ? '.markdown' :
      'message-content .markdown,.response-container-content .markdown,.model-response-text .markdown,.markdown-main-panel');
    const reply = bodies.filter((b,i) => !bodies.slice(0,i).some(parent=>parent.contains(b)))
      .map(rendered).filter(Boolean).join('\n\n').trim();
    const prompt = question(u);
    if (prompt && reply) return {prompt,reply};
  }
  function stop() {
    generation++;
    target = route = lastSaved = ''; pending = undefined; note = '已停止双写。';
    clearInterval(timer);
    document.removeEventListener('keydown', submit, true);
    document.removeEventListener('click', submit, true);
    window.navigation?.removeEventListener('navigate', navigate);
    window.removeEventListener('pagehide',stop);
    badge();
  }
  function navigate(e) {
    if (e.destination.url !== route) stop();
  }
  function submit(e) {
    if (!e.isTrusted || !target || location.href !== route) return;
    const boxes = all(document,gpt ? '#prompt-textarea,[data-composer-input] .ProseMirror[contenteditable="true"]' :
      'rich-textarea [role="textbox"][contenteditable="true"],.ql-editor[contenteditable="true"]');
    if (boxes.length !== 1) return;
    const box = boxes[0];
    if (e.type === 'keydown') {
      if (e.key!=='Enter' || e.shiftKey || e.isComposing || !box.contains(e.target)) return;
    } else if (!e.target.closest('[data-testid="send-button"],[data-test-id="send-button"],button.send-button,button[aria-label^="Send"],button[aria-label^="发送"]')) return;
    const prompt = norm(box.value || box.innerText || '');
    if (!prompt) return;
    pending = {prompt, old:user(), started:Date.now(), matched:false};
    note = '等待本轮回答完成。';
  }
  async function save(project,p) {
    if (saving || !project || !stable() || (target && (project !== target || route !== location.href))) return;
    if (!p) { note = '未检测到完整问答。请等回答结束，或从终端保存。'; return; }
    if (p.prompt.length > 32000 || p.reply.length > 64000) {
      note = '超出问题 32,000 或回答 64,000 字符上限，本轮未保存。'; badge(true); return;
    }
    const at = location.href, start = generation;
    const key = JSON.stringify([project,at,p]);
    if (key === lastSaved) { note = '这一轮已保存。'; return; }
    saving = true;
    try {
      const r = await chrome.runtime.sendMessage({action:'save',at,project,prompt:p.prompt,reply:p.reply});
      if (location.href !== at || generation !== start) return;
      if (!r?.ok) throw new Error(r?.error || '未确认本机保存状态。');
      const acknowledged = (r.primary || r.primaryQueued) && ['accepted','queued','completed'].includes(r.backup);
      if (acknowledged) lastSaved = key;
      note = 'ai-memory ' + (r.primary?'已写入':r.primaryQueued?'等待补写':'未确认') + '，Hindsight ' +
        ({accepted:'已接收',completed:'已完成',queued:'等待补写',failed:'失败'}[r.backup] || '未确认') + '。';
      badge(!acknowledged || !r.primary || r.backup === 'queued');
    } catch(e) {
      if (location.href === at && generation === start) { note = e.message; badge(true); }
    }
    finally { saving = false; }
  }
  async function tick() {
    if (!chrome.runtime?.id || location.href !== route) { stop(); return; }
    if (!pending || saving || document.hidden) return;
    if (Date.now() - pending.started > (pending.matched ? 900000 : 60000)) {
      pending = undefined; note = '未可靠识别这一轮，请检查后补存。'; badge(true); return;
    }
    const u = user();
    if (!u || u === pending.old || norm(question(u)) !== pending.prompt) return;
    pending.matched = true;
    const p = pair();
    if (!p) { pending.candidate = ''; return; }
    const current = JSON.stringify(p);
    if (pending.candidate !== current) {
      pending.candidate = current; pending.since = Date.now(); return;
    }
    if (Date.now() - pending.since < 4000) return;
    pending = undefined;
    await save(target,p);
  }
  chrome.runtime.onMessage.addListener((m,sender,respond) => {
    if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) return false;
    if (target && route !== location.href) stop();
    if (m.at !== location.href) {
      respond({project:'',changed:true,stable:false,note:'对话已更换，请重新打开扩展。'}); return false;
    }
    if (m.action === 'stop') stop();
    if (m.action === 'start' && !target && stable() && m.project) {
      generation++;
      route = location.href; target = m.project; note = '仅记录开启后新发送的问答。';
      document.addEventListener('keydown',submit,true);
      document.addEventListener('click',submit,true);
      window.navigation?.addEventListener('navigate',navigate);
      window.addEventListener('pagehide',stop);
      timer = setInterval(tick,1000);
      badge();
    }
    if (m.action === 'save') {
      save(m.project,pair()).then(() => respond(state())); return true;
    }
    respond(state());
    return false;
  });
})();
