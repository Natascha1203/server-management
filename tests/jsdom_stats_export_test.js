/**
 * 机柜统计：多值/正则筛选 + 勾选导出（jsdom 加载真实 index.html + app.js，fetch 走桩数据）。
 */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const APP_DIR = path.resolve(__dirname, '..');
const appJs = fs.readFileSync(path.join(APP_DIR, 'app/static/app.js'), 'utf8');
let html = fs.readFileSync(path.join(APP_DIR, 'app/templates/index.html'), 'utf8');

html = html
  .replace(/<link rel="stylesheet"[^>]*>/, '')
  .replace(/<script src="[^"]*app\.js"><\/script>/, '')
  .replace('{{ role|tojson }}', '"admin"')
  .replace('{{ app_user|tojson }}', JSON.stringify({ '用户id': 'admin', '身份': '管理人员' }))
  .replace('{{ capabilities|tojson }}', JSON.stringify(['manage_all', 'view_statistics']))
  .replace('{{ username[0]|upper }}', 'A')
  .replace('{{ username }}', 'admin')
  .replace('{{ role_name }}', '管理人员')
  .replace(/\{\{[^}]*\}\}/g, '');

function slot(number, status, servers) {
  return { slot: String(number), status, servers: servers || [], occupied_by: servers?.[0]?.['序列号'] || '' };
}

const STATS = {
  summary: { cabinet_count: 3, server_count: 2, client_count: 1 },
  rooms: [
    {
      name: '机房A', cabinet_count: 2, slot_total: 20, slot_occupied: 2,
      cabinets: [
        {
          room: '机房A', name: 'C1', rack_range: '1-10',
          slots: [slot(3, 'occupied', [{
            '序列号': 'SN-A1', '客户名称': '客户一', '品牌': 'Dell', '型号': 'R740',
            '所属机位': '3-3', '管理ip': '10.1.1.1', '用途分类': '服务器', '用途': '交易',
          }])],
        },
        { room: '机房A', name: 'C2', rack_range: '1-10', slots: [slot(5, 'free')] },
      ],
    },
    {
      name: '机房B', cabinet_count: 1, slot_total: 10, slot_occupied: 1,
      cabinets: [{
        room: '机房B', name: 'D9', rack_range: '1-50',
        slots: [slot(7, 'occupied', [{
          '序列号': 'SN-B1', '客户名称': '客户二', '品牌': 'HPE', '型号': 'DL380',
          '所属机位': '7-8', '管理ip': '10.2.2.2', '用途分类': '服务器', '用途': '行情',
        }])],
      }],
    },
  ],
};

const requests = [];
function fakeFetch(url, opt = {}) {
  const method = (opt.method || 'GET').toUpperCase();
  requests.push({ url: String(url), method, body: opt.body || '' });
  if (String(url) === '/api/statistics') {
    return Promise.resolve({ ok: true, json: () => Promise.resolve(STATS) });
  }
  if (String(url) === '/api/statistics/export') {
    return Promise.resolve({
      ok: true,
      headers: { get: () => 'attachment; filename="rack.xlsx"' },
      blob: () => Promise.resolve(new Blob(['xlsx'])),
    });
  }
  if (String(url).startsWith('/api/changes')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ changes: [] }) });
  if (String(url).startsWith('/api/trash')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ items: [] }) });
  return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
}

let passed = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { passed++; return; }
  failures.push(name + (detail ? ' → ' + detail : ''));
}

const dom = new JSDOM(html, {
  runScripts: 'dangerously',
  url: 'http://localhost/',
  beforeParse(window) {
    window.fetch = (url, opt) => fakeFetch(url, opt);
    window.alert = () => {};
    window.confirm = () => true;
    window.URL.createObjectURL = () => 'blob:test';
    window.URL.revokeObjectURL = () => {};
    window.HTMLAnchorElement.prototype.click = () => {};
  },
});
dom.window.eval(appJs);

const $ = s => dom.window.document.querySelector(s);
const $$ = s => [...dom.window.document.querySelectorAll(s)];
const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));

function pressEnter(input, value) {
  input.value = value;
  input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
}

async function main() {
  await tick();
  $$('.nav-item').find(b => b.dataset.page === 'statistics').onclick();
  await tick(60);

  // T1 页面控件
  check('T1 有四个多选输入', ['#sfRoom', '#sfCabinet', '#sfSerial', '#sfClient'].every(sel => !!$(sel)));
  check('T1 有正则开关', $$('.sf-regex').length === 4, String($$('.sf-regex').length));
  check('T1 有导出按钮', !!$('#sfExportSelected') && !!$('#sfExportVisible'));
  check('T1 初始渲染 3 个机柜', $$('#cabinetGrid .cabinet').length === 3, String($$('#cabinetGrid .cabinet').length));

  // T2 机房多选（两个机房取并集）
  pressEnter($('#sfRoom'), '机房A');
  await tick();
  pressEnter($('#sfRoom'), '机房B');
  await tick();
  check('T2 机房生成两个 chip', $$('#sfRoomChips .sf-chip').length === 2, String($$('#sfRoomChips .sf-chip').length));
  check('T2 多机房取并集仍显示 3 个机柜', $$('#cabinetGrid .cabinet').length === 3, String($$('#cabinetGrid .cabinet').length));

  // T3 机柜多选：C1 + C2
  pressEnter($('#sfCabinet'), 'C1');
  await tick();
  pressEnter($('#sfCabinet'), 'C2');
  await tick();
  check('T3 机柜多选命中 2 个机柜', $$('#cabinetGrid .cabinet').length === 2, String($$('#cabinetGrid .cabinet').length));
  check('T3 不包含未选机柜 D9', !$('#cabinetGrid').textContent.includes('D9'));

  // T4 正则：机房 /^机房[AB]$/ 命中两机房
  $('#sfReset').click();
  await tick();
  $('.sf-regex[data-sf-regex="room"]').click();
  await tick();
  pressEnter($('#sfRoom'), '^机房[AB]$');
  await tick();
  check('T4 正则模式激活样式', $('.sf-regex[data-sf-regex="room"]').classList.contains('active'));
  check('T4 正则匹配两个机房', $$('#cabinetGrid .cabinet').length === 3, String($$('#cabinetGrid .cabinet').length));
  check('T4 正则 chip 有标记', $('#sfRoomChips .sf-chip')?.classList.contains('regex'));

  // T4b 正则模式兼容通配符：C* 应等价 C.*（纯正则下 C* 会匹配一切）
  $('#sfReset').click();
  await tick();
  $('.sf-regex[data-sf-regex="cabinet"]').click();
  await tick();
  pressEnter($('#sfCabinet'), 'C*');
  await tick();
  check('T4b C* 按通配符命中 C1/C2', $$('#cabinetGrid .cabinet').length === 2, String($$('#cabinetGrid .cabinet').length));
  check('T4b C* 排除 D9', !$('#cabinetGrid').textContent.includes('D9'));
  check('T4b chip 提示通配符口径', ($('#sfCabinetChips .sf-chip')?.title || '').includes('C.*'), $('#sfCabinetChips .sf-chip')?.title);

  // ? 视为任意单字
  $('#sfReset').click();
  await tick();
  $('.sf-regex[data-sf-regex="cabinet"]').click();
  await tick();
  pressEnter($('#sfCabinet'), 'C?');
  await tick();
  check('T4b C? 视为任意单字', $$('#cabinetGrid .cabinet').length === 2, String($$('#cabinetGrid .cabinet').length));

  // 已写成 .* 的不重复转换
  $('#sfReset').click();
  await tick();
  $('.sf-regex[data-sf-regex="client"]').click();
  await tick();
  pressEnter($('#sfClient'), '.*客户二.*');
  await tick();
  check('T4b .* 不会被重复转换', $$('#cabinetGrid .cabinet').length === 1, String($$('#cabinetGrid .cabinet').length));

  // 明确正则语法仍走纯正则（字符类 + 锚点）
  pressEnter($('#sfClient'), '^客户[一二]$');
  await tick();
  check('T4b 明确正则语法仍生效', $$('#cabinetGrid .cabinet').length === 2, String($$('#cabinetGrid .cabinet').length));

  // 无效正则仍被拒绝
  pressEnter($('#sfClient'), '客户[');
  await tick();
  check('T4b 无效正则被拒绝', $$('#sfClientChips .sf-chip').length === 2, String($$('#sfClientChips .sf-chip').length));
  $('#sfReset').click();
  await tick();

  // T4c 不开正则也能用通配/正则语法；输入即筛
  const typeText = (input, value) => {
    input.value = value;
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  typeText($('#sfCabinet'), 'D.*');
  await tick();
  check('T4c 未开正则 D.* 直接命中 D9', $$('#cabinetGrid .cabinet').length === 1 && $('#cabinetGrid').textContent.includes('D9'), String($$('#cabinetGrid .cabinet').length));
  typeText($('#sfCabinet'), 'C*');
  await tick();
  check('T4c 未开正则 C* 命中 C1/C2', $$('#cabinetGrid .cabinet').length === 2, String($$('#cabinetGrid .cabinet').length));
  typeText($('#sfCabinet'), 'C1');
  await tick();
  check('T4c 普通文本仍是包含匹配', $$('#cabinetGrid .cabinet').length === 1, String($$('#cabinetGrid .cabinet').length));
  pressEnter($('#sfCabinet'), 'C1');
  await tick();
  check('T4c 回车提交后结果不变', $$('#cabinetGrid .cabinet').length === 1, String($$('#cabinetGrid .cabinet').length));
  check('T4c 提交后生成 chip', $$('#sfCabinetChips .sf-chip').length === 1, String($$('#sfCabinetChips .sf-chip').length));
  $('#sfReset').click();
  await tick();
  typeText($('#sfCabinet'), 'Q.*');
  await tick();
  check('T4c 无命中时回显模式口径', ($('#cabinetGrid .empty-hint')?.textContent || '').includes('Q.*'), $('#cabinetGrid').textContent.trim());
  $('#sfReset').click();
  await tick();

  // T5 勾选单个机柜导出
  const pick = $('#cabinetGrid [data-stats-pick]');
  pick.checked = true;
  pick.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  await tick();
  check('T5 选中计数变为 1', $('#sfSelectedInfo').textContent.includes('已选 1'), $('#sfSelectedInfo').textContent);
  $('#sfExportSelected').click();
  await tick(60);
  const exportReq = requests.find(r => r.url === '/api/statistics/export');
  check('T5 调用导出接口', !!exportReq, requests.map(r => r.method + ' ' + r.url).join(' | '));
  const exported = exportReq ? JSON.parse(exportReq.body).cabinets : [];
  check('T5 导出选中机柜一项', exported.length === 1, JSON.stringify(exported));
  check('T5 导出内容为勾选机柜', exported[0]?.room === '机房A' && exported[0]?.name === 'C1', JSON.stringify(exported));

  // T6 导出当前筛选结果（清空选择后用筛选结果）
  $('#sfClearSelected').click();
  await tick();
  check('T6 清空选择后计数归零', $('#sfSelectedInfo').textContent.includes('已选 0'), $('#sfSelectedInfo').textContent);
  $('#sfExportVisible').click();
  await tick(60);
  const visibleReq = requests.filter(r => r.url === '/api/statistics/export').pop();
  const visible = visibleReq ? JSON.parse(visibleReq.body).cabinets : [];
  check('T6 导出筛选结果覆盖 3 个机柜', visible.length === 3, JSON.stringify(visible));

  // T7 重置后回到普通匹配
  $('#sfReset').click();
  await tick();
  check('T7 重置清空 chips', $$('#sfRoomChips .sf-chip').length === 0);
  check('T7 重置关闭正则', !$('.sf-regex[data-sf-regex="room"]').classList.contains('active'));

  console.log('RESULT: ' + passed + ' passed, ' + failures.length + ' failed');
  if (failures.length) {
    console.log(failures.map(f => '  FAIL ' + f).join('\n'));
    process.exitCode = 1;
  }
}

main().catch(err => {
  console.log('RESULT: 0 passed, 1 failed');
  console.log('  FAIL 运行异常 → ' + (err && err.stack || err));
  process.exitCode = 1;
});
