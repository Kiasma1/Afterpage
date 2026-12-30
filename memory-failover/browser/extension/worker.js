'use strict';
// No host permissions, externally_connectable, web page message bridge or network listener.
chrome.runtime.onMessage.addListener((req, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab ||
      !sender.url || !req || sender.tab.incognito) return false;
  const source = new URL(sender.url);
  const site = ({'https://chatgpt.com': 'chatgpt', 'https://gemini.google.com': 'gemini'})[source.origin];
  if (!site) return false;
  const tabId = sender.tab.id;
  if (req.action === 'badge') {
    chrome.action.setBadgeBackgroundColor({tabId, color: req.failed ? '#99400F' : '#096153'});
    chrome.action.setBadgeText({tabId, text: req.failed ? '!' : req.active ? 'ON' : ''});
    reply(true);
    return false;
  }
  if (req.action !== 'save' || ![req.project, req.prompt, req.reply].every(x => typeof x === 'string' && x.trim()))
    return false;
  const stable = site === 'chatgpt' ? /^(?:\/g\/[\w-]+)?\/c\/[\w-]+\/?$/ : /^\/(?:u\/\d+\/)?app\/[\w-]+\/?$/;
  if (!stable.test(source.pathname) || source.searchParams.has('temporary-chat') ||
      req.at !== source.href || req.at !== sender.tab.url) {
    reply({ok:false, error:'对话已更换或地址不明确，请重新打开扩展。'});
    return false;
  }
  if (req.prompt.length > 32000 || req.reply.length > 64000) {
    reply({ok:false, error:'超出问题 32,000 或回答 64,000 字符上限，本轮未保存。'});
    return false;
  }
  const record = {action: 'save', site, project: req.project,
                  prompt: req.prompt, reply: req.reply};
  // The message may have been queued during navigation. Do not pass the URL to the host.
  chrome.tabs.get(tabId)
    .then(tab => tab.url === req.at && !tab.incognito
      ? chrome.runtime.sendNativeMessage('local.memory_failover', record)
      : {ok:false, error:'对话已更换，未提交。'})
    .then(result => reply(result))
    .catch(() => reply({ok: false, error: '本机程序未连接，请检查注册和 Node.js 路径。'}));
  return true;
});
