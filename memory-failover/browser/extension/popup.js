'use strict';
const $ = id => document.getElementById(id);
const projects = $('projects'), result = $('result'), text = $('text');
let tab, page, status, busy = false, available = false;
const host = msg => chrome.runtime.sendNativeMessage('local.memory_failover', msg);
async function send(action, project) {
  const current = await chrome.tabs.sendMessage(tab.id, {action, project, at:tab.url}, {documentId:page});
  if (!current || current.changed) {
    status = undefined;
    text.value = '';
    throw new Error('对话已更换，请重新打开扩展。');
  }
  return current;
}
function controls() {
  const ready = !busy && available && projects.value && status;
  projects.disabled = busy || !available || !!status?.project;
  $('read').disabled = !ready;
  $('copy').disabled = busy || !text.value;
  $('start').disabled = !ready || !status.stable || !!status.project;
  $('stop').disabled = busy || !status?.project;
  $('save').disabled = !ready || !status.stable;
  $('state').textContent = status?.project ? '已开启双写' : '未开启';
}
function clearText() { text.value = ''; result.textContent = ''; controls(); }
async function read() {
  text.value = '';
  status = await send('status');
  const response = await host({action:'read', project:projects.value});
  status = await send('status');
  if (!response.ok) throw new Error(response.error || '读取失败');
  text.value = response.text || '';
  result.textContent = text.value ? '来自 ' + response.source + '，请核实交接内容。' : '没有可显示的交接。';
}
async function run(task) {
  if (busy) return;
  busy = true;
  controls();
  try { await task(); }
  catch (e) { result.textContent = '操作未完成。' + e.message; }
  finally { busy = false; controls(); }
}
projects.onchange = clearText;
$('copy').onclick = () => run(async () => {
  status = await send('status');
  try { await navigator.clipboard.writeText(text.value); result.textContent = '已复制，请在网页中检查后再发送。'; }
  catch { text.select(); result.textContent = '请按 Ctrl+C 复制。'; }
});
$('read').onclick = () => run(read);
$('start').onclick = () => run(async () => {
  status = await send('start', projects.value);
  if (!status?.project) throw new Error(status?.note || '请重新打开当前对话。');
  result.textContent = status.note;
});
for (const action of ['stop','save']) {
  $(action).onclick = () => run(async () => {
    status = await send(action, projects.value);
    result.textContent = status?.note || '';
  });
}
run(async () => {
  [tab] = await chrome.tabs.query({active:true,currentWindow:true});
  if (tab.incognito || !/^https:\/\/(?:chatgpt\.com|gemini\.google\.com)\//.test(tab.url || ''))
    throw new Error('请在普通窗口的 ChatGPT 或 Gemini 对话中使用。');
  [ { documentId:page } ] = await chrome.scripting.executeScript({target:{tabId:tab.id},files:['tab.js']});
  status = await send('status');
  result.textContent = status.note;
  let response;
  try { response = await host({action:'projects'}); }
  catch { throw new Error('未找到本机程序，请按说明注册。'); }
  if (!response.ok || !response.projects?.length) throw new Error(response.error || '请先配置本机项目。');
  for (const id of response.projects) {
    const name = response.labels?.[id];
    projects.add(new Option(typeof name === 'string' && name && name !== id ? name + ' · ' + id : id, id));
  }
  available = true;
  if (status.project) projects.value = status.project;
});
