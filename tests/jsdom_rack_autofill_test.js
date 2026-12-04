/**
 * 「下架/变更按序列号带出客户信息」（jsdom，提取 app.js 真实代码执行）：
 * 1. 下架请求输入序列号 -> 客户id / 客户名称 / 所在机房 自动同步（不用手填）
 * 2. 序列号在正式表里不存在 -> 清掉残留客户信息，并提示核对序列号
 * 3. 上架请求不覆盖用户手填的客户信息（新机器没有台账）
 * 4. 下架时客户id / 客户名称 / 所在机房 锁成只读；切回变更解锁
 */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const APP_DIR = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(APP_DIR, 'app/static/app.js'), 'utf8');
const template = fs.readFileSync(path.join(APP_DIR, 'app/templates/index.html'), 'utf8');

function extractBlock(header) {
  const s = src.indexOf(header);
  if (s < 0) throw new Error('marker not found: ' + header);
  const open = src.indexOf('{', s);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(s, i + 1);
    }
  }
  throw new Error('unbalanced block: ' + header);
}
function extractLine(text) {
  const s = src.indexOf(text);
  if (s < 0) throw new Error('line not found: ' + text);
  const e = src.indexOf('\n', s);
  return src.slice(s, e);
}
let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; return; }
  failures.push(name + (detail ? ' → ' + detail : ''));
}

const formHtml = template.match(/<form id="rackRequestForm"[\s\S]*?<\/form>/);
if (!formHtml) throw new Error('rackRequestForm not found in template');
const html = `<!doctype html><body>${formHtml[0]}</body>`;
const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'dangerously' });
const { window } = dom;
const form = window.document.querySelector('#rackRequestForm');

const code = [
  'const $ = s => document.querySelector(s);',
  'var toastMessages = [];',
  'var toast = (msg, isError) => toastMessages.push({ msg, isError: !!isError });',
  'var SERVERS = [',
  '  { 序列号: "SRV-1", 客户id: "8796773", 客户名称: "上海汇瑾资产管理有限公司", 所在机房: "王港机房" },',
  '  { 序列号: "SRV-2", 客户id: "00000001", 客户名称: "上海分公司自有", 所在机房: "数码通期货" }',
  '];',
  'var apiCalls = 0;',
  'var api = async (url) => { apiCalls++; return { records: SERVERS }; };',
  extractLine('let rackAutofillTimer'),
  extractLine('let rackAutofillMiss'),
  extractBlock('function syncRackOffFieldLocks('),
  extractBlock('async function autofillRackOffFields('),
  'window.__api = { autofillRackOffFields, syncRackOffFieldLocks, reset: () => { toastMessages.length = 0; apiCalls = 0; }, messages: () => toastMessages, calls: () => apiCalls };',
].join('\n');
window.eval(code);
const api = window.__api;

const setField = (name, value) => { form.elements[name].value = value; };
const field = name => form.elements[name].value;
const wait = () => new Promise(resolve => setTimeout(resolve, 0));

(async () => {
  // ===== T1: 下架输入序列号 -> 自动带出客户与机房 =====
  setField('请求类型', '下架');
  setField('序列号', 'SRV-1');
  await api.autofillRackOffFields();
  check('T1 自动带出客户id', field('客户id') === '8796773', field('客户id'));
  check('T1 自动带出客户名称', field('客户名称') === '上海汇瑾资产管理有限公司', field('客户名称'));
  check('T1 自动带出所在机房', field('所在机房') === '王港机房', field('所在机房'));

  // ===== T2: 换序列号 -> 跟着换；不存在的序列号 -> 清空并提示 =====
  api.reset();
  setField('序列号', 'SRV-2');
  await api.autofillRackOffFields();
  check('T2 换序列号后同步新客户', field('客户id') === '00000001' && field('所在机房') === '数码通期货',
    field('客户id') + '/' + field('所在机房'));
  setField('序列号', 'SRV-404');
  await api.autofillRackOffFields();
  check('T2 不存在的序列号清空残留客户', !field('客户id') && !field('客户名称') && !field('所在机房'),
    [field('客户id'), field('客户名称'), field('所在机房')].join('|'));
  check('T2 提示核对序列号', api.messages().some(m => m.isError && m.msg.includes('SRV-404')),
    JSON.stringify(api.messages()));
  api.reset();
  await api.autofillRackOffFields();
  check('T2 同一序列号不重复弹提示', api.messages().length === 0, JSON.stringify(api.messages()));

  // ===== T3: 上架不动用户手填的客户信息 =====
  setField('请求类型', '上架');
  setField('客户id', '63858245');
  setField('客户名称', '北京惠隆资本管理有限责任公司');
  setField('所在机房', '王港机房');
  api.reset();
  setField('序列号', 'SRV-1');
  await api.autofillRackOffFields();
  check('T3 上架不覆盖手填客户', field('客户id') === '63858245', field('客户id'));
  check('T3 上架不请求服务器表', api.calls() === 0, String(api.calls()));

  // ===== T4: 下架锁定客户/机房字段，切回变更解锁 =====
  setField('请求类型', '下架');
  api.syncRackOffFieldLocks();
  check('T4 下架客户字段只读',
    form.elements['客户id'].readOnly && form.elements['客户名称'].readOnly && form.elements['所在机房'].readOnly);
  setField('请求类型', '变更');
  api.syncRackOffFieldLocks();
  check('T4 变更客户字段可编辑',
    !form.elements['客户id'].readOnly && !form.elements['所在机房'].readOnly);

  // ===== T5: 下架清空序列号 -> 不把上架的客户留在表单里 =====
  setField('请求类型', '下架');
  setField('序列号', '');
  setField('客户id', '63858245');
  await api.autofillRackOffFields();
  check('T5 下架清空序列号时清掉客户信息', !field('客户id'), field('客户id'));

  // ===== T6: 序列号输入框关掉浏览器自动填充 =====
  // 否则会弹出以前填过的「待审批上架」序列号，看着像正式表里的机器
  const rackFormTag = template.match(/<form id="rackRequestForm"[^>]*>/);
  check('T6 请求表单关自动填充', !!rackFormTag && rackFormTag[0].includes('autocomplete="off"'),
    rackFormTag && rackFormTag[0]);
  const serialTag = template.match(/<input name="序列号"[^>]*>/);
  check('T6 序列号输入框关自动填充', !!serialTag && serialTag[0].includes('autocomplete="off"'),
    serialTag && serialTag[0]);

  await wait();
  console.log('RESULT: ' + passed + ' passed, ' + failures.length + ' failed');
  if (failures.length) {
    console.log(failures.map(f => '  FAIL ' + f).join('\n'));
    process.exitCode = 1;
  }
})();
