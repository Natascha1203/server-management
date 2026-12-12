const APP_CAPABILITIES = window.APP_CAPABILITIES || [];
const APP_USER = window.APP_USER || {};
const SERVER_APPROVAL_HEADERS = ['序列号', '品牌', '型号', 'CPU型号', '网卡', '服务器成本(万)', '归属单位', '用途分类', '用途', '防火墙白名单', '资源申请编号', '是否液冷', '客户id', '客户名称', '所在机房', '所属机柜', '所属机位', '管理ip', '交易ip', '带外ip', '管理密码', '带外密码', '上架时间', '接入行情', '接入柜台', '备注'];
const RACK_REVIEW_FILTER_FIELDS = ['序列号', '客户id', '客户名称', '所在机房'];
// 回收站快照的筛选字段 = 服务器表全部列 + 删除元信息；与正式表/上下架请求一样按字段多选、条件「与」匹配
const TRASH_EXTRA_FILTER_FIELDS = ['删除原因', '删除人', '删除时间'];
// 不选字段直接搜：把整行快照（含删除元信息）拼起来匹配，省得先猜该搜哪一列
const TRASH_ALL_FIELDS = '全部字段';
const state = { entity: 'cabinets', records: [], meta: null, editing: null, pendingEditing: null, rackEditing: null, rackRequestStatus: 'pending', status: 'pending', reviewMode: 'allocation', stats: null, filters: [], sorts: [], reviewFilters: [], rackRequestFilters: [], changes: [], rackRequests: [], rackApprovalOptions: { rooms: [] }, rackSlotPick: {}, rackRequestExpanded: [], rackReviewExpanded: [], systemUsers: [], customerOptions: [], fieldOptions: {}, fieldOptionsAdmin: null, attachmentMap: {}, attachmentCounts: {}, attachmentModalSerial: '', trash: [], trashFilters: [], trashQuick: '', trashExpanded: [], trashCanManage: true, trashCanEdit: true, snapshots: [], statsFilters: { room: [], cabinet: [], serial: [], client: [] }, statsRegex: { room: false, cabinet: false, serial: false, client: false }, statsSelected: [], statsVisible: [] };
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

function hasCapability(name) {
  return name === 'view_maintenance' || APP_CAPABILITIES.includes(name) || APP_CAPABILITIES.includes('manage_all');
}

function isAdmin() {
  return APP_USER && APP_USER['身份'] === '管理人员';
}

function toast(msg, error = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = 'toast show' + (error ? ' error' : '');
  setTimeout(() => el.className = 'toast', 3200);
}

async function api(url, opt = {}) {
  const r = await fetch(url, opt);
  let data = {};
  try { data = await r.json(); } catch {}
  if (!r.ok) {
    const err = new Error(data.error || '请求失败');
    err.data = data;
    throw err;
  }
  return data;
}

function formatImportErrorDetails(details) {
  return details.map(item => {
    const messages = Array.isArray(item.errors) ? item.errors : [item.error].filter(Boolean);
    return `第 ${item.row} 行：${messages.join('；')}`;
  }).join('\n');
}

function esc(v) {
  return String(v ?? '').replace(/[&<>'"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
}

async function loadCustomerOptions(force = false) {
  if (!force && state.customerOptions.length) return state.customerOptions;
  const data = await api('/api/customer-options');
  state.customerOptions = data.customers || [];
  renderCustomerDatalists();
  return state.customerOptions;
}

function renderCustomerDatalists() {
  const idOptions = state.customerOptions.map(item => `<option value="${esc(item['客户id'])}">${esc(item['客户名称'])}</option>`).join('');
  const nameOptions = state.customerOptions.map(item => `<option value="${esc(item['客户名称'])}">${esc(item['客户id'])}</option>`).join('');
  $$('datalist[data-customer-id-options]').forEach(list => list.innerHTML = idOptions);
  $$('datalist[data-customer-name-options]').forEach(list => list.innerHTML = nameOptions);
}

function customerInput(field, value = '', extra = '') {
  const listId = field === '客户id' ? 'customerIdOptions' : 'customerNameOptions';
  const marker = field === '客户id' ? 'data-customer-id' : 'data-customer-name';
  return `<input name="${esc(field)}" value="${esc(value || '')}" list="${listId}" ${marker} ${extra}>`;
}

// 长文本字段：在编辑/审批表单中渲染为可调整大小的多行编辑框（textarea）
const MULTILINE_FIELDS = ['防火墙白名单', '备注'];
// 日期字段：渲染为 <input type="date">，取值统一为 YYYY-MM-DD
const DATE_FIELDS = ['上架时间'];

function isMultilineField(field) {
  return MULTILINE_FIELDS.includes(field);
}

function isDateField(field) {
  return DATE_FIELDS.includes(field);
}

// date 控件的 value 只能是 YYYY-MM-DD，历史数据可能是 2026/9/1 之类，这里先归一
function toDateInputValue(value) {
  const text = String(value ?? '').trim();
  const match = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (!match) {
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
  }
  return `${match[1]}-${match[2].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
}

// 统一字段控件：多行字段 -> textarea（可拖拽调整大小），日期字段 -> date，
// 多值标签字段 -> 标签多选，其余 -> 单行 input
function textFieldInput(field, value = '', extra = '') {
  const text = value ?? '';
  if (isTagField(field)) {
    return tagFieldHtml(field, text, String(extra).includes('readonly'));
  }
  if (isMultilineField(field)) {
    return `<textarea name="${esc(field)}" rows="4"${extra}>${esc(text)}</textarea>`;
  }
  if (isDateField(field)) {
    return `<input type="date" name="${esc(field)}" value="${esc(toDateInputValue(text))}"${extra}>`;
  }
  return `<input name="${esc(field)}" value="${esc(text)}"${extra}>`;
}

// 多行字段的 label 需独占整行，避免编辑框被网格压窄
function fieldLabelClass(field) {
  return isMultilineField(field) ? ' class="multiline"' : '';
}

/* ==== 多值标签字段（接入行情 / 接入柜台）====
   存库仍是 "A, B" 文本，保证 Excel 可读、导入导出、审批 new_data 都不用改；
   控件只是把它拆成可勾选的标签块，候选池由管理人员在设置页维护。 */
const TAG_FIELDS = ['用途分类', '接入行情', '接入柜台'];
const TAG_SPLIT_RE = /[,，、;；\r\n]+/;

function isTagField(field) {
  return TAG_FIELDS.includes(field);
}

function uniqueTags(list) {
  const out = [];
  (list || []).forEach(item => {
    const tag = String(item ?? '').trim();
    if (tag && !out.includes(tag)) out.push(tag);
  });
  return out;
}

function splitTags(value) {
  if (Array.isArray(value)) return uniqueTags(value);
  return uniqueTags(String(value ?? '').split(TAG_SPLIT_RE));
}

function joinTags(tags) {
  return uniqueTags(tags).join(', ');
}

function tagChipHtml(tag, removable) {
  const close = removable ? `<button type="button" class="tag-x" data-tag-remove="${esc(tag)}" aria-label="移除 ${esc(tag)}">×</button>` : '';
  return `<span class="tag-chip">${esc(tag)}${close}</span>`;
}

function tagFieldHtml(field, value, readonly) {
  const tags = splitTags(value);
  return `<div class="tag-field${readonly ? ' readonly' : ''}" data-tag-field="${esc(field)}">` +
    `<div class="tag-list">${tags.map(tag => tagChipHtml(tag, !readonly)).join('')}</div>` +
    `<input class="tag-input" type="text" placeholder="${readonly ? '' : '点击选择标签，可搜索'}" autocomplete="off"${readonly ? ' readonly' : ''}>` +
    '<div class="tag-menu" hidden></div>' +
    `<input type="hidden" name="${esc(field)}" value="${esc(tags.join(', '))}">` +
    '</div>';
}

function tagsOf(box) {
  const hidden = box ? box.querySelector('input[type=hidden]') : null;
  return splitTags(hidden ? hidden.value : '');
}

function setTags(box, tags) {
  if (!box) return;
  const list = uniqueTags(tags);
  const hidden = box.querySelector('input[type=hidden]');
  if (hidden) hidden.value = list.join(', ');
  const holder = box.querySelector('.tag-list');
  if (holder) holder.innerHTML = list.map(tag => tagChipHtml(tag, !box.classList.contains('readonly'))).join('');
}

// 候选 = 池里的标签 + 当前列表里已用到的（含池外历史值）
function tagCandidates(box) {
  const field = box.dataset.tagField;
  const pool = state.fieldOptions[field] || [];
  const used = [];
  (state.records || []).forEach(row => splitTags(row[field]).forEach(tag => used.push(tag)));
  return uniqueTags([...pool, ...used, ...tagsOf(box)]);
}

function renderTagMenu(box) {
  const menu = box ? box.querySelector('.tag-menu') : null;
  const input = box ? box.querySelector('.tag-input') : null;
  if (!menu || !input) return;
  const query = input.value.trim();
  const current = tagsOf(box);
  const all = tagCandidates(box);
  const matches = all.filter(tag => !current.includes(tag) && comboMatch(tag, query));
  const duplicate = all.some(tag => tag.toLowerCase() === query.toLowerCase());
  const canCreate = isAdmin() && !!query && !duplicate;
  let html = matches.map(tag => `<button type="button" class="tag-option" data-tag-value="${esc(tag)}">${esc(tag)}</button>`).join('');
  if (canCreate) html += `<button type="button" class="tag-option tag-create" data-tag-create="${esc(query)}">＋ 新建标签「${esc(query)}」</button>`;
  if (!matches.length && !canCreate) {
    const hint = query ? (isAdmin() ? '无匹配标签，回车可新建' : '无匹配标签，请联系管理人员在设置页添加') : '暂无可选标签';
    html += `<div class="tag-empty">${hint}</div>`;
  }
  menu.innerHTML = html;
  menu.hidden = false;
  box.classList.add('open');
}

function openTagMenu(box) {
  if (!box || box.classList.contains('readonly')) return;
  closeTagMenus(box);
  renderTagMenu(box);
}

function closeTagMenu(box) {
  if (!box) return;
  const menu = box.querySelector('.tag-menu');
  if (menu) menu.hidden = true;
  box.classList.remove('open');
}

function closeTagMenus(keep) {
  $$('[data-tag-field]').forEach(box => { if (box !== keep) closeTagMenu(box); });
}

function addTag(box, value) {
  if (!box || !value) return;
  const tags = tagsOf(box);
  if (tags.includes(value)) return;
  setTags(box, [...tags, value]);
  const input = box.querySelector('.tag-input');
  if (input) input.value = '';
  renderTagMenu(box);
}

async function createAndAddTag(box, value) {
  const field = box.dataset.tagField;
  try {
    const d = await api('/api/field-options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entity: 'servers', field, value }),
    });
    if (!state.fieldOptions[field]) state.fieldOptions[field] = [];
    if (!state.fieldOptions[field].includes(d.value)) state.fieldOptions[field].push(d.value);
    addTag(box, d.value);
    toast(d.message);
  } catch (e) {
    toast(e.message, true);
  }
}

function bindTagFields() {
  document.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const removeBtn = target.closest('[data-tag-remove]');
    if (removeBtn) {
      const box = removeBtn.closest('[data-tag-field]');
      const tag = removeBtn.dataset.tagRemove;
      setTags(box, tagsOf(box).filter(item => item !== tag));
      renderTagMenu(box);
      return;
    }
    const option = target.closest('.tag-option');
    if (option) {
      event.preventDefault();
      const box = option.closest('[data-tag-field]');
      if (option.dataset.tagCreate) createAndAddTag(box, option.dataset.tagCreate);
      else addTag(box, option.dataset.tagValue);
      return;
    }
    const input = target.closest('.tag-input');
    if (input) {
      openTagMenu(input.closest('[data-tag-field]'));
      return;
    }
    if (!target.closest('[data-tag-field]')) closeTagMenus();
  });

  document.addEventListener('focusin', event => {
    const input = event.target instanceof Element ? event.target.closest('.tag-input') : null;
    if (input) openTagMenu(input.closest('[data-tag-field]'));
  });

  document.addEventListener('input', event => {
    const input = event.target instanceof Element ? event.target.closest('.tag-input') : null;
    if (input) renderTagMenu(input.closest('[data-tag-field]'));
  });

  document.addEventListener('keydown', event => {
    const input = event.target instanceof Element ? event.target.closest('.tag-input') : null;
    if (!input) return;
    const box = input.closest('[data-tag-field]');
    if (event.key === 'Escape') {
      closeTagMenu(box);
      input.blur();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const first = box.querySelector('.tag-option');
      const query = input.value.trim();
      if (first && first.dataset.tagValue) addTag(box, first.dataset.tagValue);
      else if (first && first.dataset.tagCreate) createAndAddTag(box, first.dataset.tagCreate);
      else if (query && isAdmin()) createAndAddTag(box, query);
      return;
    }
    if (event.key === 'Backspace' && !input.value) {
      const tags = tagsOf(box);
      if (tags.length) setTags(box, tags.slice(0, -1));
    }
  });
}

async function loadFieldOptions() {
  try {
    const d = await api('/api/field-options?entity=servers');
    state.fieldOptions = {};
    Object.entries(d.options || {}).forEach(([field, items]) => {
      state.fieldOptions[field] = (items || []).map(item => item.value);
    });
    state.fieldOptionsAdmin = d;
  } catch (e) {
    // 标签池读不到不阻塞主流程：控件会退化成「只显示已有值」
  }
}

function bindCustomerInputs(root = document) {
  const idInput = root.querySelector('[data-customer-id]');
  const nameInput = root.querySelector('[data-customer-name]');
  if (!idInput || !nameInput) return;
  const syncById = () => {
    const item = state.customerOptions.find(row => row['客户id'] === idInput.value.trim());
    if (item) nameInput.value = item['客户名称'] || '';
  };
  const syncByName = () => {
    const item = state.customerOptions.find(row => row['客户名称'] === nameInput.value.trim());
    if (item) idInput.value = item['客户id'] || '';
  };
  idInput.onchange = syncById;
  idInput.oninput = syncById;
  nameInput.onchange = syncByName;
  nameInput.oninput = syncByName;
  syncById();
  // 「自动同步负责人」按钮：按当前客户从客户表负责人列填充服务器负责人字段
  const syncOwnerBtn = root.querySelector('#syncOwnerBtn');
  const ownerInput = root.querySelector('input[name="负责人"]');
  if (syncOwnerBtn && ownerInput) {
    syncOwnerBtn.onclick = async () => {
      const id = idInput.value.trim();
      const name = nameInput.value.trim();
      if (!id && !name) {
        toast('请先选择客户', true);
        return;
      }
      // 强制重新拉取客户表最新数据（负责人可能刚在 xlsx 里改过）
      try {
        await loadCustomerOptions(true);
      } catch (e) {
        toast(e.message, true);
        return;
      }
      const item = state.customerOptions.find(row => row['客户id'] === id || row['客户名称'] === name);
      if (!item) {
        toast('未找到匹配客户', true);
        return;
      }
      ownerInput.value = item['负责人'] || '';
      toast(item['负责人'] ? '已同步负责人' : '该客户负责人为空');
    };
  }
}

function isRackReviewMode() {
  return state.reviewMode === 'allocation' || state.reviewMode === 'implementation';
}

function updateReviewControls() {
  const isRack = isRackReviewMode();
  if (isRack) state.status = 'pending';
  $$('.review-filters .filter').forEach(button => {
    button.style.display = isRack && button.dataset.status !== 'pending' ? 'none' : '';
    button.classList.toggle('active', button.dataset.status === state.status);
  });
  const searchPanel = $('#reviewSearchPanel');
  if (searchPanel) searchPanel.style.display = isRack && state.status === 'pending' ? 'flex' : 'none';
  const pendingButton = $('.review-filters .filter[data-status="pending"]');
  if (pendingButton) pendingButton.textContent = isRack ? '待处理' : '待审核';
  renderReviewFilters();
}

function openPage(b) {
  const p = b.dataset.page;
  $$('.nav-item').forEach(x => x.classList.toggle('active', x === b || (p === 'review' && x.dataset.page === 'review')));
  $$('.nav-sub-item').forEach(x => x.classList.toggle('active', x === b));
  $$('.page').forEach(x => x.classList.toggle('active', x.id === p));
  $('#pageTitle').textContent = { maintenance: '信息维护', review: '审核管理', statistics: '机柜统计', rackRequests: '上下架请求', trash: '回收站', settings: '设置' }[p];
  if (p === 'review') {
    if (b.dataset.navReviewMode) {
      if (state.reviewMode !== b.dataset.navReviewMode) {
        state.reviewFilters = [];
        state.rackReviewExpanded = [];
      }
      state.reviewMode = b.dataset.navReviewMode;
    }
    state.status = 'pending';
    updateReviewControls();
    loadChanges();
  }
  if (p === 'statistics') loadStats();
  if (p === 'rackRequests') loadRackRequests();
  if (p === 'trash') loadTrash();
  if (p === 'settings') {
    loadSettings();
    loadSystemUsers();
    loadFieldOptions().then(renderFieldOptionsAdmin);
  }
}

$$('.nav-item,.nav-sub-item').forEach(b => b.onclick = () => openPage(b));

$$('.entity-tab').forEach(b => b.onclick = () => {
  $$('.entity-tab').forEach(x => x.classList.toggle('active', x === b));
  state.entity = b.dataset.entity;
  loadEntity();
});

function applyCapabilityVisibility() {
  $$('.nav-item[data-capability]').forEach(item => {
    item.style.display = hasCapability(item.dataset.capability) ? '' : 'none';
  });
  $$('.nav-sub-item[data-capability]').forEach(item => {
    item.style.display = hasCapability(item.dataset.capability) ? '' : 'none';
  });
  if (APP_USER['身份'] === '机房人员') {
    $$('.entity-tab[data-entity="customers"]').forEach(item => item.style.display = 'none');
  }
  if (APP_USER['身份'] === '业务人员') {
    $$('.entity-tab[data-entity="cabinets"]').forEach(item => item.style.display = 'none');
    state.entity = 'customers';
    const customerTab = $('.entity-tab[data-entity="customers"]');
    if (customerTab) {
      $$('.entity-tab').forEach(x => x.classList.toggle('active', x === customerTab));
    }
  }
}

async function loadEntity() {
  const d = await api(`/api/${state.entity}`);
  state.records = d.records;
  state.meta = d.meta;
  state.filters = [];
  state.sorts = [];
  $('#downloadXlsxTemplateBtn').href = `/api/${state.entity}/template?format=xlsx`;
  $('#downloadCsvTemplateBtn').href = `/api/${state.entity}/template?format=csv`;
  $('#tableName').textContent = d.meta.label + '信息';
  if (state.entity === 'servers') await loadAttachmentCounts();
  renderFilters();
  renderSorts();
  renderTable();
}

// 多值标签字段在表格里渲染成一串小标签，其余字段保持纯文本
function cellTextHtml(field, value) {
  if (!isTagField(field)) return esc(value);
  const tags = splitTags(value);
  return tags.length ? `<span class="cell-tags">${tags.map(tag => `<span class="tag">${esc(tag)}</span>`).join('')}</span>` : '';
}

function renderTable() {
  const rows = state.records;
  const cols = state.meta.headers;
  $('#recordCount').textContent = `${rows.length} 条记录`;
  $('#dataHead').innerHTML = '<tr><th class="select-col"><input id="selectAllRows" type="checkbox" title="全选"></th><th>在途状态</th><th>操作</th>' + cols.map(h => `<th>${esc(h)}</th>`).join('') + '</tr>';
  $('#dataBody').innerHTML = rows.length ? rows.map((r, index) => {
    const pending = Boolean(r._pending_operation);
    const rowClass = r._pending_operation === '删除' ? ' class="pending-delete"' : '';
    const disabled = pending ? ' disabled' : '';
    const encoded = encodeURIComponent(JSON.stringify(stripPendingFields(r)));
    const editPending = pending && r._pending_operation !== '删除' ? `<button class="mini" onclick="openPendingEdit(${index})">编辑待审批</button>` : '';
    const pendingAction = pending ? `<button class="mini" onclick="showPendingChange(${index})">查看待审批</button>${editPending}<button class="mini delete" onclick="withdrawPendingChange(${index})">撤回</button>` : '';
    const attachAction = state.entity === 'servers' ? attachmentButton(r) : '';
    return `<tr${rowClass}><td class="select-col"><input class="row-select" type="checkbox" data-index="${index}" title="选择"${disabled}></td><td>${pendingStatus(r)}</td><td><div class="row-actions">${pendingAction}<button class="mini" onclick="openEdit('${encoded}')"${disabled}>修改</button><button class="mini delete" onclick="removeRow('${encoded}')"${disabled}>删除</button>${attachAction}</div></td>${cols.map(h => `<td class="cell-text${isTagField(h) ? ' cell-tags-cell' : ''}">${cellTextHtml(h, r[h])}</td>`).join('')}</tr>`;
  }).join('') : '<tr><td class="empty" colspan="99">暂无正式数据</td></tr>';
  $('#selectAllRows').onchange = e => {
    $$('.row-select:not(:disabled)').forEach(input => input.checked = e.target.checked);
    updateRowSelection();
  };
  $$('.row-select').forEach(input => input.onchange = updateRowSelection);
  updateRowSelection();
  bindCellTooltips();
  renderFreezeControl();
  applyFrozenColumns();
}

let cellTooltipTimer = null;

function ensureCellTooltip() {
  let tip = document.getElementById('cellTooltip');
  if (!tip) {
    tip = document.createElement('div');
    tip.id = 'cellTooltip';
    tip.className = 'cell-tooltip';
    document.body.appendChild(tip);
    tip.onmouseenter = () => clearTimeout(cellTooltipTimer);
    tip.onmouseleave = scheduleCellTooltipHide;
    document.addEventListener('keydown', e => { if (e.key === 'Escape') tip.classList.remove('show'); });
    document.addEventListener('mousedown', e => {
      if (tip.classList.contains('show') && !tip.contains(e.target)) tip.classList.remove('show');
    });
  }
  return tip;
}

function selectionInTooltip(tip) {
  const sel = window.getSelection();
  return Boolean(sel && sel.rangeCount && !sel.isCollapsed && tip.contains(sel.anchorNode) && tip.contains(sel.focusNode));
}

function scheduleCellTooltipHide() {
  clearTimeout(cellTooltipTimer);
  cellTooltipTimer = setTimeout(() => {
    const tip = document.getElementById('cellTooltip');
    if (!tip || !tip.classList.contains('show')) return;
    if (tip.matches(':hover') || selectionInTooltip(tip)) return;  // 正在悬停或已选中文本时不收起，便于复制
    tip.classList.remove('show');
  }, 220);
}

function showCopyTooltip(anchor, text) {
  clearTimeout(cellTooltipTimer);
  const tip = ensureCellTooltip();
  tip.textContent = text;
  tip.classList.add('show');
  const rect = anchor.getBoundingClientRect();
  const width = tip.offsetWidth, height = tip.offsetHeight;
  let left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 12));
  let top = rect.bottom + 6;
  if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 6);
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}

function bindCellTooltips() {
  $$('#dataBody td.cell-text').forEach(td => {
    td.onmouseenter = () => {
      if (td.scrollWidth <= td.clientWidth + 1) return;  // 未被截断的单元格不弹
      showCopyTooltip(td, td.textContent);
    };
    td.onmouseleave = scheduleCellTooltipHide;
  });
}

// ---------- 冻结列 ----------
const FREEZE_STORAGE_KEY = 'sm_freeze_cols';

function totalColumnCount() {
  // 选择框 + 在途状态 + 操作 + 数据列
  return 3 + (state.meta ? state.meta.headers.length : 0);
}

function getFreezeCols() {
  const raw = parseInt(localStorage.getItem(FREEZE_STORAGE_KEY) || '0', 10);
  if (Number.isNaN(raw) || raw < 0) return 0;
  return Math.min(raw, totalColumnCount());
}

function setFreezeCols(n) {
  localStorage.setItem(FREEZE_STORAGE_KEY, String(n));
}

function renderFreezeControl() {
  const sel = $('#freezeColsSelect');
  if (!sel) return;
  const total = totalColumnCount();
  const current = getFreezeCols();
  let options = '<option value="0">不冻结</option>';
  for (let n = 1; n <= total; n++) {
    options += `<option value="${n}"${n === current ? ' selected' : ''}>前 ${n} 列</option>`;
  }
  sel.innerHTML = options;
  sel.value = String(current);
  sel.onchange = () => {
    setFreezeCols(parseInt(sel.value, 10) || 0);
    applyFrozenColumns();
  };
}

function applyFrozenColumns() {
  const table = $('#dataBody');
  if (!table || !state.meta) return;
  const freezeCount = getFreezeCols();
  const headCells = $$('#dataHead th');
  const bodyRows = $$('#dataBody tr');
  const dataRows = bodyRows.filter(tr => !tr.classList.contains('empty-row') && !tr.querySelector('.empty'));

  // 清除旧的冻结标记
  $$('#dataHead th.freeze-col, #dataBody td.freeze-col').forEach(el => {
    el.classList.remove('freeze-col', 'freeze-last');
    el.style.left = '';
  });

  if (freezeCount <= 0) return;

  // 测量表头各列实际宽度（表头与表体同宽）
  const widths = headCells.map(th => th.getBoundingClientRect().width);

  // 累计偏移：第 i 列（0-based）的 left = 前 i 列宽度之和
  const offsets = [];
  let acc = 0;
  for (let i = 0; i < headCells.length; i++) {
    offsets[i] = acc;
    acc += widths[i];
  }

  const freezeTotal = Math.min(freezeCount, headCells.length);
  const lastIndex = freezeTotal - 1;

  headCells.forEach((th, i) => {
    if (i >= freezeTotal) return;
    th.classList.add('freeze-col');
    if (i === lastIndex) th.classList.add('freeze-last');
    th.style.left = offsets[i] + 'px';
  });

  dataRows.forEach(tr => {
    const tds = [...tr.children].filter(td => td.tagName === 'TD');
    tds.forEach((td, i) => {
      if (i >= freezeTotal) return;
      td.classList.add('freeze-col');
      if (i === lastIndex) td.classList.add('freeze-last');
      td.style.left = offsets[i] + 'px';
    });
  });
}

function bindSlotInfoTooltip(btn, info) {
  if (!info) return;
  btn.onmouseenter = () => showCopyTooltip(btn, info);
  btn.onmouseleave = scheduleCellTooltipHide;
}

function stripPendingFields(row) {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !key.startsWith('_pending_')));
}

function pendingStatus(row) {
  if (!row._pending_operation) return '<span class="muted">正式</span>';
  return `<span class="pending-status ${row._pending_operation === '删除' ? 'delete' : ''}">待审批${esc(row._pending_operation)}</span>`;
}

window.showPendingChange = index => {
  const row = state.records[index];
  if (!row?._pending_operation) return;
  const next = row._pending_new_data ? `\n\n待审批数据：\n${Object.entries(row._pending_new_data).map(([k, v]) => `${k}：${v || '-'}`).join('\n')}` : '';
  alert(`状态：待审批${row._pending_operation}\n提交人：${row._pending_submitter || '-'}\n提交时间：${row._pending_submitted_at || '-'}${next}`);
};

window.openPendingEdit = index => {
  const row = state.records[index];
  if (!row?._pending_change_id || row._pending_operation === '删除') return;
  state.pendingEditing = row;
  const pendingRow = row._pending_new_data || stripPendingFields(row);
  openModal('pending', pendingRow);
};

window.withdrawPendingChange = async index => {
  const row = state.records[index];
  if (!row?._pending_change_id) return;
  if (!confirm(`确定撤回这条待审批${row._pending_operation}申请？撤回不需要审批。`)) return;
  try {
    const d = await api(`/api/changes/${row._pending_change_id}/withdraw`, { method: 'POST' });
    toast(d.message);
    await loadEntity();
    if (APP_ROLE === 'admin') refreshBadge();
  } catch (e) {
    toast(e.message, true);
  }
};

function selectedRows() {
  return $$('.row-select:checked').map(input => state.records[Number(input.dataset.index)]).filter(Boolean).map(stripPendingFields);
}

function updateRowSelection() {
  const selected = $$('.row-select:checked').length;
  const total = $$('.row-select:not(:disabled)').length;
  const selectAll = $('#selectAllRows');
  if (selectAll) {
    selectAll.checked = total > 0 && selected === total;
    selectAll.indeterminate = selected > 0 && selected < total;
  }
  const btn = $('#bulkDeleteBtn');
  if (btn) {
    btn.disabled = selected === 0;
    btn.textContent = selected ? `批量删除 (${selected})` : '批量删除';
  }
}

/* ==== 可搜索的字段选择框（查询条件 / 排序条件里的字段选择） ==== */
// 渲染一个带搜索的字段选择框：输入框负责输入关键词，data-value 保存已选字段
function fieldComboHtml(field, options) {
  const items = options.map(option => `<button type="button" class="combo-option${option === field ? ' on' : ''}" data-value="${esc(option)}" role="option">${esc(option)}</button>`).join('');
  return `<div class="field-combo" data-combo data-value="${esc(field)}">` +
    `<input class="combo-input" type="text" value="${esc(field)}" placeholder="输入以搜索字段" autocomplete="off" spellcheck="false" role="combobox" aria-expanded="false" aria-autocomplete="list">` +
    '<span class="combo-caret" aria-hidden="true">▾</span>' +
    `<div class="combo-menu" role="listbox" hidden>${items}<div class="combo-empty" hidden>无匹配字段</div></div>` +
    '</div>';
}

function comboInput(el) {
  return el ? el.querySelector('.combo-input') : null;
}

function comboOptions(el) {
  return el ? [...el.querySelectorAll('.combo-option')] : [];
}

function comboValue(el) {
  return el?.dataset.value || '';
}

// 模糊匹配：忽略空格与大小写，按“包含”匹配（如 管理ip → 管理ip / 管理密码）
function comboMatch(text, query) {
  const flat = value => String(value ?? '').replace(/\s+/g, '').toLowerCase();
  const q = flat(query);
  return !q || flat(text).includes(q);
}

function setActiveComboOption(el, value) {
  let active = null;
  comboOptions(el).forEach(option => {
    const on = !!value && option.dataset.value === value;
    option.classList.toggle('active', on);
    if (on) active = option;
  });
  if (active) { try { active.scrollIntoView({ block: 'nearest' }); } catch {} }
}

function activeComboOption(el) {
  return el ? el.querySelector('.combo-option.active:not([hidden])') : null;
}

// 按关键词过滤候选项；无关键词时恢复全部并高亮当前已选字段
function filterFieldCombo(el, query) {
  const options = comboOptions(el);
  const matched = options.filter(option => comboMatch(option.dataset.value, query));
  options.forEach(option => { option.hidden = !matched.includes(option); });
  const empty = el.querySelector('.combo-empty');
  if (empty) empty.hidden = matched.length > 0;
  const target = matched.find(option => option.dataset.value === comboValue(el)) || matched[0];
  setActiveComboOption(el, target ? target.dataset.value : '');
}

function openFieldCombo(el) {
  if (!el) return;
  closeFieldCombos(el);
  el.classList.add('open');
  const menu = el.querySelector('.combo-menu');
  if (menu) menu.hidden = false;
  const input = comboInput(el);
  if (input) input.setAttribute('aria-expanded', 'true');
  filterFieldCombo(el, '');
}

// revert=true 时把未提交的输入还原为已选字段（放弃这次搜索）
function closeFieldCombo(el, revert = true) {
  if (!el) return;
  const input = comboInput(el);
  if (revert && input) input.value = comboValue(el);
  el.classList.remove('open');
  const menu = el.querySelector('.combo-menu');
  if (menu) menu.hidden = true;
  if (input) input.setAttribute('aria-expanded', 'false');
  comboOptions(el).forEach(option => option.classList.remove('active'));
}

function closeFieldCombos(keep) {
  $$('[data-combo]').forEach(el => {
    if (el === keep || !el.classList.contains('open')) return;
    closeFieldCombo(el);
  });
}

function chooseFieldCombo(el, value) {
  if (!el || !value || !comboOptions(el).some(option => option.dataset.value === value)) return;
  el.dataset.value = value;
  comboOptions(el).forEach(option => option.classList.toggle('on', option.dataset.value === value));
  const input = comboInput(el);
  if (input) input.value = value;
  closeFieldCombo(el, false);
}

function moveActiveComboOption(el, step) {
  const visible = comboOptions(el).filter(option => !option.hidden);
  if (!visible.length) return;
  const current = visible.findIndex(option => option.classList.contains('active'));
  const next = current < 0 ? (step > 0 ? 0 : visible.length - 1) : (current + step + visible.length) % visible.length;
  setActiveComboOption(el, visible[next].dataset.value);
}

function bindFieldCombos() {
  document.addEventListener('focusin', event => {
    const el = event.target.closest?.('[data-combo]');
    if (!el) { closeFieldCombos(null); return; }
    const input = comboInput(el);
    openFieldCombo(el);
    // 聚焦即全选，直接输入关键词即可替换当前字段
    if (input && event.target === input && typeof input.select === 'function') input.select();
  });

  document.addEventListener('input', event => {
    const el = event.target.closest?.('[data-combo]');
    if (!el || !event.target.classList.contains('combo-input')) return;
    if (!el.classList.contains('open')) openFieldCombo(el);
    filterFieldCombo(el, event.target.value);
  });

  document.addEventListener('keydown', event => {
    const el = event.target.closest?.('[data-combo]');
    if (!el || !event.target.classList.contains('combo-input')) return;
    const key = event.key;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault();
      if (!el.classList.contains('open')) openFieldCombo(el);
      moveActiveComboOption(el, key === 'ArrowDown' ? 1 : -1);
    } else if (key === 'Enter') {
      event.preventDefault();
      const active = activeComboOption(el);
      const typed = String(event.target.value || '').trim();
      const exact = comboOptions(el).find(option => option.dataset.value === typed);
      chooseFieldCombo(el, active?.dataset.value || exact?.dataset.value || '');
    } else if (key === 'Escape') {
      event.preventDefault();
      closeFieldCombo(el);
    }
  });

  // mousedown 早于 blur：先锁定选择再收起，避免焦点跳走把输入还原
  document.addEventListener('mousedown', event => {
    const caret = event.target.closest?.('.combo-caret');
    if (caret) {
      event.preventDefault();
      const el = caret.closest('[data-combo]');
      if (el.classList.contains('open')) closeFieldCombo(el);
      else openFieldCombo(el);
      comboInput(el)?.focus({ preventScroll: true });
      return;
    }
    const option = event.target.closest?.('.combo-option');
    if (!option) return;
    const el = option.closest('[data-combo]');
    // 不主动 focus：preventDefault 已保住焦点，避免 focusin 把刚收起的菜单又弹开
    event.preventDefault();
    chooseFieldCombo(el, option.dataset.value);
  });

  document.addEventListener('click', event => {
    const el = event.target.closest?.('[data-combo]');
    if (!el) { closeFieldCombos(null); return; }
    // 输入框已被聚焦时再次点击不会触发 focusin，需要显式展开
    if (event.target.classList.contains('combo-input') && !el.classList.contains('open')) openFieldCombo(el);
  });

  document.addEventListener('focusout', event => {
    const el = event.target.closest?.('[data-combo]');
    if (!el) return;
    const next = event.relatedTarget;
    if (next && el.contains(next)) return;
    closeFieldCombo(el);
  });
}

function renderFilters() {
  if (!state.meta || !$('#filterRows')) return;
  const rows = state.filters.length ? state.filters : [{ field: state.meta.headers[0], pattern: '' }];
  $('#filterRows').innerHTML = rows.map((filter, index) => `<div class="filter-row" data-index="${index}">${fieldComboHtml(filter.field, filterFields())}<input data-pattern value="${esc(filter.pattern || '')}" placeholder="正则表达式，例如 ^Dell$"><button class="mini delete" type="button" onclick="removeFilter(${index})">删除</button></div>`).join('');
}

function filterFields() {
  return ['在途状态', ...state.meta.headers];
}

function collectFilters() {
  return $$('#filterRows .filter-row').map(row => {
    const field = comboValue(row.querySelector('[data-combo]'));
    const pattern = row.querySelector('[data-pattern]')?.value.trim() || '';
    return { field, pattern };
  }).filter(item => item.field && item.pattern);
}

window.removeFilter = index => {
  const rows = $$('#filterRows .filter-row');
  rows[index]?.remove();
  if (!$$('#filterRows .filter-row').length) {
    state.filters = [];
    renderFilters();
  }
};

function renderSorts() {
  if (!state.meta || !$('#sortRows')) return;
  const rows = state.sorts.length ? state.sorts : [];
  $('#sortRows').innerHTML = rows.map((sort, index) => `<div class="sort-row" data-index="${index}">${fieldComboHtml(sort.field, filterFields())}<select data-direction><option value="asc"${sort.direction !== 'desc' ? ' selected' : ''}>升序</option><option value="desc"${sort.direction === 'desc' ? ' selected' : ''}>降序</option></select><button class="mini delete" type="button" onclick="removeSort(${index})">删除</button></div>`).join('');
}

function collectSorts() {
  return $$('#sortRows .sort-row').map(row => {
    return {
      field: comboValue(row.querySelector('[data-combo]')),
      direction: row.querySelector('[data-direction]')?.value || 'asc',
    };
  }).filter(item => item.field);
}

window.removeSort = index => {
  state.sorts = collectSorts();
  state.sorts.splice(index, 1);
  renderSorts();
};

$('#addFilterBtn').onclick = () => {
  if (!state.meta) return;
  state.filters = collectFilters();
  state.filters.push({ field: state.meta.headers[0], pattern: '' });
  renderFilters();
};

$('#addSortBtn').onclick = () => {
  if (!state.meta) return;
  state.sorts = collectSorts();
  state.sorts.push({ field: state.meta.headers[0], direction: 'asc' });
  renderSorts();
};

$('#searchBtn').onclick = async () => {
  try {
    state.filters = collectFilters();
    state.sorts = collectSorts();
    const d = await api(`/api/${state.entity}/search`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filters: state.filters, sorts: state.sorts }) });
    state.records = d.records;
    state.meta = d.meta;
    renderTable();
  } catch (e) {
    toast(e.message, true);
  }
};

$('#resetSearchBtn').onclick = async () => {
  state.filters = [];
  state.sorts = [];
  renderFilters();
  renderSorts();
  await loadEntity();
};

async function exportFiltered(format) {
  try {
    state.filters = collectFilters();
    state.sorts = collectSorts();
    const response = await fetch(`/api/${state.entity}/export?format=${format}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filters: state.filters, sorts: state.sorts }) });
    if (!response.ok) {
      let data = {};
      try { data = await response.json(); } catch {}
      throw new Error(data.error || '导出失败');
    }
    const blob = await response.blob();
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename\*=UTF-8''([^;]+)|filename="?([^"]+)"?/);
    const name = decodeURIComponent(match?.[1] || match?.[2] || `${state.meta.label}-检索结果.${format}`);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (e) {
    toast(e.message, true);
  }
}

$('#exportXlsxBtn').onclick = () => exportFiltered('xlsx');
$('#exportCsvBtn').onclick = () => exportFiltered('csv');

// 导出/模板下拉菜单开关
const exportMenuBtn = $('#exportMenuBtn');
const exportDropdown = $('#exportDropdown');
if (exportMenuBtn && exportDropdown) {
  exportMenuBtn.onclick = e => {
    e.stopPropagation();
    exportDropdown.classList.toggle('open');
  };
  document.addEventListener('click', e => {
    if (exportDropdown && !exportDropdown.contains(e.target)) exportDropdown.classList.remove('open');
  });
  exportDropdown.querySelectorAll('.dropdown-menu button, .dropdown-menu a').forEach(el => {
    el.addEventListener('click', () => exportDropdown.classList.remove('open'));
  });
}

function slotNumbers(value) {
  const match = String(value || '').match(/^(\d+)-(\d+)$/);
  if (!match) return [];
  const start = Number(match[1]);
  const end = Number(match[2]);
  const low = Math.min(start, end);
  const high = Math.max(start, end);
  return Array.from({ length: high - low + 1 }, (_, i) => high - i);
}

function slotRangeValue(start, end) {
  const low = Math.min(start, end);
  const high = Math.max(start, end);
  return `${low}-${high}`;
}

function slotStatusText(slot) {
  const labels = {
    free: '空闲',
    occupied: slot.server || '已占用',
    pending_occupied: '待审核占用',
    pending_release: '待审核释放',
    pending_implementation: '待实施占用',
  };
  return labels[slot.status] || '空闲';
}

function isSlotSelectable(slot, allowOccupied = false) {
  // pending_* 是别的请求已锁定的资源（含交换在途），任何时候都不让抢
  if (slot.status === 'pending_occupied' || slot.status === 'pending_implementation') return false;
  // 正式占用：后端下发 selectable=false 表示「默认锁」，allowOccupied=true 是对它的显式覆盖
  // （勾选占用模式 / 机位视图里点选已占用机位），选中即表示原服务器整台下架进回收站
  if (slot.status === 'occupied') return allowOccupied || slot.selectable !== false;
  return slot.selectable !== false;
}

function slotSelectableForRequest(slot, requestId) {
  // 上下架请求的机位视图里，已占用机位允许点选 —— 那就是「占用并下架原服务器」的入口
  return isSlotSelectable(slot, true) || (requestId && slot.request_id === requestId);
}

function slotInfoText(slot) {
  if (!slot || !slot.server) return slot && slot.status !== 'free' ? slotStatusText(slot) : '';
  const label = slot.status === 'occupied' ? '已占用' : slotStatusText(slot);
  return `${label}：${slot.server}`;
}

async function loadCabinetOptions(row) {
  const pendingBase = state.pendingEditing?._pending_operation === '修改' ? stripPendingFields(state.pendingEditing) : null;
  const exclude = state.entity === 'servers' ? (state.editing?.['序列号'] || pendingBase?.['序列号'] || '') : '';
  const suffix = exclude ? `?exclude_server=${encodeURIComponent(exclude)}` : '';
  state.cabinetOptions = await api(`/api/cabinet-options${suffix}`);
}

function isKeyReadonlyInForm(field) {
  const editingExisting = state.editing || state.pendingEditing?._pending_operation === '修改';
  return editingExisting && state.entity !== 'customers' && state.meta.key.includes(field);
}

function renderServerForm(row) {
  const special = new Set(['所在机房', '所属机柜', '所属机位']);
  const normal = state.meta.headers.filter(h => !special.has(h));
  const rooms = state.cabinetOptions.rooms || [];
  const initialRoom = rooms.find(x => x.name === row['所在机房'])?.name || rooms[0]?.name || '';
  const cabinets = rooms.find(x => x.name === initialRoom)?.cabinets || [];
  const initialCabinet = cabinets.find(x => x.name === row['所属机柜'])?.name || cabinets[0]?.name || '';
  state.slotPick = { start: null, end: null };
  state.takeoverOwners = [];
  const selected = slotNumbers(row['所属机位']);
  if (selected.length) {
    state.slotPick.start = Math.max(...selected);
    state.slotPick.end = Math.min(...selected);
  }
  $('#formFields').innerHTML = normal.map(h => {
    const readonly = isKeyReadonlyInForm(h) ? ' readonly' : '';
    if (h === '客户id' || h === '客户名称') {
      return `<label>${esc(h)}${h === '客户id' ? ' *' : ''}${customerInput(h, row[h] || '', readonly)}</label>`;
    }
    if (h === '负责人') {
      return `<label>${esc(h)}<span class="owner-field"><input name="负责人" value="${esc(row['负责人'] || '')}"><button class="mini sync-owner" type="button" id="syncOwnerBtn" title="按当前客户从客户表同步负责人">自动同步负责人</button></span></label>`;
    }
    const required = state.meta.key.includes(h) ? ' *' : '';
    return `<label${fieldLabelClass(h)}>${esc(h)}${required}${textFieldInput(h, row[h] || '', readonly)}</label>`;
  }).join('') + `<div class="server-location">
    <label>所在机房 *<select id="serverRoomSelect" name="所在机房"></select></label>
    <label>所属机柜 *<select id="serverCabinetSelect" name="所属机柜"></select></label>
    <label class="slot-value">所属机位 *<input id="serverSlotInput" name="所属机位" value="${esc(row['所属机位'] || '')}" readonly></label>
    <label class="takeover-toggle"><input type="checkbox" id="takeoverToggle"> 占用模式：目标机位被占用时下架原服务器（不交换）</label>
    <div id="swapNotice" class="swap-notice" hidden></div>
    <div id="takeoverNotice" class="takeover-notice" hidden></div>
    <div class="slot-picker" id="serverSlotPicker"></div>
  </div>`;
  const roomSelect = $('#serverRoomSelect');
  const cabinetSelect = $('#serverCabinetSelect');
  roomSelect.innerHTML = rooms.map(room => `<option value="${esc(room.name)}"${room.name === initialRoom ? ' selected' : ''}>${esc(room.name)}</option>`).join('');
  function renderCabinetSelect(selectedName = '') {
    const room = rooms.find(x => x.name === roomSelect.value);
    const list = room?.cabinets || [];
    const selectedNameOrFirst = list.find(x => x.name === selectedName)?.name || list[0]?.name || '';
    cabinetSelect.innerHTML = list.map(cabinet => `<option value="${esc(cabinet.name)}"${cabinet.name === selectedNameOrFirst ? ' selected' : ''}>${esc(cabinet.name)}</option>`).join('');
    renderSlotPicker();
  }
  function takeoverMode() {
    return !!$('#takeoverToggle')?.checked;
  }
  /** 当前选中机位里被正式服务器占用的那些序列号（占用模式下会被下架）。 */
  function selectedTakeoverOwners() {
    const room = rooms.find(x => x.name === roomSelect.value);
    const cabinet = room?.cabinets.find(x => x.name === cabinetSelect.value);
    const picked = slotNumbers($('#serverSlotInput').value || '');
    if (!cabinet || !picked.length) return [];
    const exclude = state.editing?.['序列号'] || '';
    const owners = new Set();
    cabinet.slots.forEach(slot => {
      if (!picked.includes(Number(slot.slot))) return;
      if (slot.status !== 'occupied' || !slot.server) return;
      if (exclude && slot.server === exclude) return;
      owners.add(slot.server);
    });
    return [...owners];
  }
  function renderTakeoverNotice() {
    const el = $('#takeoverNotice');
    const owners = takeoverMode() ? selectedTakeoverOwners() : [];
    // 提交时要用：占用模式下会被下架的服务器序列号
    state.takeoverOwners = owners;
    if (!el) return;
    if (!owners.length) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    // 占用的正好是同一个序列号：这台机器没下架，只是记录被本次数据覆盖
    const serial = ($('#formFields [name="序列号"]')?.value || '').trim();
    const sameSerial = serial && owners.includes(serial);
    el.hidden = false;
    el.innerHTML = sameSerial
      ? `<span>⚠ 机位上是同一台服务器 <b>${esc(serial)}</b>：保存后会用本次填写的信息<b>覆盖这条记录</b>，不写回收站</span>`
      : `<span>⚠ 保存后将把 <b>${owners.map(esc).join('、')}</b> 整台下架并移入回收站</span>`;
  }
  function renderSlotPicker() {
    const room = rooms.find(x => x.name === roomSelect.value);
    const cabinet = room?.cabinets.find(x => x.name === cabinetSelect.value);
    const start = state.slotPick.start;
    const end = state.slotPick.end ?? state.slotPick.start;
    const selectedLow = start && end ? Math.min(start, end) : null;
    const selectedHigh = start && end ? Math.max(start, end) : null;
    const swapRange = state.swapTarget && state.swapTarget.room === roomSelect.value && state.swapTarget.cabinet === cabinetSelect.value
      ? String(state.swapTarget.slots || state.swapTarget.slot) : null;
    const swapSlots = swapRange ? new Set(slotNumbers(swapRange).map(String)) : null;
    const allowTakeover = takeoverMode();
    $('#serverSlotPicker').innerHTML = cabinet ? cabinet.slots.map(slot => {
      const num = Number(slot.slot);
      const selectedClass = selectedLow !== null && num >= selectedLow && num <= selectedHigh ? ' selected' : '';
      const swapClass = swapSlots && swapSlots.has(String(slot.slot)) ? ' swap-target' : '';
      const usable = isSlotSelectable(slot, allowTakeover);
      const locked = usable ? '' : (canSwapSlots() ? ' disabled swapable' : ' disabled');
      const takeoverClass = allowTakeover && slot.status === 'occupied' ? ' takeover' : '';
      const info = slotInfoText(slot);
      const text = swapClass ? `交换→${slotStatusText(slot)}` : slotStatusText(slot);
      return `<button class="slot-choice${selectedClass}${swapClass}${takeoverClass}${locked}" type="button" data-slot="${esc(slot.slot)}" data-slot-info="${esc(info)}" data-slot-status="${esc(slot.status || 'free')}" data-slot-owner="${esc(slot.server || '')}" data-slot-range="${esc(slot.owner_range || '')}" aria-disabled="${usable ? 'false' : 'true'}"><b>${esc(slot.slot)}</b><span>${esc(text)}</span></button>`;
    }).join('') : '<div class="empty">请先维护机柜信息</div>';
    $$('#serverSlotPicker .slot-choice').forEach(btn => {
      if (btn.classList.contains('disabled')) {
        bindSlotInfoTooltip(btn, btn.dataset.slotInfo);
        if (canSwapSlots()) btn.onclick = () => requestSlotSwap(btn.dataset.slot);
        return;
      }
      btn.onclick = () => chooseSlot(Number(btn.dataset.slot));
    });
    renderSwapNotice();
    renderTakeoverNotice();
  }
  function canSwapSlots() {
    return state.entity === 'servers' && !!state.editing;
  }
  function swapRangeText(range, fallbackSlot) {
    const nums = slotNumbers(range);
    if (!nums.length) return `第 ${fallbackSlot} 行`;
    const low = Math.min(...nums), high = Math.max(...nums);
    return nums.length > 1 ? `第 ${low}-${high} 行（共 ${nums.length} 行）` : `第 ${fallbackSlot} 行`;
  }
  function requestSlotSwap(slotValue) {
    const room = rooms.find(x => x.name === roomSelect.value);
    const cabinet = room?.cabinets.find(x => x.name === cabinetSelect.value);
    const slot = cabinet?.slots.find(x => String(x.slot) === String(slotValue));
    if (!room || !cabinet || !slot) return;
    const owner = slot.server || '其他记录';
    const statusLabel = slot.status === 'occupied' ? '已占用' : slotStatusText(slot);
    // 对方可能占用多行：以占用者的完整机位范围 owner_range 为准，交换时整段对调
    const range = slot.owner_range || slotRangeValue(Number(slot.slot), Number(slot.slot));
    if (!confirm(`机位 ${swapRangeText(range, slot.slot)} 已被 ${owner} 占用（${statusLabel}）。\n是否与它交换位置？交换后两台服务器的机位范围将整体对调。`)) return;
    state.swapTarget = { room: room.name, cabinet: cabinet.name, slot: String(slot.slot), slots: range, owner, status: slot.status };
    state.slotPick = { start: null, end: null };
    $('#serverSlotInput').value = range;
    renderSlotPicker();
  }
  function renderSwapNotice() {
    const el = $('#swapNotice');
    if (!el) return;
    if (!state.swapTarget) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    const t = state.swapTarget;
    el.hidden = false;
    el.innerHTML = `<span>⇄ 将与 <b>${esc(t.owner || '其他记录')}</b> 交换位置：${esc(t.room)} / ${esc(t.cabinet)} / ${esc(swapRangeText(t.slots || t.slot, t.slot))}</span><button type="button" class="mini" id="cancelSwapBtn">取消交换</button>`;
    const btn = $('#cancelSwapBtn');
    if (btn) btn.onclick = () => {
      state.swapTarget = null;
      $('#serverSlotInput').value = '';
      renderSlotPicker();
    };
  }
  function chooseSlot(slot) {
    const room = rooms.find(x => x.name === roomSelect.value);
    const cabinet = room?.cabinets.find(x => x.name === cabinetSelect.value);
    if (!cabinet) return;
    state.swapTarget = null;
    if (!state.slotPick.start || state.slotPick.end) {
      state.slotPick = { start: slot, end: null };
      $('#serverSlotInput').value = slotRangeValue(slot, slot);
      renderSlotPicker();
      return;
    }
    const low = Math.min(state.slotPick.start, slot);
    const high = Math.max(state.slotPick.start, slot);
    const busy = cabinet.slots.find(item => {
      const num = Number(item.slot);
      return num >= low && num <= high && !isSlotSelectable(item, takeoverMode());
    });
    if (busy) {
      toast(`所选范围包含${slotStatusText(busy)}机位 ${busy.slot}`, true);
      return;
    }
    state.slotPick.end = slot;
    $('#serverSlotInput').value = slotRangeValue(state.slotPick.start, state.slotPick.end);
    renderSlotPicker();
  }
  roomSelect.onchange = () => {
    state.slotPick = { start: null, end: null };
    state.swapTarget = null;
    $('#serverSlotInput').value = '';
    renderCabinetSelect();
  };
  cabinetSelect.onchange = () => {
    state.slotPick = { start: null, end: null };
    state.swapTarget = null;
    $('#serverSlotInput').value = '';
    renderSlotPicker();
  };
  const takeoverToggle = $('#takeoverToggle');
  if (takeoverToggle) takeoverToggle.onchange = () => {
    state.swapTarget = null;
    $('#serverSlotInput').value = '';
    state.slotPick = { start: null, end: null };
    renderSlotPicker();
  };
  renderCabinetSelect(initialCabinet);
  bindCustomerInputs($('#formFields'));
  // 序列号在占用模式下决定「下架原机」还是「覆盖同序列号记录」，改动后要重算提示
  const serialInput = $('#formFields [name="序列号"]');
  if (serialInput) serialInput.addEventListener('input', renderTakeoverNotice);
}

async function openModal(mode, row = {}) {
  if (mode !== 'pending') state.pendingEditing = null;
  state.editing = mode === 'edit' ? row : null;
  state.swapTarget = null;
  const titles = { edit: '修改', add: '新增', pending: '编辑待审批' };
  $('#modalTitle').textContent = (titles[mode] || '新增') + state.meta.label;
  $('#modalEyebrow').textContent = mode === 'pending' ? 'PENDING CHANGE' : mode === 'edit' ? 'EDIT RECORD' : 'NEW RECORD';
  if (state.entity === 'servers') {
    try {
      await loadCustomerOptions();
      await loadFieldOptions();
      await loadCabinetOptions(row);
      renderServerForm(row);
    } catch (e) {
      toast(e.message, true);
      return;
    }
  } else {
    $('#formFields').innerHTML = state.meta.headers.map(h => {
      const readonly = isKeyReadonlyInForm(h) ? ' readonly' : '';
      const required = state.meta.key.includes(h) ? ' *' : '';
      return `<label${fieldLabelClass(h)}>${esc(h)}${required}${textFieldInput(h, row[h] || '', readonly)}</label>`;
    }).join('');
  }
  $('#modal').classList.add('open');
}

window.openEdit = s => openModal('edit', JSON.parse(decodeURIComponent(s)));
$('#addBtn').onclick = () => openModal('add');

function closeModal() {
  $('#modal').classList.remove('open');
  state.pendingEditing = null;
  state.swapTarget = null;
}

$('#closeModal').onclick = closeModal;
$('#cancelModal').onclick = closeModal;

$('#recordForm').onsubmit = async e => {
  e.preventDefault();
  const row = Object.fromEntries(new FormData(e.target));
  try {
    if (state.entity === 'servers' && state.swapTarget && state.editing) {
      const body = {
        old: state.editing,
        new: row,
        target: { room: state.swapTarget.room, cabinet: state.swapTarget.cabinet, slot: state.swapTarget.slot, slots: state.swapTarget.slots },
      };
      const d = await api('/api/servers/swap-slot', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      toast(d.message);
      closeModal();
      await loadEntity();
      if (APP_ROLE === 'admin') refreshBadge();
      return;
    }
    const pending = state.pendingEditing;
    const url = pending ? `/api/changes/${pending._pending_change_id}/update-pending` : state.editing ? `/api/${state.entity}/update` : `/api/${state.entity}/add`;
    const body = pending ? { new_data: row } : state.editing ? { old: state.editing, new: row } : row;
    // 占用模式：显式要求把目标机位上的原服务器整台下架（新增与修改都支持）
    const takeoverOwners = state.takeoverOwners || [];
    if (state.entity === 'servers' && !pending && takeoverOwners.length) {
      const tail = state.editing ? '保存后该服务器整台下架并移入回收站，' : '保存后原服务器整台下架并移入回收站，新记录随即占用该机位。';
      const ok = confirm(`目标机位已被 ${takeoverOwners.join('、')} 占用。\n${tail}\n确定继续？`);
      if (!ok) return;
      body.takeover = true;
    }
    const d = await api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    toast(d.message);
    closeModal();
    await loadEntity();
    if (APP_ROLE === 'admin') refreshBadge();
  } catch (err) {
    toast(err.message, true);
  }
};

window.removeRow = async s => {
  const row = JSON.parse(decodeURIComponent(s));
  const trashy = state.entity === 'servers';
  const tip = APP_ROLE === 'admin'
    ? (trashy ? '确定删除该服务器？将直接生效，整行记录会移入回收站（可恢复）。' : '确定删除该记录？将直接生效。')
    : (trashy ? '确定提交删除申请？审核通过后服务器整行会移入回收站（可恢复）。' : '确定提交删除申请？审核通过后才会从正式 Excel 删除。');
  if (!confirm(tip)) return;
  try {
    const d = await api(`/api/${state.entity}/delete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(row) });
    toast(d.message);
    await loadEntity();
    if (APP_ROLE === 'admin') refreshBadge();
  } catch (e) {
    toast(e.message, true);
  }
};

$('#bulkDeleteBtn').onclick = async () => {
  const rows = selectedRows();
  if (!rows.length) return;
  const trashy = state.entity === 'servers';
  const tip = APP_ROLE === 'admin'
    ? (trashy ? `确定删除 ${rows.length} 条服务器记录？将直接生效，整行记录会移入回收站（可恢复）。` : `确定删除 ${rows.length} 条记录？将直接生效。`)
    : (trashy ? `确定提交 ${rows.length} 条删除申请？审核通过后服务器整行会移入回收站（可恢复）。` : `确定提交 ${rows.length} 条删除申请？审核通过后才会从正式 Excel 删除。`);
  if (!confirm(tip)) return;
  try {
    const d = await api(`/api/${state.entity}/delete-batch`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ records: rows }) });
    toast(d.message);
    await loadEntity();
    if (APP_ROLE === 'admin') refreshBadge();
  } catch (e) {
    toast(e.message, true);
  }
};

$('#importInput').onchange = async e => {
  const f = e.target.files[0];
  if (!f) return;
  const fd = new FormData();
  fd.append('file', f);
  const mode = $('#importModeSelect')?.value || 'full';
  fd.append('mode', mode);
  try {
    const d = await api(`/api/${state.entity}/import`, { method: 'POST', body: fd });
    toast(d.message);
    await loadEntity();
    if (APP_ROLE === 'admin') refreshBadge();
  } catch (err) {
    if (err.data && Array.isArray(err.data.details) && err.data.details.length) {
      alert(`${err.message}\n\n${formatImportErrorDetails(err.data.details)}`);
    }
    toast(err.message, true);
  } finally {
    e.target.value = '';
  }
};

$$('.filter').forEach(b => b.onclick = () => {
  if (isRackReviewMode() && b.dataset.status !== 'pending') return;
  state.status = b.dataset.status;
  updateReviewControls();
  loadChanges();
});

function renderReviewFilters() {
  const container = $('#reviewFilterRows');
  if (!container) return;
  const rows = state.reviewFilters.length ? state.reviewFilters : [{ field: RACK_REVIEW_FILTER_FIELDS[0], pattern: '' }];
  container.innerHTML = rows.map((filter, index) => `<div class="filter-row review-filter-row" data-index="${index}">${fieldComboHtml(filter.field, RACK_REVIEW_FILTER_FIELDS)}<input data-pattern value="${esc(filter.pattern || '')}" placeholder="输入筛选内容"><button class="mini delete" type="button" onclick="removeReviewFilter(${index})">删除</button></div>`).join('');
}

function collectReviewFilters() {
  return $$('#reviewFilterRows .review-filter-row').map(row => {
    const field = comboValue(row.querySelector('[data-combo]'));
    const pattern = row.querySelector('[data-pattern]')?.value.trim() || '';
    return { field, pattern };
  }).filter(item => item.field && item.pattern);
}

window.removeReviewFilter = index => {
  state.reviewFilters = collectReviewFilters();
  state.reviewFilters.splice(index, 1);
  renderReviewFilters();
  if (isRackReviewMode() && state.status === 'pending') renderRackReviewList();
};

function rackReviewSearchValue(item, field) {
  const data = item.request_data || {};
  const stageData = item.stage_data || {};
  return String(stageData[field] ?? data[field] ?? item[field] ?? '');
}

function reviewFilteredRackRequests() {
  const filters = collectReviewFilters();
  state.reviewFilters = filters;
  if (!filters.length) return state.rackRequests;
  return state.rackRequests.filter(item => filters.every(filter => rackReviewSearchValue(item, filter.field).includes(filter.pattern)));
}

function renderRackReviewList() {
  const rows = reviewFilteredRackRequests();
  renderReviewBulkBar();
  $('#reviewList').innerHTML = rows.length ? rows.map(rackReviewCard).join('') : '<div class="card empty">当前没有记录</div>';
  hydrateRackApprovalForms();
  bindRackReviewExpand();
  hydrateAttachmentPanels($('#reviewList'));
  $$('.rack-select').forEach(input => input.onchange = updateChangeSelection);
  updateChangeSelection();
  if ($('#pendingBadge') && state.status === 'pending') $('#pendingBadge').textContent = rows.length;
}

async function loadChanges() {
  updateReviewControls();
  if (isRackReviewMode()) {
    return loadRackReviewChanges();
  }
  if (state.status === 'versions') {
    const d = await api('/api/versions');
    state.changes = [];
    renderReviewBulkBar();
    $('#reviewList').innerHTML = d.versions.length ? d.versions.map(versionCard).join('') : '<div class="card empty">尚未生成版本</div>';
    return;
  }
  const d = await api(`/api/changes?status=${state.status}`);
  state.changes = d.changes;
  renderReviewBulkBar();
  $('#reviewList').innerHTML = d.changes.length ? d.changes.map(changeCard).join('') : '<div class="card empty">当前没有记录</div>';
  $$('.change-select').forEach(input => input.onchange = updateChangeSelection);
  updateChangeSelection();
  if (state.status === 'pending') $('#pendingBadge').textContent = d.changes.length;
}

async function loadRackReviewChanges() {
  const d = state.reviewMode === 'allocation'
    ? await api(`/api/rack-requests?status=${state.status}&stage=allocation`)
    : await api(`/api/rack-requests?status=${state.status}&stage=implementation`);
  state.rackRequests = d.requests;
  await loadCustomerOptions();
  await loadRackApprovalOptions();
  await loadAttachmentsFor(d.requests.map(item => item['序列号']));
  renderRackReviewList();
}

async function loadRackApprovalOptions() {
  const needsOptions = state.status === 'pending' && state.rackRequests.some(item => item.request_type === '上架');
  state.rackApprovalOptions = needsOptions ? await api('/api/cabinet-options') : { rooms: [] };
}

function ensureBulkExportButton() {
  let btn = $('#bulkExportBtn');
  if (btn) return btn;
  const actions = $('.bulk-bar .bulk-actions');
  if (!actions) return null;
  btn = document.createElement('button');
  btn.id = 'bulkExportBtn';
  btn.className = 'btn ghost';
  btn.type = 'button';
  btn.disabled = true;
  btn.textContent = '导出 xlsx';
  btn.onclick = exportRackRequests;
  actions.appendChild(btn);
  return btn;
}

function renderReviewBulkBar() {
  const bar = $('#reviewBulkBar');
  if (!bar) return;
  bar.style.display = state.status === 'pending' ? 'flex' : 'none';
  const rackMode = isRackReviewMode();
  const rejectBtn = $('#bulkRejectBtn');
  const approveBtn = $('#bulkApproveBtn');
  const exportBtn = ensureBulkExportButton();
  if (rejectBtn) rejectBtn.style.display = rackMode ? 'none' : '';
  if (approveBtn) approveBtn.style.display = rackMode ? 'none' : '';
  if (exportBtn) exportBtn.style.display = rackMode ? '' : 'none';
  updateChangeSelection();
}

function pretty(o) {
  if (!o) return '<span class="muted">无</span>';
  return Object.entries(o).map(([k, v]) => `<b>${esc(k)}</b>：${esc(v) || '-'}`).join('<br>');
}

function rackApprovalFormById(id) {
  return document.querySelector(`.rack-approval-form[data-rack-approval-id="${id}"]`);
}

function collectRackApprovalData(id) {
  const form = rackApprovalFormById(id);
  return form ? Object.fromEntries([...form.querySelectorAll('input,select,textarea')].map(input => [input.name, input.value.trim()])) : {};
}

function hydrateRackApprovalForms() {
  $$('.rack-approval-form').forEach(form => {
    const id = form.dataset.rackApprovalId;
    form.onsubmit = event => event.preventDefault();
    const cabinet = form.querySelector('[data-rack-cabinet]');
    const slotValue = form.querySelector('[data-rack-slot-input]')?.value || '';
    const selectedSlots = slotNumbers(slotValue);
    state.rackSlotPick[id] = selectedSlots.length
      ? { start: Math.max(...selectedSlots), end: Math.min(...selectedSlots) }
      : { start: null, end: null };
    if (cabinet) cabinet.onchange = () => {
      state.rackSlotPick[id] = { start: null, end: null };
      const slotInput = form.querySelector('[data-rack-slot-input]');
      if (slotInput) slotInput.value = '';
      renderRackSlotPicker(id);
    };
    bindCustomerInputs(form);
    renderRackSlotPicker(id);
  });
  $$('[data-rack-approval-id] [data-rack-action]').forEach(button => {
    const id = button.closest('[data-rack-approval-id]')?.dataset.rackApprovalId;
    if (id) button.onclick = () => reviewRackRequest(id, button.dataset.rackAction);
  });
  $$('[data-rack-approval-id] [data-rack-auto-ip]').forEach(button => {
    const id = button.closest('[data-rack-approval-id]')?.dataset.rackApprovalId;
    if (id) button.onclick = () => autoAssignRackIps(id);
  });
}

function renderRackSlotPicker(id) {
  const form = rackApprovalFormById(id);
  if (!form) return;
  const item = state.rackRequests.find(row => row.id === id);
  const cabinetName = form.querySelector('[data-rack-cabinet]')?.value || '';
  const cabinet = roomCabinetsForRackRequest(item || {}).find(row => row.name === cabinetName);
  const picker = form.querySelector('[data-rack-slot-picker]');
  const pick = state.rackSlotPick[id] || { start: null, end: null };
  const end = pick.end ?? pick.start;
  const selectedLow = pick.start && end ? Math.min(pick.start, end) : null;
  const selectedHigh = pick.start && end ? Math.max(pick.start, end) : null;
  if (!picker) return;
  picker.innerHTML = cabinet ? cabinet.slots.map(slot => {
    const num = Number(slot.slot);
    // 具体实施阶段：本请求已分配的机位视为可选（绿色），允许保持或调整
    const view = slot.request_id === id ? { ...slot, status: 'free', server: '', selectable: true } : slot;
    const selected = selectedLow !== null && num >= selectedLow && num <= selectedHigh ? ' selected' : '';
    const locked = slotSelectableForRequest(slot, id) ? '' : ' disabled';
    // 已占用机位可点：选中即表示占用它，原服务器下架进回收站
    const takeoverClass = slot.status === 'occupied' ? ' takeover' : '';
    const info = slotInfoText(view);
    return `<button class="slot-choice${selected}${locked}${takeoverClass}" type="button" data-rack-slot="${esc(slot.slot)}" data-slot-status="${esc(slot.status || 'free')}" data-slot-owner="${esc(slot.server || '')}" data-slot-info="${esc(info)}" aria-disabled="${locked ? 'true' : 'false'}"><b>${esc(slot.slot)}</b><span>${esc(slotStatusText(view))}</span></button>`;
  }).join('') : '<div class="empty">该机房暂无可分配机柜</div>';
  picker.querySelectorAll('[data-rack-slot]').forEach(btn => {
    if (btn.classList.contains('disabled')) {
      bindSlotInfoTooltip(btn, btn.dataset.slotInfo);
      return;
    }
    btn.onclick = () => chooseRackSlot(id, Number(btn.dataset.rackSlot));
  });
  renderRackTakeoverNotice(id);
}

/** 当前选中机位区间里，有哪些机位是被正式服务器占用的 -> 返回这些服务器序列号。 */
function rackSelectedTakeoverOwners(id) {
  const form = rackApprovalFormById(id);
  if (!form) return [];
  const item = state.rackRequests.find(row => row.id === id);
  const cabinetName = form.querySelector('[data-rack-cabinet]')?.value || '';
  const cabinet = roomCabinetsForRackRequest(item || {}).find(row => row.name === cabinetName);
  const picked = slotNumbers(form.querySelector('[data-rack-slot-input]')?.value || '');
  if (!cabinet || !picked.length) return [];
  const owners = new Set();
  cabinet.slots.forEach(slot => {
    if (!picked.includes(Number(slot.slot))) return;
    if (slot.status === 'occupied' && slot.server) owners.add(slot.server);
  });
  return [...owners];
}

/** 选中了已占用机位时给出明确警告：这些人会被下架进回收站（同序列号则是原地覆盖）。 */
function renderRackTakeoverNotice(id) {
  const form = rackApprovalFormById(id);
  const box = form?.querySelector('[data-rack-takeover-notice]');
  if (!box) return;
  const owners = rackSelectedTakeoverOwners(id);
  if (!owners.length) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  const item = state.rackRequests.find(row => row.id === id) || {};
  // 请求 JSON 里的序列号在「序列号」字段（stage_data 里是分配后确认的值）
  const serial = String(
    item['序列号'] || (item.stage_data && item.stage_data['序列号'])
    || form.querySelector('[name="序列号"]')?.value || ''
  ).trim();
  const sameSerial = serial && owners.includes(serial);
  box.hidden = false;
  box.innerHTML = sameSerial
    ? `<span>⚠ 该机位上是同一台服务器 <b>${esc(serial)}</b>：实施时用本次填写的信息<b>原地覆盖</b>这条记录，不写回收站</span>`
    : `<span>⚠ 将占用已有服务器所在机位 <b>${owners.map(esc).join('、')}</b>：提交后该服务器整台下架并移入回收站</span>`;
}

function chooseRackSlot(id, slot) {
  const form = rackApprovalFormById(id);
  const item = state.rackRequests.find(row => row.id === id);
  const cabinetName = form?.querySelector('[data-rack-cabinet]')?.value || '';
  const cabinet = roomCabinetsForRackRequest(item || {}).find(row => row.name === cabinetName);
  if (!form || !cabinet) return;
  const pick = state.rackSlotPick[id] || { start: null, end: null };
  if (!pick.start || pick.end) {
    state.rackSlotPick[id] = { start: slot, end: null };
    form.querySelector('[data-rack-slot-input]').value = slotRangeValue(slot, slot);
    renderRackSlotPicker(id);
    return;
  }
  const low = Math.min(pick.start, slot);
  const high = Math.max(pick.start, slot);
  const busy = cabinet.slots.find(item => {
    const num = Number(item.slot);
    return num >= low && num <= high && !slotSelectableForRequest(item, id);
  });
  if (busy) {
    toast(`所选范围包含${slotStatusText(busy)}机位 ${busy.slot}`, true);
    return;
  }
  state.rackSlotPick[id] = { start: pick.start, end: slot };
  form.querySelector('[data-rack-slot-input]').value = slotRangeValue(pick.start, slot);
  renderRackSlotPicker(id);
}

async function autoAssignRackIps(id) {
  const form = rackApprovalFormById(id);
  if (!form) return;
  const body = {
    request_id: id,
    '所在机房': form.elements['所在机房']?.value || '',
    '所属机柜': form.elements['所属机柜']?.value || '',
  };
  try {
    const data = await api('/api/rack-requests/auto-ip', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    Object.entries(data.ips || {}).forEach(([field, value]) => {
      if (form.elements[field]) form.elements[field].value = value;
    });
    toast('自动分配 IP 已完成');
  } catch (e) {
    toast(e.message, true);
  }
}

function reviewEditor(c) {
  if (c.operation === '删除') return '<span class="muted">无</span>';
  if (c.status !== 'pending') return pretty(c.new_data);
  return `<div class="review-edit" data-change-id="${esc(c.id)}">${c.meta.headers.map(h => {
    const readonly = c.entity !== 'customers' && c.meta.key.includes(h) ? ' readonly' : '';
    return `<label${fieldLabelClass(h)}>${esc(h)}${readonly ? ' *' : ''}${textFieldInput(h, (c.new_data || {})[h] || '', readonly)}</label>`;
  }).join('')}</div>`;
}

function collectReviewData(id) {
  const form = document.querySelector(`.review-edit[data-change-id="${id}"]`);
  return form ? Object.fromEntries([...form.querySelectorAll('input,textarea')].map(input => [input.name, input.value])) : undefined;
}

function selectedChangeIds() {
  return $$('.change-select:checked').map(input => input.dataset.id).filter(Boolean);
}

function selectedRackIds() {
  return $$('.rack-select:checked').map(input => input.dataset.id).filter(Boolean);
}

function activeSelectionInputs() {
  return isRackReviewMode() ? $$('.rack-select') : $$('.change-select');
}

function updateChangeSelection() {
  const inputs = activeSelectionInputs();
  const selected = inputs.filter(input => input.checked).length;
  const total = inputs.length;
  const selectAll = $("#selectAllChanges");
  if (selectAll) {
    selectAll.checked = total > 0 && selected === total;
    selectAll.indeterminate = selected > 0 && selected < total;
  }
  const count = $('#selectedChangeCount');
  if (count) count.textContent = `已选 ${selected} 条`;
  ['#bulkRejectBtn', '#bulkApproveBtn', '#bulkExportBtn'].forEach(selector => {
    const btn = $(selector);
    if (btn) btn.disabled = selected === 0;
  });
}

function swapChangeCard(c) {
  const payload = c.new_data || {};
  const selfNew = payload.self || {};
  const selfFrom = payload.self_from || {};
  const target = payload.target || {};
  const targetFrom = target.from || {};
  const kindLabel = { official: '已实施', pending_change: '待审核', rack_request: '待实施' }[target.kind] || (target.kind || '');
  const actions = c.status === 'pending'
    ? `<div class="review-actions"><button class="btn danger" onclick="review('${c.id}','reject')">驳回</button><button class="btn primary" onclick="review('${c.id}','approve')">通过交换</button></div>`
    : '';
  const selector = c.status === 'pending' ? `<label class="change-picker"><input class="change-select" type="checkbox" data-id="${esc(c.id)}"> 选择</label>` : '';
  const slotText = (loc, slot) => `${esc(loc.room || '')} / ${esc(loc.cabinet || '')} / 第 ${esc(slot || '')} 行`;
  return `<article class="review-card swap-card">${selector}<div class="review-top"><span class="tag swap">交换机位</span><strong>${esc(c.entity_label)} · ${esc(c.record_key)}</strong><span class="review-time">${esc(c.submitter)} · ${esc(c.submitted_at)}</span></div>
    <div class="swap-grid">
      <div class="swap-side"><b>${esc(c.record_key)}</b><div class="muted">原位置</div><div>${slotText(selfFrom, selfFrom.slot)}</div><div class="swap-arrow">↓ 迁往</div><div>${slotText(selfNew, selfNew['所属机位'])}</div></div>
      <div class="swap-side"><b>${esc(target.key || '—')} <span class="muted">（${esc(kindLabel)}）</span></b><div class="muted">原位置</div><div>${slotText(targetFrom, targetFrom.slot)}</div><div class="swap-arrow">↓ 迁往</div><div>${slotText(selfFrom, selfFrom.slot)}</div></div>
    </div>
    ${c.reject_reason ? `<p class="muted">驳回原因：${esc(c.reject_reason)}</p>` : ''}${actions}</article>`;
}

function changeCard(c) {
  if (c.operation === '交换机位') return swapChangeCard(c);
  const actions = c.status === 'pending' ? `<div class="review-actions"><button class="btn danger" onclick="review('${c.id}','reject')">驳回</button><button class="btn primary" onclick="review('${c.id}','approve')">通过并合并</button></div>` : '';
  const selector = c.status === 'pending' ? `<label class="change-picker"><input class="change-select" type="checkbox" data-id="${esc(c.id)}"> 选择</label>` : '';
  return `<article class="review-card">${selector}<div class="review-top"><span class="tag ${c.operation === '删除' ? 'delete' : ''}">${esc(c.operation)}</span><strong>${esc(c.entity_label)} · ${esc(c.record_key)}</strong><span class="review-time">${esc(c.submitter)} · ${esc(c.submitted_at)}</span></div><div class="diff"><div class="diff-box"><b>当前正式数据</b>${pretty(c.current_data)}</div><div class="diff-arrow">→</div><div class="diff-box"><b>审批后数据</b>${reviewEditor(c)}</div></div>${c.reject_reason ? `<p class="muted">驳回原因：${esc(c.reject_reason)}</p>` : ''}${actions}</article>`;
}

function versionCard(v) {
  return `<article class="review-card"><div class="review-top"><span class="tag">${esc(v.version_code)}</span><strong>${esc(v.entity_label)} · ${esc(v.operation)} · ${esc(v.record_key)}</strong><span class="review-time">${esc(v.reviewer)} · ${esc(v.created_at)}</span></div><p class="muted">对应审核申请：${esc(v.change_id)}。该版本完整保存了当时的三份正式 Excel。</p><div class="review-actions"><a class="btn ghost" href="/api/versions/${v.id}/cabinets/download">下载机柜表</a><a class="btn ghost" href="/api/versions/${v.id}/customers/download">下载客户表</a><a class="btn primary" href="/api/versions/${v.id}/servers/download">下载服务器表</a></div></article>`;
}

function todayDateText() {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function serverDraftFromRackRequest(item) {
  const data = item.request_data || {};
  const stageData = item.stage_data || {};
  // 变更请求以现行服务器记录为底（请求里只带部分字段，留空不代表清空）
  const draft = { ...(item.base_data || {}) };
  [data, stageData].forEach(source => {
    Object.entries(source || {}).forEach(([key, value]) => {
      if (String(value ?? '').trim()) draft[key] = value;
    });
  });
  // 上架时间：提交上下架请求时自动等于提交日期；分配/实施阶段改过就以改过的为准
  const submittedDate = toDateInputValue(item.submitted_at) || todayDateText();
  return {
    ...draft,
    '客户id': stageData['客户id'] || data['客户id'] || draft['客户id'] || '',
    '客户名称': stageData['客户名称'] || data['客户名称'] || draft['客户名称'] || '',
    '所在机房': stageData['所在机房'] || data['所在机房'] || draft['所在机房'] || '',
    '所属机柜': stageData['所属机柜'] || draft['所属机柜'] || '',
    '所属机位': stageData['所属机位'] || draft['所属机位'] || '',
    '上架时间': toDateInputValue(stageData['上架时间']) || toDateInputValue(draft['上架时间']) || submittedDate,
  };
}

function roomCabinetsForRackRequest(item) {
  const roomName = item.stage_data?.['所在机房'] || item['所在机房'] || item.request_data?.['所在机房'] || item.base_data?.['所在机房'] || '';
  const room = (state.rackApprovalOptions.rooms || []).find(x => x.name === roomName);
  return room?.cabinets || [];
}

function rackApprovalForm(item) {
  // 上架：机位IP分配 → 具体实施；变更：直接进具体实施，表单以现行记录为底
  if (item.status !== 'pending' || !['上架', '变更'].includes(item.request_type)) return '';
  const draft = serverDraftFromRackRequest(item);
  const textFields = SERVER_APPROVAL_HEADERS.filter(h => !['所在机房', '所属机柜', '所属机位'].includes(h));
  const cabinets = roomCabinetsForRackRequest(item);
  const cabinetOptions = cabinets.map(cabinet => `<option value="${esc(cabinet.name)}"${cabinet.name === draft['所属机柜'] ? ' selected' : ''}>${esc(cabinet.name)}</option>`).join('');
  const fields = textFields.map(field => {
    // 变更请求按序列号定位，序列号不可改（后端也会强制保留原值）
    const lockedForChange = item.request_type === '变更' && field === '序列号';
    const readonly = lockedForChange || (!isAdmin() && ['序列号', '客户id', '客户名称'].includes(field)) ? ' readonly' : '';
    if (field === '客户id' || field === '客户名称') {
      return `<label>${esc(field)}${customerInput(field, draft[field] || '', readonly)}</label>`;
    }
    return `<label${fieldLabelClass(field)}>${esc(field)}${textFieldInput(field, draft[field] || '', readonly)}</label>`;
  }).join('');
  const approveText = state.reviewMode === 'allocation'
    ? '完成服务器机位IP分配'
    : item.request_type === '变更' ? '完成变更并写入正式表' : '完成具体实施';
  const autoIpButton = state.reviewMode === 'allocation' ? '<button class="btn ghost" type="button" data-rack-auto-ip>自动分配 IP</button>' : '';
  const roomReadonly = !isAdmin() ? ' readonly' : '';
  const slotReadonly = !isAdmin() ? ' readonly' : '';
  return `<form class="rack-approval-form form-grid" data-rack-approval-id="${esc(item.id)}" autocomplete="off">
    ${fields}
    <label>所在机房<input name="所在机房" value="${esc(draft['所在机房'])}"${roomReadonly}></label>
    <label>所属机柜 *<select name="所属机柜" data-rack-cabinet>${cabinetOptions}</select></label>
    <label>所属机位 *<input name="所属机位" value="${esc(draft['所属机位'])}" data-rack-slot-input${slotReadonly}></label>
    <div class="slot-picker" data-rack-slot-picker></div>
    <div class="takeover-notice wide" data-rack-takeover-notice hidden></div>
    <div class="review-actions wide">${autoIpButton}<button class="btn danger" type="button" data-rack-action="reject">驳回</button><button class="btn primary" type="button" data-rack-action="approve">${approveText}</button></div>
  </form>`;
}

// 下架请求的现场核对字段：机房人员靠这几项才知道要拔哪台机器
const RACK_LOCATION_FIELDS = ['客户id', '客户名称', '所属机柜', '所属机位', '管理ip', '交易ip', '带外ip', '归属单位', '负责人', '上架时间', '品牌', '型号', '用途分类', '用途'];

function rackLocationSource(item) {
  const stage = item.stage_data || {};
  const base = item.base_data || {};
  // 已实施：以实施时留档的 stage_data 为准；未实施：看正式表现行记录
  if (item.status !== 'pending' && Object.keys(stage).length) return { data: stage, archived: true };
  return { data: base, archived: false };
}

function rackLocationBlock(item) {
  const hasForm = item.status === 'pending' && ['上架', '变更'].includes(item.request_type);
  if (hasForm) return ''; // 上架/变更在实施阶段有可编辑表单，不需要只读块
  const { data: source, archived } = rackLocationSource(item);
  const rows = RACK_LOCATION_FIELDS.filter(field => String(source[field] ?? '').trim());
  if (!rows.length) {
    // 只有下架需要无条件提示；上架/变更没有数据时干脆不显示，避免噪音
    if (item.request_type !== '下架') return '';
    const serial = item['序列号'] || item.request_data?.['序列号'] || '';
    return `<div class="rack-location missing"><b>登记信息</b><p>正式表里没有序列号 ${esc(serial)} 的服务器记录（可能已被删除或已下架），无法带出机柜 / 机位 / IP。请先核对序列号，或到回收站确认是否已经下架。</p></div>`;
  }
  const title = archived ? '下架时登记信息（留档）' : '当前登记信息（只读）';
  const body = rows.map(field => {
    // 上架时间在 Excel 里可能存成 2026/10/14，统一显示成 YYYY-MM-DD
    const raw = source[field];
    const value = isDateField(field) ? (toDateInputValue(raw) || raw) : raw;
    return `<div class="kv"><span>${esc(field)}</span><b>${esc(value)}</b></div>`;
  }).join('');
  return `<div class="rack-location"><b>${title}</b><div class="kv-grid">${body}</div></div>`;
}

function rackRequestDetails(item) {
  const fields = ['上下架需求', '防火墙白名单', '是否重装系统', '初始密码', '备注'];
  const data = item.request_data || {};
  const details = Object.fromEntries(fields.map(field => [field, data[field] || '']).filter(([, value]) => String(value).trim()));
  return pretty(details);
}

function rackReviewCard(item) {
  const actions = item.status === 'pending' && item.request_type !== '上架' ? `<div class="review-actions" data-rack-approval-id="${esc(item.id)}"><button class="btn danger" type="button" data-rack-action="reject">驳回</button><button class="btn primary" type="button" data-rack-action="approve">完成具体实施</button></div>` : '';
  const picker = item.status === 'pending' ? `<label class="change-picker"><input class="rack-select" type="checkbox" data-id="${esc(item.id)}"> 选择</label>` : '';
  const customer = item['客户名称'] || item['客户id'] || '';
  const expanded = state.rackReviewExpanded.includes(item.id);
  const head = `<div class="review-top rack-request-head" data-rack-expand-id="${esc(item.id)}" title="点击展开/收起"><span class="tag">${esc(item.request_type)}</span><strong>${esc(item['序列号'])} · ${esc(item['所在机房'] || '未指定机房')}${customer ? ' · ' + esc(customer) : ''}</strong><span class="rack-caret">${expanded ? '▾' : '▸'}</span></div>`;
  const body = `<div class="rack-request-body"${expanded ? '' : ' hidden'}>${rackLocationBlock(item)}<div class="diff compact"><div class="diff-box"><b>原请求补充信息</b>${rackRequestDetails(item)}</div></div>${attachmentPanelHtml(item['序列号'], item.id, 'rackReview')}${rackApprovalForm(item)}${item.reject_reason ? `<p class="muted">驳回原因：${esc(item.reject_reason)}</p>` : ''}${actions}</div>`;
  return `<article class="review-card rack-request-card">${picker}${head}${body}</article>`;
}

function rackSubmitterCard(item) {
  const encoded = encodeURIComponent(JSON.stringify(item.request_data || {}));
  const submitText = item.status === 'rejected' ? '修改后重新提交' : '修改';
  const actions = item.status === 'pending'
    ? `<div class="review-actions"><button class="btn ghost" onclick="editRackRequest('${item.id}','${encoded}')">${submitText}</button><button class="btn danger" onclick="withdrawRackRequest('${item.id}')">撤回</button></div>`
    : item.status === 'rejected'
      ? `<div class="review-actions"><button class="btn primary" onclick="editRackRequest('${item.id}','${encoded}')">${submitText}</button></div>`
      : '';
  const customer = item['客户名称'] || item['客户id'] || '';
  const expanded = state.rackRequestExpanded.includes(item.id);
  const head = `<div class="review-top rack-request-head" data-rack-expand-id="${esc(item.id)}" title="点击展开/收起"><span class="tag">${esc(item.request_type)}</span><strong>${esc(item['序列号'])} · ${esc(item['所在机房'] || '未指定机房')}${customer ? ' · ' + esc(customer) : ''}</strong><span class="review-time">${esc(item.submitted_at)}</span><span class="rack-caret">${expanded ? '▾' : '▸'}</span></div>`;
  const body = `<div class="rack-request-body"${expanded ? '' : ' hidden'}>${rackLocationBlock(item)}<div class="diff"><div class="diff-box"><b>请求内容</b>${pretty(item.request_data)}</div></div>${attachmentPanelHtml(item['序列号'], item.id, 'rackRequest')}${item.reject_reason ? `<p class="muted">驳回原因：${esc(item.reject_reason)}</p>` : ''}${actions}</div>`;
  return `<article class="review-card rack-request-card">${head}${body}</article>`;
}

function hasTextSelection() {
  const sel = window.getSelection?.();
  return !!(sel && !sel.isCollapsed && sel.toString().trim());
}

function bindExpandToggles(selector, listKey) {
  $$(selector).forEach(head => {
    head.onclick = () => {
      if (hasTextSelection()) return;
      const id = head.dataset.rackExpandId;
      const body = head.parentElement.querySelector('.rack-request-body');
      const caret = head.querySelector('.rack-caret');
      body.hidden = !body.hidden;
      caret.textContent = body.hidden ? '▸' : '▾';
      if (body.hidden) state[listKey] = state[listKey].filter(x => x !== id);
      else if (!state[listKey].includes(id)) state[listKey].push(id);
    };
  });
}

function bindRackRequestExpand() {
  bindExpandToggles('#rackRequestList .rack-request-head', 'rackRequestExpanded');
}

function bindRackReviewExpand() {
  bindExpandToggles('#reviewList .rack-request-head', 'rackReviewExpanded');
}

function renderRackRequestFilters() {
  const container = $('#rackRequestFilterRows');
  if (!container) return;
  const rows = state.rackRequestFilters.length ? state.rackRequestFilters : [{ field: RACK_REVIEW_FILTER_FIELDS[0], pattern: '' }];
  container.innerHTML = rows.map((filter, index) => `<div class="filter-row rack-request-filter-row" data-index="${index}">${fieldComboHtml(filter.field, RACK_REVIEW_FILTER_FIELDS)}<input data-pattern value="${esc(filter.pattern || '')}" placeholder="输入筛选内容"><button class="mini delete" type="button" onclick="removeRackRequestFilter(${index})">删除</button></div>`).join('');
}

function collectRackRequestFilters() {
  return $$('#rackRequestFilterRows .rack-request-filter-row').map(row => {
    const field = comboValue(row.querySelector('[data-combo]'));
    const pattern = row.querySelector('[data-pattern]')?.value.trim() || '';
    return { field, pattern };
  }).filter(item => item.field && item.pattern);
}

window.removeRackRequestFilter = index => {
  state.rackRequestFilters = collectRackRequestFilters();
  state.rackRequestFilters.splice(index, 1);
  renderRackRequestFilters();
  renderRackRequestList();
};

function rackRequestSearchValue(item, field) {
  const data = item.request_data || {};
  return String(data[field] ?? item[field] ?? '');
}

function filteredRackRequests() {
  const filters = collectRackRequestFilters();
  state.rackRequestFilters = filters;
  if (!filters.length) return state.rackRequests;
  return state.rackRequests.filter(item => filters.every(filter => rackRequestSearchValue(item, filter.field).includes(filter.pattern)));
}

function rackRequestEmptyText() {
  if (state.rackRequestStatus === 'rejected') return '当前没有已驳回上下架请求';
  if (state.rackRequestStatus === 'approved') return '当前没有已通过上下架请求';
  return '当前没有待审核上下架请求';
}

function renderRackRequestList() {
  const rows = filteredRackRequests();
  $('#rackRequestList').innerHTML = rows.length ? rows.map(rackSubmitterCard).join('') : `<div class="card empty">${rackRequestEmptyText()}</div>`;
  bindRackRequestExpand();
  hydrateAttachmentPanels($('#rackRequestList'));
}

function updateRackRequestStatusTabs() {
  $$('[data-rack-request-status]').forEach(button => {
    button.classList.toggle('active', button.dataset.rackRequestStatus === state.rackRequestStatus);
  });
  const rejected = state.rackRequestStatus === 'rejected';
  const approved = state.rackRequestStatus === 'approved';
  const title = $('#rackRequestListTitle');
  const hint = $('#rackRequestListHint');
  if (title) title.textContent = approved ? '我的已通过请求' : rejected ? '我的已驳回请求' : '我的待审核请求';
  if (hint) hint.textContent = approved ? '仅展示当前用户提交且已通过的上下架请求' : rejected ? '修改后可重新提交，重新提交后会再次进入审核流程' : '仅展示当前用户提交且尚未进入审批流的请求';
  const searchPanel = $('#rackRequestSearchPanel');
  if (searchPanel) $('#rackRequestSearchPanel').style.display = 'flex';
  renderRackRequestFilters();
}

async function loadRackRequests() {
  if (!$('#rackRequestList')) return;
  await loadCustomerOptions();
  updateRackRequestStatusTabs();
  const d = await api(`/api/rack-requests?status=${state.rackRequestStatus}&scope=submitted`);
  state.rackRequests = d.requests;
  await loadAttachmentsFor(d.requests.map(item => item['序列号']));
  renderRackRequestList();
}

// 下架/变更按序列号定位已有服务器：客户id / 客户名称 / 机房以正式表为准，
// 输入序列号就自动带出，不用手填（后端也会兜底补齐，但用户看不到就很困惑）。
let rackAutofillTimer = 0;
let rackAutofillMiss = '';

// 下架不允许顺手改客户/机房（后端也会拒绝）：这三项直接锁成只读，按正式表带出
function syncRackOffFieldLocks() {
  const form = $('#rackRequestForm');
  if (!form) return;
  const locked = form.elements['请求类型']?.value === '下架';
  ['客户id', '客户名称', '所在机房'].forEach(name => {
    const field = form.elements[name];
    if (!field) return;
    field.readOnly = locked;
    field.title = locked ? '下架请求不允许改客户与机房，按正式表自动带出' : '';
  });
}

async function autofillRackOffFields() {
  const form = $('#rackRequestForm');
  if (!form) return;
  const apply = (name, value) => {
    const field = form.elements[name];
    if (field && field.value !== value) field.value = value;
  };
  const serialInput = form.elements['序列号'];
  const serial = (serialInput?.value || '').trim();
  const type = form.elements['请求类型']?.value;
  if (!serial) {
    rackAutofillMiss = '';
    // 下架时序列号清空：别把上架那边填的客户信息留在表单里
    if (type === '下架') ['客户id', '客户名称', '所在机房'].forEach(name => apply(name, ''));
    return;
  }
  // 上架是新机器，正式表里没有可带出的记录
  if (type === '上架') {
    rackAutofillMiss = '';
    return;
  }
  let server = null;
  try {
    // 用正式表（official）：待审核变更的预览值不能拿来当下架的客户信息，
    // 后端校验也是按正式表比对的
    const data = await api('/api/servers?record_state=official');
    // 请求期间序列号又改了：丢掉这次结果，避免把上一台机器的客户写到新序列号上
    if ((serialInput.value || '').trim() !== serial) return;
    server = (data.records || []).find(row => row['序列号'] === serial);
  } catch (e) {
    toast(e.message, true);
    return;
  }
  if (!server) {
    // 正式表没有这台机器：清掉可能残留的上一台客户信息，并只提示一次
    ['客户id', '客户名称', '所在机房'].forEach(name => apply(name, ''));
    if (rackAutofillMiss !== serial) {
      rackAutofillMiss = serial;
      toast(`正式表里没有序列号 ${serial} 的服务器，请先核对序列号`, true);
    }
    return;
  }
  rackAutofillMiss = '';
  apply('客户id', server['客户id'] || '');
  apply('客户名称', server['客户名称'] || '');
  apply('所在机房', server['所在机房'] || '');
}

async function submitRackRequest(event) {
  event.preventDefault();
  const fileInput = $('#rackRequestFiles');
  const files = [...(fileInput?.files || [])];
  try {
    const row = Object.fromEntries(new FormData(event.target));
    const url = state.rackEditing ? `/api/rack-requests/${state.rackEditing}/update` : '/api/rack-requests';
    const body = state.rackEditing ? { request_data: row } : row;
    const d = await api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    toast(d.message);
    // 请求建立后再上传资料：此时序列号在该用户可见范围内，资料随序列号长期留存
    const serial = String(row['序列号'] || '').trim();
    if (files.length && serial) {
      const requestId = d.request_id || state.rackEditing || '';
      try {
        const up = await uploadAttachmentFiles(serial, requestId, files, 'rack-request');
        toast(`${d.message}，${up.message}`);
      } catch (e) {
        toast(`${d.message}，但资料上传失败：${e.message}`, true);
      }
      if (fileInput) fileInput.value = '';
    }
    resetRackRequestForm();
    state.rackRequestStatus = 'pending';
    state.rackRequestFilters = [];
    await loadRackRequests();
  } catch (e) {
    toast(e.message, true);
  }
}

async function importRackRequests(event) {
  const input = event.target;
  const file = input.files?.[0];
  if (!file) return;
  try {
    const body = new FormData();
    body.append('file', file);
    const d = await api('/api/rack-requests/import', { method: 'POST', body });
    toast(d.message);
    resetRackRequestForm();
    await loadRackRequests();
  } catch (e) {
    if (e.data && Array.isArray(e.data.details) && e.data.details.length) {
      alert(`${e.message}\n\n${formatImportErrorDetails(e.data.details)}`);
    }
    toast(e.message, true);
  } finally {
    input.value = '';
  }
}

// 请求表里的多值字段复用 servers 的候选池（接入行情 / 接入柜台语义一致）
const RACK_TAG_FIELDS = ['接入行情', '接入柜台'];

function renderRackTagFields() {
  const box = $('#rackTagFields');
  if (!box) return;
  box.innerHTML = RACK_TAG_FIELDS
    .map(field => `<label class="rack-tag-field">${esc(field)}${tagFieldHtml(field, '', false)}</label>`)
    .join('');
}

function resetRackTagFields() {
  const box = $('#rackTagFields');
  if (!box) return;
  RACK_TAG_FIELDS.forEach(field => setTags(box.querySelector(`[data-tag-field="${field}"]`), []));
}

function resetRackRequestForm() {
  const form = $('#rackRequestForm');
  if (form) form.reset();
  resetRackTagFields();
  syncRackOffFieldLocks();
  rackAutofillMiss = '';
  state.rackEditing = null;
  const submit = $('#rackRequestSubmitBtn');
  const cancel = $('#rackRequestCancelEditBtn');
  if (submit) submit.textContent = '提交上下架请求';
  if (cancel) cancel.hidden = true;
}

function editRackRequest(id, encoded) {
  const data = JSON.parse(decodeURIComponent(encoded));
  const form = $('#rackRequestForm');
  if (!form) return;
  state.rackEditing = id;
  Object.entries(data).forEach(([key, value]) => {
    if (isTagField(key)) {
      const box = form.querySelector(`[data-tag-field="${key}"]`);
      if (box) setTags(box, splitTags(value));
      return;
    }
    const field = form.elements[key];
    if (field) field.value = value;
  });
  $('#rackRequestSubmitBtn').textContent = state.rackRequestStatus === 'rejected' ? '重新提交上下架请求' : '保存上下架请求';
  $('#rackRequestCancelEditBtn').hidden = false;
  bindCustomerInputs(form);
  syncRackOffFieldLocks();
  form.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function withdrawRackRequest(id) {
  if (!confirm('确认撤回这条上下架请求？撤回后需要重新提交。')) return;
  try {
    const d = await api(`/api/rack-requests/${id}/withdraw`, { method: 'POST' });
    toast(d.message);
    if (state.rackEditing === id) resetRackRequestForm();
    await loadRackRequests();
  } catch (e) {
    toast(e.message, true);
  }
}

async function reviewRackRequest(id, action) {
  let reason = '';
  const body = { action };
  if (action === 'reject') {
    reason = prompt('请输入驳回原因：') || '';
    if (!reason) return;
    body.reason = reason;
  }
  const item = state.rackRequests.find(row => row.id === id);
  if (action === 'approve') {
    // 选中了已被占用的机位 => 显式声明占用意图，后端会把原服务器整台下架进回收站
    const owners = rackSelectedTakeoverOwners(id);
    if (owners.length) {
      const ok = confirm(
        `机位已被 ${owners.join('、')} 占用。\n继续将把该服务器整台下架并移入回收站，确定占用该机位？`
      );
      if (!ok) return;
      body.takeover = true;
    }
    if (item?.request_type === '上架') {
      body.server_data = collectRackApprovalData(id);
    }
  }
  try {
    const d = await api(`/api/rack-requests/${id}/review`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    toast(d.message);
    await loadChanges();
  } catch (e) {
    toast(e.message, true);
  }
}

/* ==== 回收站 ====
   下架 / 删除 / 机位被占用的服务器整行进回收站；记录里的整行字段都能改：
   「保存修改」只更新回收站里的这条记录（不上架、不做完整校验），
   「重新上架」才写回服务器表，并按机柜表校验客户 / 机位 / IP 占用。
   管理人员：全部记录，可手动登记（origin=manual）、改信息、重新上架、永久删除。
   机房人员：只看本机房，可改信息与重新上架；永久删除与手动登记仍归管理人员。
   业务人员：只读本单位（归属单位）的记录，不能改信息 / 重新上架 / 登记 / 删除。 */

// 回收站筛选字段：服务器整行字段（后端下发的 headers）+ 删除元信息，条件之间「与」；
// 第一项「全部字段」= 不选列、直接搜整行（找东西时最常用，所以放默认位）
function trashFilterFields() {
  return [TRASH_ALL_FIELDS, ...trashHeaders(), ...TRASH_EXTRA_FILTER_FIELDS];
}

function renderTrashFilters() {
  const container = $('#trashFilterRows');
  if (!container) return;
  const rows = state.trashFilters.length ? state.trashFilters : [{ field: trashFilterFields()[0], pattern: '' }];
  container.innerHTML = rows.map((filter, index) => `<div class="filter-row trash-filter-row" data-index="${index}">${fieldComboHtml(filter.field, trashFilterFields())}<input data-pattern value="${esc(filter.pattern || '')}" placeholder="输入筛选内容（支持 * ? 与正则）"><button class="mini delete" type="button" onclick="removeTrashFilter(${index})">删除</button></div>`).join('');
  bindTrashFilterInputs();
}

// 输入即筛：不用先点「查询」，边打字边收窄结果；输入框本身不重建，焦点不会丢
function bindTrashFilterInputs() {
  $$('#trashFilterRows [data-pattern]').forEach(input => {
    if (input.dataset.bound) return;
    input.dataset.bound = '1';
    input.addEventListener('input', () => renderTrash());
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') {
        event.preventDefault();
        renderTrash();
      }
    });
  });
}

function collectTrashFilters() {
  return $$('#trashFilterRows .trash-filter-row').map(row => {
    const field = comboValue(row.querySelector('[data-combo]'));
    const pattern = row.querySelector('[data-pattern]')?.value.trim() || '';
    return { field, pattern };
  }).filter(item => item.field && item.pattern);
}

// 「全部字段」= 整行快照（序列号/客户/机柜机位/IP…）+ 删除原因/人/时间，一并匹配
function trashSearchValue(item, field) {
  if (field === TRASH_ALL_FIELDS) {
    const parts = trashHeaders().map(name => String(item[name] ?? ''));
    parts.push(String(item.reason ?? ''), String(item.deleted_by ?? ''), String(item.deleted_at ?? ''));
    return parts.join('\n');
  }
  const aliases = { '删除原因': 'reason', '删除人': 'deleted_by', '删除时间': 'deleted_at' };
  const key = aliases[field] || field;
  return String(item[key] ?? '');
}

// 纯文本按子串（忽略大小写）；带 * ? 或正则语法时按模式匹配，与机柜统计页体验保持一致
function trashPatternMatch(value, pattern) {
  const text = String(value ?? '');
  const raw = String(pattern ?? '');
  if (!raw) return true;
  if (STATS_PATTERN_SYNTAX.test(raw)) return statsRegexTest(text, raw);
  return text.toLowerCase().includes(raw.toLowerCase());
}

function filteredTrash() {
  const filters = collectTrashFilters();
  state.trashFilters = filters;
  // 顶部快捷搜索先过一遍整行，再叠加字段条件（两者是「与」关系）
  const quick = (state.trashQuick || '').trim();
  const rows = quick
    ? state.trash.filter(item => trashPatternMatch(trashSearchValue(item, TRASH_ALL_FIELDS), quick))
    : state.trash;
  if (!filters.length) return rows;
  return rows.filter(item => filters.every(f => trashPatternMatch(trashSearchValue(item, f.field), f.pattern)));
}

window.removeTrashFilter = index => {
  state.trashFilters = collectTrashFilters();
  state.trashFilters.splice(index, 1);
  renderTrashFilters();
  renderTrash();
};

// 这些字段给个填写样例，避免手填格式错（后端仍按服务器表规则校验）
const TRASH_FIELD_HINTS = {
  '序列号': '可修改；改名后资料附件一起跟着走',
  '所在机房': '必须是机柜表已登记的机房',
  '所属机柜': '必须是该机房已登记的机柜',
  '所属机位': '区间格式，如 18-19',
  '管理ip': 'IPv4 或 CIDR，如 10.71.141.213/25',
  '交易ip': 'IPv4 或 CIDR',
  '带外ip': 'IPv4 或 CIDR',
};

function trashFieldInput(field, item) {
  const value = item[field] || '';
  if (field === '客户id' || field === '客户名称') {
    return `<label>${esc(field)}${customerInput(field, value)}</label>`;
  }
  const hint = TRASH_FIELD_HINTS[field];
  const extra = hint ? ` placeholder="${esc(hint)}"` : '';
  const required = field === '序列号' ? ' *' : '';
  return `<label${fieldLabelClass(field)}>${esc(field)}${required}${textFieldInput(field, value, extra)}</label>`;
}

function trashHeaders() {
  // 字段清单来自后端 /api/trash 的 headers（= 服务器表全部列），保证不脱节
  return (state.trashHeaders && state.trashHeaders.length) ? state.trashHeaders : SERVER_APPROVAL_HEADERS;
}

function trashDetails(item) {
  const details = Object.fromEntries(
    trashHeaders().map(field => [field, item[field] || '']).filter(([, value]) => String(value).trim())
  );
  return pretty(details);
}

function canPurgeTrash() {
  return state.trashCanManage !== false && isAdmin();
}

function canEditTrash() {
  return state.trashCanEdit !== false;
}

// 回收站里的机器可以重新发起上架申请（走审批流），而不是直接写回正式表；
// 有提交上下架请求权限的人都能用（管理人员 / 业务人员），机房人员走「重新上架」。
function canRequestFromTrash() {
  return hasCapability('submit_rack_request');
}

function trashCard(item) {
  const serial = item.serial_number || item['序列号'] || '';
  const customer = item['客户名称'] || item['客户id'] || '';
  const location = [item['所在机房'], item['所属机柜'], item['所属机位']].filter(Boolean).join(' / ');
  const manual = item.origin === 'manual';
  const expanded = state.trashExpanded.includes(item.id);
  const head = `<div class="review-top rack-request-head" data-trash-expand-id="${esc(item.id)}" title="点击展开/收起">${manual ? '<span class="tag">手动登记</span>' : ''}<strong>${esc(serial)}</strong><span class="muted">${esc(location || '未记录位置')}</span>${customer ? `<span class="muted">· ${esc(customer)}</span>` : ''}<span class="review-time">${esc(item.deleted_at || '')}${item.deleted_by ? ' · ' + esc(item.deleted_by) : ''}</span><span class="rack-caret">${expanded ? '▾' : '▸'}</span></div>`;

  // 只读视图（业务人员）：只展示整行快照，没有可编辑表单；但本单位的机器可以发起上架申请
  if (!canEditTrash()) {
    const readonly = manual
      ? '<div class="diff compact"><div class="diff-box"><b>手动登记</b><p class="muted">这条记录信息尚未补齐。</p></div></div>'
      : `<div class="diff compact"><div class="diff-box">${trashDetails(item)}</div></div>`;
    const requestBtn = canRequestFromTrash()
      ? '<button class="btn primary" type="button" data-trash-action="rack-request">提交上架请求</button>'
      : '';
    const body = `<div class="rack-request-body"${expanded ? '' : ' hidden'}>
      ${readonly}
      ${item.reason ? `<p class="muted">来源：${esc(item.reason)}</p>` : ''}
      <div class="review-actions wide">${requestBtn}</div>
      <p class="muted">当前账号对回收站为只读权限，如需修改或重新上架请联系管理人员或机房人员。${requestBtn ? '「提交上架请求」会先带入这台机器的信息，由你确认后走审批。' : ''}</p>
    </div>`;
    return `<article class="review-card rack-request-card" data-trash-id="${esc(item.id)}">${head}${body}</article>`;
  }

  const inputs = trashHeaders().map(field => trashFieldInput(field, item)).join('');
  const recordBlock = manual
    ? '<div class="diff compact"><div class="diff-box"><b>手动登记</b><p class="muted">这条记录只有序列号，补齐下面任意字段后可以先「保存修改」，也可以直接「重新上架」。</p></div></div>'
    : `<details class="diff compact"><summary><b>删除时记录（只读）</b></summary><div class="diff-box">${trashDetails(item)}</div></details>`;
  const purgeBtn = canPurgeTrash()
    ? '<button class="btn danger" type="button" data-trash-action="purge">永久删除</button>'
    : '';
  const requestBtn = canRequestFromTrash()
    ? '<button class="btn" type="button" data-trash-action="rack-request">提交上架请求</button>'
    : '';
  const hint = canPurgeTrash()
    ? '「保存修改」只更新回收站里的这条记录，不会上架；「重新上架」立即写回服务器表（校验客户已登记、机房机柜机位在范围内、机位与 IP 未占用），不走审批；「提交上架请求」则把信息带入上下架请求、走审批流。改序列号时该序列号的资料附件会一起迁到新序列号。永久删除会连带清掉资料附件，不可恢复。'
    : '「保存修改」只更新回收站里的这条记录，不会上架；「重新上架」立即写回服务器表（校验客户已登记、机房机柜机位在范围内、机位与 IP 未占用），不走审批；「提交上架请求」则把信息带入上下架请求、走审批流。冲突时请先补登客户或腾出机位。';
  const body = `<div class="rack-request-body"${expanded ? '' : ' hidden'}>
    ${recordBlock}
    ${item.reason ? `<p class="muted">来源：${esc(item.reason)}</p>` : ''}
    <div class="trash-restore-form form-grid" data-trash-restore="${esc(item.id)}">
      ${inputs}
      <div class="review-actions wide">
        <button class="btn" type="button" data-trash-action="save">保存修改</button>
        <button class="btn primary" type="button" data-trash-action="restore">重新上架</button>
        ${requestBtn}
        ${purgeBtn}
      </div>
    </div>
    <p class="muted">${hint}</p>
  </div>`;
  return `<article class="review-card rack-request-card" data-trash-id="${esc(item.id)}">${head}${body}</article>`;
}

function renderTrash() {
  const box = $('#trashList');
  if (!box) return;
  const rows = filteredTrash();
  const total = (state.trash || []).length;
  const searching = !!(String(state.trashQuick || '').trim() || state.trashFilters.length);
  const emptyText = searching
    ? `没有匹配的服务器（回收站共 ${total} 条，清空搜索条件可查看全部）`
    : '回收站里没有服务器';
  box.innerHTML = rows.length ? rows.map(trashCard).join('') : `<div class="card empty">${emptyText}</div>`;
  bindTrashActions();
  refreshTrashBadge();
}

function refreshTrashBadge() {
  const badge = $('#trashBadge');
  if (!badge) return;
  const count = (state.trash || []).length;
  badge.textContent = String(count);
  badge.hidden = count === 0;
}

function bindTrashActions() {
  $$('#trashList [data-trash-expand-id]').forEach(head => {
    head.onclick = () => {
      if (hasTextSelection()) return;
      const id = head.dataset.trashExpandId;
      const body = head.parentElement.querySelector('.rack-request-body');
      const caret = head.querySelector('.rack-caret');
      body.hidden = !body.hidden;
      caret.textContent = body.hidden ? '▸' : '▾';
      if (body.hidden) state.trashExpanded = state.trashExpanded.filter(x => x !== id);
      else if (!state.trashExpanded.includes(id)) state.trashExpanded.push(id);
    };
  });
  $$('#trashList [data-trash-action]').forEach(button => {
    // 编辑视图的操作按钮在 [data-trash-restore] 里，只读视图没有表单，统一从卡片取 id
    const card = button.closest('[data-trash-id]');
    const id = card?.dataset.trashId || button.closest('[data-trash-restore]')?.dataset.trashRestore;
    if (!id) return;
    const action = button.dataset.trashAction;
    button.onclick = () => {
      if (action === 'restore') return restoreTrashItem(id, button);
      if (action === 'save') return saveTrashItem(id, button);
      if (action === 'rack-request') return prefillRackRequestFromTrash(id);
      return purgeTrashItem(id);
    };
  });
  // 客户id / 客户名称 双向联动（datalist 选项由 loadTrash 预先加载）
  $$('#trashList [data-trash-restore]').forEach(form => bindCustomerInputs(form));
}

function bindTrashAddForm() {
  const form = $('#trashAddForm');
  if (!form || form.dataset.bound) return;
  form.dataset.bound = '1';
  form.onsubmit = async event => {
    event.preventDefault();
    const serial = (form.querySelector('#trashAddSerial')?.value || '').trim();
    if (!serial) {
      toast('序列号不能为空', true);
      return;
    }
    try {
      const d = await api('/api/trash', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 序列号: serial }),
      });
      toast(d.message);
      form.reset();
      await loadTrash();
    } catch (e) {
      toast(e.message, true);
    }
  };
}

async function loadTrash() {
  if (!$('#trashList')) return;
  bindTrashAddForm();
  try {
    // 客户 datalist 与标签候选池：回收站表单要能编辑整行字段，先把选项备好
    await Promise.all([
      loadCustomerOptions().catch(() => {}),
      Object.keys(state.fieldOptions || {}).length ? null : loadFieldOptions(),
    ]);
    const d = await api('/api/trash');
    state.trash = d.items || [];
    state.trashHeaders = d.headers || [];
    state.trashCanManage = d.can_manage !== false;
    state.trashCanEdit = d.can_edit !== false;
    // 手动登记只有管理人员能做，机房人员/业务人员看到表单只会 403
    const addForm = $('#trashAddForm');
    if (addForm) addForm.hidden = !canPurgeTrash();
    renderTrashFilters();
    renderTrash();
  } catch (e) {
    toast(e.message, true);
  }
}

// 回收站表单取值：整行字段（含 textarea / select；标签字段的值在 hidden input 里）
function trashFormData(form) {
  if (!form) return {};
  return Object.fromEntries(
    [...form.querySelectorAll('input[name], textarea[name], select[name]')]
      .map(el => [el.name, String(el.value ?? '').trim()])
  );
}

async function saveTrashItem(id, button) {
  const form = button.closest('[data-trash-restore]');
  button.disabled = true;
  try {
    const d = await api(`/api/trash/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ server_data: trashFormData(form) }),
    });
    toast(d.message);
    // 保存后仍留在回收站：保持这张卡片展开，别让用户重新找
    if (!state.trashExpanded.includes(id)) state.trashExpanded.push(id);
    await loadTrash();
  } catch (e) {
    toast(e.message, true);
  } finally {
    button.disabled = false;
  }
}

async function restoreTrashItem(id, button) {
  const form = button.closest('[data-trash-restore]');
  const serverData = trashFormData(form);
  try {
    const d = await api(`/api/trash/${id}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ server_data: serverData }),
    });
    toast(d.message);
    state.trashExpanded = state.trashExpanded.filter(x => x !== id);
    await loadTrash();
  } catch (e) {
    toast(e.message, true);
  }
}

// 回收站 → 上架请求：把这台机器的信息带进「上下架请求」表单并跳过去，
// 用户确认（或补齐是否重装系统 / 初始密码）后照常提交，走审批流。
// 这里不写正式表、也不删回收站记录——上架实施完成后，后端会清掉同序列号的快照。
const TRASH_TO_RACK_FIELDS = ['序列号', '品牌', '型号', 'CPU型号', '网卡', '服务器成本(万)', '资源申请编号', '是否液冷', '客户id', '客户名称', '所在机房', '防火墙白名单', '备注'];

function prefillRackRequestFromTrash(id) {
  const item = (state.trash || []).find(row => row.id === id);
  if (!item) return;
  const navBtn = document.querySelector('.nav-item[data-page="rackRequests"]');
  if (navBtn) openPage(navBtn);
  resetRackRequestForm();
  const form = $('#rackRequestForm');
  if (!form) return;
  form.elements['请求类型'].value = '上架';
  TRASH_TO_RACK_FIELDS.forEach(name => {
    const field = form.elements[name];
    if (field) field.value = item[name] ?? '';
  });
  // 多值标签字段（接入行情 / 接入柜台）是 hidden input + 标签块，直接赋值不生效
  RACK_TAG_FIELDS.forEach(field => {
    const box = form.querySelector(`[data-tag-field="${field}"]`);
    if (box) setTags(box, splitTags(item[field]));
  });
  syncRackOffFieldLocks();
  bindCustomerInputs(form);
  const serial = item['序列号'] || item.serial_number || '';
  try { form.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch {}
  toast(`已带入回收站里的 ${serial}，确认信息后提交上架请求`);
}

async function purgeTrashItem(id) {
  const item = (state.trash || []).find(row => row.id === id) || {};
  const serial = item.serial_number || item['序列号'] || '';
  if (!confirm(`永久删除序列号 ${serial}？\n该操作不可恢复，并会连带删除它的全部资料附件。`)) return;
  try {
    const d = await api(`/api/trash/${id}`, { method: 'DELETE' });
    toast(d.message);
    state.trashExpanded = state.trashExpanded.filter(x => x !== id);
    await loadTrash();
  } catch (e) {
    toast(e.message, true);
  }
}

// ---------------------------------------------------------------- 服务器资料（附件）
// 资料按「序列号」归属：上下架请求 / 机位IP分配 / 具体实施 / 服务器信息表看到的是同一份档案。
// 资料不进 Excel 导出，只在这里查看、上传、重命名、删除。

function canUploadAttachments() {
  return isAdmin() || hasCapability('submit_rack_request') || hasCapability('review_rack_requests');
}

function attachmentSizeText(size) {
  const bytes = Number(size || 0);
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function attachmentButton(row) {
  const serial = String(row['序列号'] || '');
  if (!serial) return '';
  const count = state.attachmentCounts[serial] || 0;
  const label = count ? `资料 ${count}` : '资料';
  // 单引号 encodeURIComponent 不会转义，这里补上，避免序列号里的引号破坏内联 onclick
  const encoded = encodeURIComponent(serial).replace(/'/g, '%27');
  return `<button class="mini attach" onclick="openAttachments('${encoded}')" title="查看 / 上传服务器资料">${esc(label)}</button>`;
}

function attachmentPanelHtml(serial, requestId = '', reload = 'rackReview') {
  const key = String(serial || '').trim();
  if (!key) {
    return '<div class="attachment-block"><div class="attachment-head"><b>附件资料</b></div><p class="attachment-empty">该请求没有序列号，暂无资料</p></div>';
  }
  const items = state.attachmentMap[key] || [];
  const upload = canUploadAttachments()
    ? `<label class="btn ghost attachment-upload">⇧ 上传资料<input type="file" multiple data-attachment-upload hidden></label>`
    : '';
  const list = items.length
    ? items.map(item => `<li class="attachment-item">
        <a class="attachment-name" href="/api/attachments/${esc(item.id)}/download" title="下载 ${esc(item.filename)}">${esc(item.filename)}</a>
        <span class="attachment-meta">${attachmentSizeText(item.size)} · ${esc(item.uploader)} · ${esc(item.uploaded_at)}</span>
        ${item.can_manage ? `<span class="attachment-ops"><button class="mini" type="button" data-attachment-rename="${esc(item.id)}" data-filename="${esc(item.filename)}">重命名</button><button class="mini delete" type="button" data-attachment-delete="${esc(item.id)}">删除</button></span>` : ''}
      </li>`).join('')
    : '<li class="attachment-empty">暂无资料</li>';
  return `<div class="attachment-block" data-attachment-block data-serial="${esc(key)}" data-request-id="${esc(requestId || '')}" data-reload="${esc(reload)}">
    <div class="attachment-head"><b>附件资料</b><span class="muted">${items.length} 个</span>${upload}</div>
    <ul class="attachment-list">${list}</ul>
  </div>`;
}

function hydrateAttachmentPanels(root = document) {
  const scope = root || document;
  scope.querySelectorAll('[data-attachment-block]').forEach(block => {
    const serial = block.dataset.serial || '';
    const requestId = block.dataset.requestId || '';
    const reload = block.dataset.reload || 'rackReview';
    const input = block.querySelector('[data-attachment-upload]');
    if (input) {
      input.onchange = async () => {
        const files = [...(input.files || [])];
        if (!files.length) return;
        try {
          const d = await uploadAttachmentFiles(serial, requestId, files, reload);
          toast(d.message);
          await refreshAttachmentView(reload, serial);
        } catch (e) {
          toast(e.message, true);
        } finally {
          input.value = '';
        }
      };
    }
    block.querySelectorAll('[data-attachment-rename]').forEach(btn => {
      btn.onclick = async () => {
        const next = prompt('新的资料名称（含扩展名）：', btn.dataset.filename || '');
        if (next === null) return;
        const filename = String(next).trim();
        if (!filename) return;
        try {
          const d = await api(`/api/attachments/${btn.dataset.attachmentRename}/rename`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filename }),
          });
          toast(d.message);
          await refreshAttachmentView(reload, serial);
        } catch (e) {
          toast(e.message, true);
        }
      };
    });
    block.querySelectorAll('[data-attachment-delete]').forEach(btn => {
      btn.onclick = async () => {
        if (!confirm('确定删除该资料？删除后不可恢复。')) return;
        try {
          const d = await api(`/api/attachments/${btn.dataset.attachmentDelete}/delete`, { method: 'POST' });
          toast(d.message);
          await refreshAttachmentView(reload, serial);
        } catch (e) {
          toast(e.message, true);
        }
      };
    });
  });
}

async function uploadAttachmentFiles(serial, requestId, files, source) {
  const body = new FormData();
  body.append('serial', serial);
  if (requestId) body.append('request_id', requestId);
  if (source) body.append('source', source);
  files.forEach(file => body.append('files', file));
  return api('/api/attachments', { method: 'POST', body });
}

async function loadAttachmentsFor(serials) {
  const list = [...new Set((serials || []).map(item => String(item || '').trim()).filter(Boolean))];
  if (!list.length) return;
  try {
    const d = await api(`/api/attachments?serials=${encodeURIComponent(list.join(','))}`);
    const map = {};
    list.forEach(serial => { map[serial] = []; });
    (d.items || []).forEach(item => {
      const key = item.serial_number;
      (map[key] = map[key] || []).push(item);
    });
    Object.assign(state.attachmentMap, map);
  } catch (e) {
    // 资料加载失败不应阻断主列表渲染
    list.forEach(serial => { state.attachmentMap[serial] = state.attachmentMap[serial] || []; });
  }
}

async function loadAttachmentCounts() {
  try {
    const d = await api('/api/attachments/summary');
    state.attachmentCounts = d.counts || {};
  } catch (e) {
    state.attachmentCounts = {};
  }
}

async function refreshAttachmentView(reload, serial) {
  if (reload === 'rackReview') {
    await loadRackReviewChanges();
    return;
  }
  if (reload === 'rackRequest' || reload === 'rack-request') {
    await loadRackRequests();
    return;
  }
  // 服务器信息表 / 资料弹窗：刷新当前序列号的资料与徽标
  await loadAttachmentsFor([serial]);
  await loadAttachmentCounts();
  if (state.meta && state.entity === 'servers') renderTable();
  if (state.attachmentModalSerial === serial) renderAttachmentModal();
}

function renderAttachmentModal() {
  const serial = state.attachmentModalSerial;
  const title = $('#attachmentModalTitle');
  if (title) title.textContent = `服务器资料 · ${serial || '-'}`;
  const body = $('#attachmentModalBody');
  if (!body) return;
  body.innerHTML = attachmentPanelHtml(serial, '', 'server');
  hydrateAttachmentPanels(body);
}

async function openAttachmentModal(serial) {
  state.attachmentModalSerial = String(serial || '');
  await loadAttachmentsFor([state.attachmentModalSerial]);
  renderAttachmentModal();
  const modal = $('#attachmentModal');
  if (modal) modal.classList.add('open');
}

function closeAttachmentModal() {
  const modal = $('#attachmentModal');
  if (modal) modal.classList.remove('open');
  state.attachmentModalSerial = '';
}

window.openAttachments = encodedSerial => openAttachmentModal(decodeURIComponent(encodedSerial));

if ($('#closeAttachmentModal')) $('#closeAttachmentModal').onclick = closeAttachmentModal;
if ($('#attachmentModal')) {
  $('#attachmentModal').onclick = event => {
    if (event.target.id === 'attachmentModal') closeAttachmentModal();
  };
}

async function loadSettings() {
  if (!$('#settingsForm')) return;
  try {
    const d = await api('/api/settings');
    const s = d.settings;
    $('#backupKeepCount').value = s.backup_keep_count;
    $('#backupCommand').value = s.backup_command || '';
    $('#auditKeepCount').value = s.audit_keep_count;
    if ($('#autoBackupKeep')) $('#autoBackupKeep').value = s.auto_backup_keep ?? '';
    $('#notifyEnabled').checked = Number(s.notify_enabled || 0) === 1;
    $('#notifyWebhookUrl').value = s.notify_webhook_url || '';
    $('#notifyMessageType').value = s.notify_message_type || 'markdown';
    if ($('#snapshotDir')) $('#snapshotDir').value = s.snapshot_dir || '';
  } catch (e) {
    toast(e.message, true);
  }
  loadSnapshots();
}

async function saveSettings(event) {
  event.preventDefault();
  try {
    const body = Object.fromEntries(new FormData(event.target));
    body.notify_enabled = $('#notifyEnabled').checked ? '1' : '0';
    const d = await api('/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    toast(d.message);
  } catch (e) {
    toast(e.message, true);
  }
}

async function runBackup() {
  try {
    const d = await api('/api/backups/run', { method: 'POST' });
    toast(d.message);
    loadSnapshots();
  } catch (e) {
    toast(e.message, true);
  }
}

/* ==== 数据恢复 ====
   快照目录（设置里的 snapshot_dir）下既有 cron 每天打的 zip，也有系统手动备份的 manual/B* 目录。
   恢复 = 用快照里的三张正式表覆盖 data/official；app.db 可选；恢复前系统会自己再备份一份，
   所以「恢复」本身可以再被恢复回来。 */
const ENTITIES_LABELS = { customers: '客户表', cabinets: '机柜表', servers: '服务器表' };

function snapshotOriginLabel(item) {
  if (item.kind === 'zip') return '定时备份包';
  if (item.origin === 'auto') return '写前自动备份';
  return item.origin === 'manual' ? '手动备份' : '旧版备份';
}

function snapshotSizeText(bytes) {
  return attachmentSizeText(bytes);
}

function snapshotCard(item) {
  const counts = Object.entries(item.record_counts || {})
    .map(([entity, count]) => `${(ENTITIES_LABELS[entity] || entity)} ${count}`)
    .join(' · ');
  const problems = (item.errors || []).join('；');
  const badges = [
    item.has_db ? '<span class="tag good">含 app.db</span>' : '<span class="tag">仅 Excel</span>',
    item.has_users ? '<span class="tag">含 users.json（不恢复）</span>' : '',
  ].join('');
  const restoreBtn = item.valid
    ? `<button class="btn primary" type="button" data-snapshot-restore="${esc(item.name)}">恢复到该快照</button>`
    : '<span class="muted">不可恢复</span>';
  // 删除对 zip 与目录都开放：两者都是磁盘上的一份备份，留着不放只会占空间
  const deleteBtn = `<button class="btn danger" type="button" data-snapshot-delete="${esc(item.name)}" data-snapshot-kind="${esc(item.kind)}">删除</button>`;
  return `<article class="snapshot-card${item.valid ? '' : ' invalid'}">
    <div class="snapshot-main">
      <div class="snapshot-title"><strong>${esc(item.name)}</strong><span class="tag">${esc(snapshotOriginLabel(item))}</span>${badges}</div>
      <div class="snapshot-meta"><span>${esc(item.mtime)}</span><span>${esc(snapshotSizeText(item.size))}</span>${counts ? `<span>${esc(counts)}</span>` : ''}</div>
      ${problems ? `<p class="muted snapshot-error">${esc(problems)}</p>` : ''}
    </div>
    <div class="snapshot-actions">${restoreBtn}${deleteBtn}</div>
  </article>`;
}

function renderSnapshots(payload) {
  const box = $('#snapshotList');
  if (!box) return;
  if (payload && payload.scan_error) {
    box.innerHTML = `<p class="muted snapshot-error">${esc(payload.scan_error)}</p>`;
    return;
  }
  const items = (payload && payload.items) || [];
  if (!items.length) {
    box.innerHTML = `<p class="muted">快照目录里还没有可恢复的备份（${esc((payload && payload.root) || '')}）</p>`;
    return;
  }
  box.innerHTML = items.map(snapshotCard).join('');
  $$('#snapshotList [data-snapshot-restore]').forEach(button => {
    button.onclick = () => restoreSnapshot(button.dataset.snapshotRestore, button);
  });
  $$('#snapshotList [data-snapshot-delete]').forEach(button => {
    button.onclick = () => deleteSnapshot(button.dataset.snapshotDelete, button);
  });
}

async function deleteSnapshot(name, button) {
  const isDir = button.dataset.snapshotKind === 'dir';
  const what = isDir ? '这份备份目录（内含三张表与 app.db）' : '这个备份压缩包';
  if (!confirm(`确认删除 ${what}？\n${name}\n\n删除后不可恢复，也无法再从这个快照回滚。`)) return;
  button.disabled = true;
  try {
    const d = await api('/api/snapshots', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshot: name }),
    });
    toast(d.message);
    await loadSnapshots();
  } catch (e) {
    toast(e.message, true);
  } finally {
    button.disabled = false;
  }
}

async function loadSnapshots() {
  if (!$('#snapshotList')) return;
  try {
    const d = await api('/api/snapshots');
    state.snapshots = d.items || [];
    const hint = $('#snapshotHint');
    if (hint) {
      const parts = [`快照目录：${d.root || '未配置'}`];
      if (d.manual_dir) parts.push(`手动备份写入 ${d.manual_dir}`);
      if (d.auto_dir) parts.push(`写前自动备份写入 ${d.auto_dir}`);
      if (d.last_backup_at) parts.push(`上次备份 ${d.last_backup_at}`);
      if (d.last_restore_at) parts.push(`上次恢复 ${d.last_restore_at}`);
      hint.textContent = parts.join('；');
    }
    renderSnapshots(d);
  } catch (e) {
    const box = $('#snapshotList');
    if (box) box.innerHTML = `<p class="muted snapshot-error">${esc(e.message)}</p>`;
  }
}

async function restoreSnapshot(name, button) {
  let detail;
  try {
    detail = (await api('/api/snapshots/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ snapshot: name }),
    })).snapshot;
  } catch (e) {
    toast(e.message, true);
    return;
  }
  if (!detail.restorable) {
    const missing = Object.entries(detail.missing_columns || {})
      .map(([entity, cols]) => `${ENTITIES_LABELS[entity] || entity} 缺 ${cols.join('、')}`).join('；');
    toast(`该快照与当前版本不兼容：${missing}`, true);
    return;
  }
  const lines = [
    `即将用快照 ${name} 覆盖正式表：`,
    ...detail.tables.map(t => `· ${t.label} ${t.records} 条`),
    '',
    $('#snapshotIncludeDb')?.checked
      ? (detail.has_db ? '· 同时恢复 app.db（审核记录、回收站、资料索引）' : '· 该快照没有 app.db，只恢复三张表')
      : '· 不恢复 app.db',
    $('#snapshotDropPending')?.checked ? '· 恢复后作废所有待审批申请' : '· 保留待审批申请',
    '',
    '恢复前会自动把当前状态备份一份，可用它撤回。',
    '确认请输入 RESTORE：',
  ];
  const typed = prompt(lines.join('\n'), '');
  if (typed === null) return;
  if (typed.trim().toUpperCase() !== 'RESTORE') {
    toast('未输入 RESTORE，已取消', true);
    return;
  }
  button.disabled = true;
  try {
    const d = await api('/api/snapshots/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        snapshot: name,
        include_db: !!$('#snapshotIncludeDb')?.checked,
        drop_pending: !!$('#snapshotDropPending')?.checked,
        confirm: 'RESTORE',
      }),
    });
    toast(d.message);
    await loadSnapshots();
    // 正式表已被整体替换，当前页缓存的数据都作废，按当前实体重新拉一遍
    state.records = [];
    await loadEntity();
  } catch (e) {
    toast(e.message, true);
  } finally {
    button.disabled = false;
  }
}

async function resetFlowState() {
  if (!confirm('确认重置流程状态？这会清空操作审核、上下架请求和版本记录，但不会删除正式 Excel、设置和系统用户。')) return;
  try {
    const d = await api('/api/flow-state/reset', { method: 'POST' });
    toast(d.message);
    if (APP_ROLE === 'admin') refreshBadge();
    if (state.reviewMode) loadChanges();
  } catch (e) {
    toast(e.message, true);
  }
}

async function loadSystemUsers() {
  if (!$('#systemUsersBody')) return;
  try {
    const d = await api('/api/system-users');
    state.systemUsers = d.users;
    renderSystemUsers();
  } catch (e) {
    toast(e.message, true);
  }
}

function renderSystemUsers() {
  $('#systemUsersBody').innerHTML = state.systemUsers.map((user, index) => `<tr data-index="${index}"><td><input name="用户id" value="${esc(user['用户id'] || '')}"></td><td><input name="密码" value="${esc(user['密码'] || '')}"></td><td><select name="身份">${['管理人员','机房人员','业务人员'].map(role => `<option${role === user['身份'] ? ' selected' : ''}>${role}</option>`).join('')}</select></td><td><input name="业务单位" value="${esc(user['业务单位'] || '')}"></td><td><input name="所属机房" value="${esc(user['所属机房'] || '')}"></td><td><div class="row-actions"><button class="mini delete" type="button" onclick="removeSystemUser(${index})">删除</button></div></td></tr>`).join('');
}

// HTTP 等非安全上下文里 navigator.clipboard 不可用，用隐藏 textarea + execCommand 兜底
function legacyCopyText(text) {
  const active = document.activeElement;
  const sel = document.getSelection && document.getSelection();
  const savedRange = sel && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.className = 'sm-copy-buffer';
  ta.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
  document.body.appendChild(ta);
  let copied = false;
  try {
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    copied = !!document.execCommand && document.execCommand('copy');
  } finally {
    ta.remove();
    if (active && active.focus) active.focus();
    if (savedRange && sel) {
      sel.removeAllRanges();
      sel.addRange(savedRange);
    }
  }
  return copied;
}

async function copyTokenText(text) {
  let copied = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch (e) {
    copied = false;
  }
  if (!copied) copied = legacyCopyText(text);
  toast(copied ? 'Token 已复制到剪贴板' : '复制失败，请手动选中复制', !copied);
}

function collectSystemUsers() {
  return $$('#systemUsersBody tr').map(row => Object.fromEntries([...row.querySelectorAll('input,select')].map(input => [input.name, input.value.trim()])));
}

window.removeSystemUser = index => {
  state.systemUsers.splice(index, 1);
  renderSystemUsers();
};

async function saveSystemUsers() {
  try {
    const d = await api('/api/system-users', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ users: collectSystemUsers() }) });
    state.systemUsers = d.users;
    renderSystemUsers();
    toast(d.message);
  } catch (e) {
    toast(e.message, true);
  }
}

/* ==== 设置页：字段标签集中管理（仅管理人员）==== */
function renderFieldOptionsAdmin() {
  const box = $('#fieldOptionsPanels');
  if (!box) return;
  const data = state.fieldOptionsAdmin;
  const fields = data ? Object.entries(data.options || {}) : [];
  if (!fields.length) {
    box.innerHTML = '<p class="muted">当前没有需要维护的标签字段。</p>';
    return;
  }
  box.innerHTML = fields.map(([field, items]) => {
    const rows = (items || []).map(item => {
      const usage = item.usage || {};
      const official = usage.official || 0;
      const pending = usage.pending || 0;
      const used = official + pending;
      const scope = used ? `服务器 ${official} 台${pending ? ` / 待审批 ${pending} 条` : ''}` : '未使用';
      const encoded = encodeURIComponent(item.value);
      const source = item.source === 'data' ? ' <span class="tag-src">来自数据</span>' : '';
      return `<li class="tag-admin-row"><span class="tag-chip">${esc(item.value)}${source}</span>` +
        `<span class="tag-admin-usage${used ? '' : ' muted'}">${esc(scope)}</span>` +
        `<span class="tag-admin-actions">` +
        `<button class="mini" type="button" onclick="renameFieldOption('${esc(field)}','${encoded}')">改名</button>` +
        `<button class="mini delete" type="button" onclick="deleteFieldOption('${esc(field)}','${encoded}')"${used ? ' title="仍有记录在使用，只能改名"' : ''}>删除</button>` +
        '</span></li>';
    }).join('');
    return `<div class="tag-admin-panel" data-tag-admin="${esc(field)}">` +
      `<div class="tag-admin-head"><b>${esc(field)}</b><span class="muted">${(items || []).length} 个标签</span></div>` +
      `<ul class="tag-admin-list">${rows || '<li class="muted">还没有标签，先在下方添加</li>'}</ul>` +
      `<div class="tag-admin-add"><input class="tag-admin-input" type="text" placeholder="新增标签，回车或点添加">` +
      `<button class="btn ghost mini" type="button" onclick="addFieldOption('${esc(field)}', this)">＋ 添加</button></div>` +
      '</div>';
  }).join('');
  $$('.tag-admin-input').forEach(input => {
    input.onkeydown = event => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      addFieldOption(input.closest('[data-tag-admin]').dataset.tagAdmin, input);
    };
  });
}

window.addFieldOption = async (field, source) => {
  const panel = source && source.closest ? source.closest('[data-tag-admin]') : null;
  const input = panel ? panel.querySelector('.tag-admin-input') : null;
  const value = (input ? input.value : '').trim();
  if (!value) return;
  try {
    const d = await api('/api/field-options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entity: 'servers', field, value }),
    });
    if (input) input.value = '';
    toast(d.message);
    await loadFieldOptions();
    renderFieldOptionsAdmin();
  } catch (e) {
    toast(e.message, true);
  }
};

window.renameFieldOption = async (field, encoded) => {
  const value = decodeURIComponent(encoded);
  const next = prompt(`把标签「${value}」改名为：`, value);
  if (next === null) return;
  const newValue = next.trim();
  if (!newValue || newValue === value) return;
  try {
    const d = await api('/api/field-options', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entity: 'servers', field, value, new_value: newValue }),
    });
    toast(d.message);
    await loadFieldOptions();
    renderFieldOptionsAdmin();
    loadEntity().catch(() => {});
  } catch (e) {
    toast(e.message, true);
  }
};

window.deleteFieldOption = async (field, encoded) => {
  const value = decodeURIComponent(encoded);
  if (!confirm(`确认删除标签「${value}」？\n仍有服务器或待审批在用的标签不允许删除，只能改名。`)) return;
  try {
    const d = await api('/api/field-options', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entity: 'servers', field, value }),
    });
    toast(d.message);
    await loadFieldOptions();
    renderFieldOptionsAdmin();
  } catch (e) {
    toast(e.message, true);
  }
};

window.review = async (id, action) => {
  let reason = '';
  if (action === 'reject') {
    reason = prompt('请输入驳回原因：') || '';
    if (!reason) return;
  }
  if (action === 'approve' && !confirm('确认审核通过并写入正式 Excel？')) return;
  try {
    const body = { action, reason };
    const newData = action === 'approve' ? collectReviewData(id) : undefined;
    if (newData) body.new_data = newData;
    const d = await api(`/api/changes/${id}/review`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    toast(d.message);
    loadChanges();
    refreshBadge();
  } catch (e) {
    toast(e.message, true);
  }
};

if ($("#selectAllChanges")) {
  $("#selectAllChanges").onchange = e => {
    activeSelectionInputs().forEach(input => input.checked = e.target.checked);
    updateChangeSelection();
  };
}
if ($('#addReviewFilterBtn')) $('#addReviewFilterBtn').onclick = () => {
  state.reviewFilters = collectReviewFilters();
  state.reviewFilters.push({ field: RACK_REVIEW_FILTER_FIELDS[0], pattern: '' });
  renderReviewFilters();
};
if ($('#applyReviewFilterBtn')) $('#applyReviewFilterBtn').onclick = () => {
  if (isRackReviewMode() && state.status === 'pending') renderRackReviewList();
};
if ($('#clearReviewFilterBtn')) $('#clearReviewFilterBtn').onclick = () => {
  state.reviewFilters = [];
  renderReviewFilters();
  if (isRackReviewMode() && state.status === 'pending') renderRackReviewList();
};

async function bulkReview(action) {
  const ids = selectedChangeIds();
  if (!ids.length) return;
  let reason = '';
  if (action === 'reject') {
    reason = prompt('请输入批量驳回原因：') || '';
    if (!reason) return;
  }
  if (action === 'approve' && !confirm(`确认通过 ${ids.length} 条申请并写入正式 Excel？`)) return;
  try {
    const body = { ids, action, reason };
    if (action === 'approve') {
      const newData = {};
      ids.forEach(id => {
        const value = collectReviewData(id);
        if (value) newData[id] = value;
      });
      if (Object.keys(newData).length) body.new_data = newData;
    }
    const d = await api('/api/changes/review-batch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    toast(d.message);
    loadChanges();
    refreshBadge();
  } catch (e) {
    toast(e.message, true);
  }
}

if ($('#bulkRejectBtn')) $('#bulkRejectBtn').onclick = () => bulkReview('reject');
if ($('#bulkApproveBtn')) $('#bulkApproveBtn').onclick = () => bulkReview('approve');

async function exportRackRequests() {
  const ids = selectedRackIds();
  const body = { ids, status: state.status, stage: state.reviewMode, scope: 'review' };
  try {
    const r = await fetch('/api/rack-requests/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) {
      let data = {};
      try { data = await r.json(); } catch {}
      throw new Error(data.error || '导出失败');
    }
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `上下架请求-${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')}.xlsx`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast(ids.length ? `已导出 ${ids.length} 条` : '已导出当前全部记录');
  } catch (e) {
    toast(e.message, true);
  }
}

if ($('#bulkExportBtn')) $('#bulkExportBtn').onclick = exportRackRequests;

async function fetchMyToken() {
  try {
    const r = await fetch('/api/my-token');
    if (r.ok) {
      const d = await r.json();
      return String(d.api_token || '').trim();
    }
  } catch (e) {
    /* 网络异常按无 token 处理，由用户点生成 */
  }
  return '';
}

async function renderTokenPop() {
  const body = $('#tokenBody');
  if (!body) return;
  body.innerHTML = '<p class="token-tip">读取中…</p>';
  const token = await fetchMyToken();
  if (token) {
    body.innerHTML = `<code>${esc(token)}</code><div class="token-actions"><button class="btn ghost" type="button" id="tokenCopy">复制</button><button class="btn ghost" type="button" id="tokenRegen">重新生成</button></div>`;
    const copy = $('#tokenCopy');
    if (copy) copy.onclick = () => copyTokenText(token);
    const regen = $('#tokenRegen');
    if (regen) regen.onclick = regenerateMyToken;
  } else {
    body.innerHTML = '<p class="token-tip">你还没有 API token。生成后可直接用于 MCP / API 调用。</p><div class="token-actions"><button class="btn primary" type="button" id="tokenCreate">生成 Token</button></div>';
    const create = $('#tokenCreate');
    if (create) create.onclick = regenerateMyToken;
  }
}

async function toggleTokenPop() {
  const pop = $('#tokenPop');
  if (!pop) return;
  if (!pop.hidden) { pop.hidden = true; return; }
  pop.hidden = false;
  await renderTokenPop();
}

async function regenerateMyToken() {
  const existed = await fetchMyToken();
  const tip = existed
    ? '重新生成后，当前 token 立即失效（正在使用它的 MCP / 脚本会无法访问）。继续？'
    : '生成后可直接用于 MCP / API 调用。继续？';
  if (!confirm(tip)) return;
  try {
    const d = await api('/api/my-token/regenerate', { method: 'POST' });
    toast(d.message || 'Token 已生成');
    await renderTokenPop();
  } catch (e) {
    toast(e.message, true);
  }
}

function toggleKeyMenu() {
  const menu = $('#keyMenu');
  if (!menu) return;
  menu.hidden = !menu.hidden;
}

function closeKeyMenu() {
  const menu = $('#keyMenu');
  if (menu && !menu.hidden) menu.hidden = true;
}

if ($('#tokenBtn')) $('#tokenBtn').onclick = e => { e.stopPropagation(); toggleKeyMenu(); };
if ($('#keyMenuToken')) $('#keyMenuToken').onclick = () => { closeKeyMenu(); toggleTokenPop(); };
if ($('#keyMenuMcp')) $('#keyMenuMcp').onclick = () => { closeKeyMenu(); downloadMcpPackage(); };
if ($('#tokenClose')) $('#tokenClose').onclick = () => { const p = $('#tokenPop'); if (p) p.hidden = true; };
document.addEventListener('click', () => closeKeyMenu());

// 下载 MCP 服务包：后端实时从 mcp_server/ 目录打包，下载到的就是当前线上代码
async function downloadMcpPackage() {
  try {
    const r = await fetch('/api/mcp/download');
    if (!r.ok) {
      let msg = '下载失败';
      try { const d = await r.json(); msg = d.error || msg; } catch (e) {}
      toast(msg, true);
      return;
    }
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'server_management_mcp.zip';
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    const version = r.headers.get('X-MCP-Version');
    toast(version ? `MCP 包已下载（版本 ${version}）` : 'MCP 包已下载');
  } catch (e) {
    toast('下载失败：' + (e.message || e), true);
  }
}

async function refreshBadge() {
  if (APP_ROLE !== 'admin') return;
  const d = await api('/api/changes?status=pending');
  $('#pendingBadge').textContent = d.changes.length;
}

async function loadStats() {
  state.stats = await api('/api/statistics');
  renderStatsFilterOptions();
  renderStats();
}

function statsMark(text, q) {
  const safe = esc(text);
  const keywords = (Array.isArray(q) ? q : [q])
    .map(item => String(item ?? '').trim())
    .filter(Boolean);
  if (!keywords.length) return safe;
  const needle = keywords.map(item => esc(item).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return safe.replace(new RegExp(needle, 'ig'), m => `<mark>${m}</mark>`);
}

/* ==== 机柜统计：多值 / 正则筛选（同类多值为「或」，不同类为「与」） ==== */

const STATS_FILTER_FIELDS = ['room', 'cabinet', 'serial', 'client'];
const STATS_FILTER_LABELS = { room: '机房', cabinet: '机柜', serial: '序列号', client: '客户名' };
const STATS_FILTER_INPUTS = { room: '#sfRoom', cabinet: '#sfCabinet', serial: '#sfSerial', client: '#sfClient' };
const STATS_FILTER_CHIPS = { room: '#sfRoomChips', cabinet: '#sfCabinetChips', serial: '#sfSerialChips', client: '#sfClientChips' };

function statsFilterValues() {
  return state.statsFilters;
}

function statsFilterActive(f) {
  const filters = f || state.statsFilters;
  return STATS_FILTER_FIELDS.some(key => (filters[key] || []).length > 0)
    || STATS_FILTER_FIELDS.some(key => Boolean(statsPendingValue(key)));
}

function statsFilterKeywords(f) {
  const filters = f || state.statsFilters;
  return STATS_FILTER_FIELDS
    .filter(key => !state.statsRegex[key])
    .flatMap(key => filters[key] || [])
    .filter(item => !statsValueIsPattern(item));
}

// 正则语法记号：分组、字符类、锚点、量词、转义等。出现任意一个就按纯正则解释。
const STATS_REGEX_SYNTAX = /[\\[\](){}|^$+]/;
const STATS_GLOB_CHARS = /[*?]/;

// 通配符 → 正则：* 任意串、? 任意单字；已写成 .* 的不重复转换
function statsGlobToRegex(pattern) {
  const text = String(pattern ?? '');
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      out += ch + (text[i + 1] || '');
      i += 1;
    } else if (ch === '*') {
      out += out.endsWith('.') ? '*' : '.*';
    } else if (ch === '?') {
      out += '.';
    } else {
      out += ch;
    }
  }
  return out;
}

// 正则模式下兼容通配符直觉：D1* → D1.*（纯正则里的 * 只能重复前一个字符，容易踩坑）
function statsRegexSource(pattern) {
  const text = String(pattern ?? '').trim();
  if (!text || STATS_REGEX_SYNTAX.test(text) || !STATS_GLOB_CHARS.test(text)) return text;
  return statsGlobToRegex(text);
}

function statsRegexTest(value, pattern) {
  try {
    return new RegExp(statsRegexSource(pattern), 'i').test(String(value ?? ''));
  } catch {
    return String(value ?? '').toLowerCase().includes(String(pattern).toLowerCase());
  }
}

// 带通配符 / 正则语法的输入，即使没开 .* 也按模式匹配
const STATS_PATTERN_SYNTAX = /[*?.[\]{}()|^$+\\]/;

function statsPendingValue(key) {
  if (state._statsPending && Object.prototype.hasOwnProperty.call(state._statsPending, key)) {
    return state._statsPending[key];
  }
  return String($(STATS_FILTER_INPUTS[key])?.value ?? '').trim();
}

// 每轮渲染前快照输入框文本，避免在逐槽位匹配里反复查 DOM
function statsPendingRefresh() {
  const pending = {};
  STATS_FILTER_FIELDS.forEach(key => {
    pending[key] = String($(STATS_FILTER_INPUTS[key])?.value ?? '').trim();
  });
  state._statsPending = pending;
  return pending;
}

// 已提交的标签 + 输入框里还没回车的文本合并，实现「输入即筛」
function statsFieldValues(key) {
  const list = (state.statsFilters[key] || []).slice();
  const pending = statsPendingValue(key);
  if (pending && !list.includes(pending)) list.push(pending);
  return list;
}

function statsValueIsPattern(value) {
  return STATS_PATTERN_SYNTAX.test(String(value ?? ''));
}

function statsFieldMatches(value, key) {
  const values = statsFieldValues(key);
  if (!values.length) return true;
  const text = String(value ?? '');
  // 开正则是全字段强制；未开时，只要输入本身带通配/正则语法也按模式匹配（省得先点 .*）
  return values.some(item => (state.statsRegex[key] || statsValueIsPattern(item))
    ? statsRegexTest(text, item)
    : text.toLowerCase().includes(String(item).toLowerCase()));
}

function statsServerMatches(server, f) {
  return statsFieldMatches(server['序列号'], 'serial') && statsFieldMatches(server['客户名称'], 'client');
}

function statsSlotMatches(slot, f) {
  const hasSerial = statsFieldValues('serial').length > 0;
  const hasServerFilter = hasSerial || statsFieldValues('client').length > 0;
  if (!hasServerFilter) return true;
  if ((slot.servers || []).some(v => statsServerMatches(v, f))) return true;
  return hasSerial && statsFieldMatches(slot.pending_server || '', 'serial');
}

function statsSlotView(slot, f) {
  if (!statsFieldValues('serial').length && !statsFieldValues('client').length) return slot;
  return { ...slot, servers: (slot.servers || []).filter(v => statsServerMatches(v, f)) };
}

function statsRoomMatches(room, f) {
  return statsFieldMatches(room.name || '未指定机房', 'room');
}

function statsCabinetMatches(cabinet, f) {
  return statsFieldMatches(cabinet.name || '未分配机柜', 'cabinet');
}

function statsRoomsOf(stats) {
  return (stats.rooms && stats.rooms.length) ? stats.rooms : groupCabinetsByRoom(stats.cabinets || []);
}

function renderStatsFilterOptions() {
  const d = state.stats;
  if (!d || !$('#sfRoomList')) return;
  statsPendingRefresh();
  const rooms = statsRoomsOf(d);
  // 机房候选始终列出全部；机柜候选跟随机房筛选收敛
  const visibleRooms = rooms.filter(r => statsFieldMatches(r.name || '未指定机房', 'room'));
  $('#sfRoomList').innerHTML = rooms
    .map(r => `<option value="${esc(r.name || '未指定机房')}">${esc(r.name || '未指定机房')}</option>`).join('');

  const cabinetOptions = [];
  visibleRooms.forEach(r => (r.cabinets || []).forEach(c => cabinetOptions.push({ name: c.name || '未分配机柜', room: r.name || '未指定机房' })));
  $('#sfCabinetList').innerHTML = cabinetOptions
    .map(x => `<option value="${esc(x.name)}">${esc(`${x.room} / ${x.name}`)}</option>`).join('');

  const serials = new Set();
  const clients = new Set();
  rooms.forEach(r => (r.cabinets || []).forEach(c => (c.slots || []).forEach(slot => {
    if (slot.pending_server) serials.add(slot.pending_server);
    (slot.servers || []).forEach(v => {
      if (v['序列号']) serials.add(v['序列号']);
      if (v['客户名称']) clients.add(v['客户名称']);
    });
  })));
  $('#sfSerialList').innerHTML = [...serials].sort().map(x => `<option value="${esc(x)}"></option>`).join('');
  $('#sfClientList').innerHTML = [...clients].sort().map(x => `<option value="${esc(x)}"></option>`).join('');
}

function renderStatsFilterSummary(f, hits) {
  const el = $('#sfSummary');
  if (!el) return;
  if (!statsFilterActive(f)) { el.textContent = ''; return; }
  const labels = STATS_FILTER_FIELDS
    .map(key => {
      const values = statsFieldValues(key);
      if (!values.length) return '';
      const pattern = state.statsRegex[key] || values.some(statsValueIsPattern);
      return `${STATS_FILTER_LABELS[key]}：${values.join('、')}${pattern ? '（模式匹配）' : ''}`;
    })
    .filter(Boolean);
  el.textContent = `筛选中 ${labels.join(' 与 ')} · 命中 ${hits} 台服务器`;
}

function groupCabinetsByRoom(cabinets) {
  const rooms = [];
  const index = {};
  cabinets.forEach(cabinet => {
    const name = cabinet.room || '未指定机房';
    if (!index[name]) {
      index[name] = { name, cabinet_count: 0, cabinets: [] };
      rooms.push(index[name]);
    }
    index[name].cabinets.push(cabinet);
    index[name].cabinet_count += 1;
  });
  rooms.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return rooms;
}

function statsPickKey(room, name) {
  return `${room}\n${name}`;
}

function statsSelectedKeys() {
  return new Set((state.statsSelected || []).map(item => statsPickKey(item.room, item.name)));
}

function renderStatCabinet(cabinet, slots, q, selectedKeys) {
  const slotHtml = slots.map(slot => {
    const status = slotStatusText(slot);
    const pending = slot.pending_server
      ? `<div class="server pending"><b>${statsMark(slot.pending_server, q)}</b><div>${esc(status)}</div></div>`
      : '';
    const servers = (slot.servers || []).map(v => `
      <div class="server clickable" data-serial="${esc(v['序列号'])}" title="点击编辑该服务器">
        <b>${statsMark(v['序列号'], q)} · ${esc(v['品牌'])} ${esc(v['型号'])}</b>
        <div>占用机位：${esc(v['所属机位'])} · ${statsMark(v['管理ip'] || '无管理IP', q)}</div>
        <div>客户：${statsMark(v['客户名称'], q)}</div>
        <div>${esc(v['用途分类'])} · ${esc(v['用途'])}</div>
      </div>`).join('');
    const swapClass = slot.swap ? ' swap' : '';
    const ref = slot.pending_request_id
      ? ` data-request-id="${esc(slot.pending_request_id)}"`
      : slot.pending_change_id ? ` data-change-id="${esc(slot.pending_change_id)}"` : '';
    return `<div class="slot ${esc(slot.status || 'free')}${swapClass}" data-slot="${esc(slot.slot)}" data-status="${esc(slot.status || 'free')}"${ref} title="双击进入编辑 / 交换"><div class="slot-title"><b>第 ${statsMark(slot.slot, q)} 行</b><span>${esc(status)}</span></div>${servers}${pending}</div>`;
  }).join('');
  const roomName = cabinet.room || '未指定机房';
  const cabinetName = cabinet.name || '未分配机柜';
  const checked = selectedKeys && selectedKeys.has(statsPickKey(roomName, cabinetName));
  return `<article class="cabinet${checked ? ' selected' : ''}"><div class="cabinet-head"><label class="cabinet-pick" title="勾选该机柜用于导出"><input type="checkbox" data-stats-pick data-pick-room="${esc(roomName)}" data-pick-cabinet="${esc(cabinetName)}"${checked ? ' checked' : ''}></label><b>${statsMark(cabinet.name || '未分配机柜', q)}</b><small>${statsMark(cabinet.room || '未指定机房', q)} · ${esc(cabinet.rack_range || (cabinet.slots || []).length + ' 行')}</small></div><div class="slots">${slotHtml}</div></article>`;
}

function renderStats() {
  const d = state.stats;
  if (!d) return;
  statsPendingRefresh();
  $('#statCards').innerHTML = [['机柜数量', d.summary.cabinet_count], ['服务器数量', d.summary.server_count], ['客户数量', d.summary.client_count]]
    .map(x => `<div class="stat-card"><small>${x[0]}</small><b>${x[1]}</b></div>`).join('');
  const f = statsFilterValues();
  const active = statsFilterActive(f);
  const keywords = statsFilterKeywords(f);
  const rooms = statsRoomsOf(d);
  const selectedKeys = statsSelectedKeys();
  const visibleCabinets = [];
  let hits = 0;
  const html = rooms.map(room => {
    if (!statsRoomMatches(room, f)) return '';
    const cards = [];
    (room.cabinets || []).forEach(cabinet => {
      if (!statsCabinetMatches(cabinet, f)) return;
      const slots = (cabinet.slots || [])
        .filter(slot => statsSlotMatches(slot, f))
        .map(slot => statsSlotView(slot, f));
      if (!slots.length) return;
      slots.forEach(slot => { hits += (slot.servers || []).length; });
      visibleCabinets.push({ room: room.name || '未指定机房', name: cabinet.name || '未分配机柜' });
      cards.push(renderStatCabinet(cabinet, slots, keywords, selectedKeys));
    });
    if (!cards.length) return '';
    const total = room.slot_total ?? (room.cabinets || []).reduce((sum, c) => sum + (c.slots || []).length, 0);
    const occupied = room.slot_occupied ?? (room.cabinets || []).reduce((sum, c) => sum + (c.slots || []).filter(s => s.status && s.status !== 'free').length, 0);
    return `<section class="room-block"><div class="room-head"><h3>${statsMark(room.name || '未指定机房', keywords)}</h3><span>${room.cabinet_count ?? cards.length} 个机柜 · 占用 ${occupied}/${total} 机位</span></div><div class="cabinet-grid">${cards.join('')}</div></section>`;
  }).join('');
  state.statsVisible = visibleCabinets;
  // 空结果时把实际生效的模式回显出来，方便判断是正则/通配符写得不对
  const patternHints = STATS_FILTER_FIELDS
    .map(key => {
      const values = statsFieldValues(key).filter(item => state.statsRegex[key] || statsValueIsPattern(item));
      if (!values.length) return '';
      return `${STATS_FILTER_LABELS[key]}：${values.map(v => `${v} → ${statsRegexSource(v)}`).join('、')}`;
    })
    .filter(Boolean);
  $('#cabinetGrid').innerHTML = html || `<div class="card empty">${active
    ? `没有符合筛选条件的机位${patternHints.length ? `<div class="empty-hint">模式匹配口径：${esc(patternHints.join('；'))}</div>` : ''}`
    : '暂无机柜数据'}</div>`;
  renderStatsFilterSummary(f, hits);
  updateStatsToolbar();
  bindStatsInteractions();
}

let statsNavLock = false;

async function navigateToServerEdit(serial) {
  if (statsNavLock || !serial) return;
  statsNavLock = true;
  try {
    const navBtn = document.querySelector('.nav-item[data-page="maintenance"]');
    if (navBtn) openPage(navBtn);
    $$('.entity-tab').forEach(x => x.classList.toggle('active', x.dataset.entity === 'servers'));
    state.entity = 'servers';
    await loadEntity();
    const row = state.records.find(r => r['序列号'] === serial);
    if (!row) {
      toast('未找到该服务器记录，可能已被删除', true);
      return;
    }
    await openModal('edit', row);
  } catch (e) {
    toast(e.message, true);
  } finally {
    statsNavLock = false;
  }
}

function gotoReviewMode(mode) {
  const btn = document.querySelector(`.nav-sub-item[data-nav-review-mode="${mode}"]`);
  if (btn) openPage(btn);
}

function handleStatsSlotDblClick(el) {
  const serverEl = el.querySelector('.server.clickable');
  if (serverEl) {
    navigateToServerEdit(serverEl.dataset.serial);
    return;
  }
  const status = el.dataset.status || 'free';
  if (status === 'pending_implementation') {
    toast('该机位由待实施的上架请求占用，已跳转到具体实施');
    gotoReviewMode('implementation');
    return;
  }
  if (status === 'pending_occupied' || status === 'pending_release') {
    toast('该机位存在待审核变更，已跳转到操作审核');
    gotoReviewMode('operations');
    return;
  }
  toast('该机位当前空闲');
}

function updateStatsToolbar() {
  const info = $('#sfSelectedInfo');
  if (!info) return;
  info.innerHTML = `已选 <b>${(state.statsSelected || []).length}</b> 个机柜 · 当前筛选结果 ${(state.statsVisible || []).length} 个`;
}

function syncStatsSelectionUI() {
  const keys = statsSelectedKeys();
  $$('#cabinetGrid [data-stats-pick]').forEach(input => {
    const checked = keys.has(statsPickKey(input.dataset.pickRoom, input.dataset.pickCabinet));
    input.checked = checked;
    input.closest('.cabinet')?.classList.toggle('selected', checked);
  });
  updateStatsToolbar();
}

function selectVisibleStats() {
  const keys = statsSelectedKeys();
  (state.statsVisible || []).forEach(item => {
    const key = statsPickKey(item.room, item.name);
    if (!keys.has(key)) {
      keys.add(key);
      state.statsSelected.push(item);
    }
  });
  syncStatsSelectionUI();
}

function clearStatsSelection() {
  state.statsSelected = [];
  syncStatsSelectionUI();
}

async function exportStatsCabinets(cabinets, button) {
  if (!cabinets || !cabinets.length) {
    toast('没有可导出的机柜', true);
    return;
  }
  const oldText = button ? button.textContent : '';
  if (button) {
    button.disabled = true;
    button.textContent = '导出中…';
  }
  try {
    const response = await fetch('/api/statistics/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cabinets }),
    });
    if (!response.ok) {
      let data = {};
      try { data = await response.json(); } catch {}
      throw new Error(data.error || '导出失败');
    }
    const blob = await response.blob();
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = disposition.match(/filename\*=UTF-8''([^;]+)|filename="?([^"]+)"?/);
    const name = decodeURIComponent(match?.[1] || match?.[2] || '机柜落位图.xlsx');
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast(`已导出 ${cabinets.length} 个机柜`);
  } catch (e) {
    toast(e.message, true);
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = oldText;
    }
  }
}

function renderStatsChips() {
  STATS_FILTER_FIELDS.forEach(key => {
    const box = $(STATS_FILTER_CHIPS[key]);
    if (box) {
      box.innerHTML = (state.statsFilters[key] || []).map((value, index) => {
        const pattern = Boolean(state.statsRegex[key]) || statsValueIsPattern(value);
        const source = pattern ? statsRegexSource(value) : '';
        const title = source && source !== value ? `${value} → 模式匹配 ${source}` : value;
        return `<span class="sf-chip${pattern ? ' regex' : ''}" title="${esc(title)}"><span class="sf-chip-text">${esc(value)}</span><button type="button" class="sf-chip-remove" data-sf-remove="${key}" data-sf-index="${index}" title="移除">×</button></span>`;
      }).join('');
    }
    const input = $(STATS_FILTER_INPUTS[key]);
    input?.closest('.sf-multi')?.classList.toggle('regex', Boolean(state.statsRegex[key]));
  });
  $$('.sf-regex').forEach(button => {
    const active = Boolean(state.statsRegex[button.dataset.sfRegex]);
    button.classList.toggle('active', active);
    button.title = active
      ? '正在按正则 / 通配符匹配（* 任意串、? 单字），点击切回普通包含匹配'
      : '切换正则匹配（* ? 通配符可用）';
  });
}

function addStatsFilterValue(key, raw) {
  const input = $(STATS_FILTER_INPUTS[key]);
  const values = String(raw ?? input?.value ?? '').split(/[,，]/).map(value => value.trim()).filter(Boolean);
  if (!values.length) return;
  if (state.statsRegex[key]) {
    for (const value of values) {
      const source = statsRegexSource(value);
      try {
        new RegExp(source);
      } catch {
        toast(`正则表达式无效：${value}`, true);
        return;
      }
      // 通配符被转换时给出口径提示，避免和纯正则结果混淆
      if (source !== value) toast(`${value} 按通配符匹配：${source}`);
    }
  }
  const list = state.statsFilters[key] || (state.statsFilters[key] = []);
  values.forEach(value => { if (!list.includes(value)) list.push(value); });
  if (input) input.value = '';
  renderStatsChips();
  renderStatsFilterOptions();
  if (state.stats) renderStats();
}

function removeStatsFilterValue(key, index) {
  const list = state.statsFilters[key] || [];
  list.splice(index, 1);
  renderStatsChips();
  renderStatsFilterOptions();
  if (state.stats) renderStats();
}

function bindStatsInteractions() {
  $$('#cabinetGrid .server.clickable').forEach(el => {
    el.onclick = event => {
      event.stopPropagation();
      navigateToServerEdit(el.dataset.serial);
    };
  });
  $$('#cabinetGrid .slot').forEach(el => {
    el.ondblclick = () => handleStatsSlotDblClick(el);
  });
  $$('#cabinetGrid [data-stats-pick]').forEach(input => {
    input.onchange = () => {
      const item = { room: input.dataset.pickRoom, name: input.dataset.pickCabinet };
      const key = statsPickKey(item.room, item.name);
      state.statsSelected = (state.statsSelected || []).filter(x => statsPickKey(x.room, x.name) !== key);
      if (input.checked) state.statsSelected.push(item);
      input.closest('.cabinet')?.classList.toggle('selected', input.checked);
      updateStatsToolbar();
    };
  });
}

function bindStatsFilters() {
  const roomInput = $('#sfRoom');
  if (!roomInput) return;
  STATS_FILTER_FIELDS.forEach(key => {
    const input = $(STATS_FILTER_INPUTS[key]);
    if (!input) return;
    // 输入即筛：未回车的文本也参与过滤，正则/通配符随打随生效
    input.addEventListener('input', () => {
      if (!state.stats) return;
      if (key === 'room') renderStatsFilterOptions();
      renderStats();
    });
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
        event.preventDefault();
        addStatsFilterValue(key, input.value);
      } else if (event.key === 'Backspace' && !input.value && (state.statsFilters[key] || []).length) {
        state.statsFilters[key].pop();
        renderStatsChips();
        if (state.stats) renderStats();
      }
    });
    // 失焦提交延后一帧，避免点击机柜勾选框时被重渲染打断
    input.addEventListener('blur', () => {
      const pending = input.value.trim();
      if (pending) setTimeout(() => { if (input.value.trim()) addStatsFilterValue(key, input.value); }, 0);
    });
    input.addEventListener('change', () => { if (input.value.trim()) addStatsFilterValue(key, input.value); });
  });
  $$('.sf-chips').forEach(box => {
    box.onclick = event => {
      const button = event.target.closest('[data-sf-remove]');
      if (!button) return;
      removeStatsFilterValue(button.dataset.sfRemove, Number(button.dataset.sfIndex));
    };
  });
  $$('.sf-regex').forEach(button => {
    button.onclick = () => {
      const key = button.dataset.sfRegex;
      state.statsRegex[key] = !state.statsRegex[key];
      renderStatsChips();
      renderStatsFilterOptions();
      if (state.stats) renderStats();
    };
  });
  $('#sfReset').onclick = () => {
    STATS_FILTER_FIELDS.forEach(key => {
      state.statsFilters[key] = [];
      state.statsRegex[key] = false;
      const input = $(STATS_FILTER_INPUTS[key]);
      if (input) input.value = '';
    });
    renderStatsChips();
    renderStatsFilterOptions();
    if (state.stats) renderStats();
  };
  if ($('#sfSelectVisible')) $('#sfSelectVisible').onclick = selectVisibleStats;
  if ($('#sfClearSelected')) $('#sfClearSelected').onclick = clearStatsSelection;
  if ($('#sfExportSelected')) $('#sfExportSelected').onclick = () => {
    if (!(state.statsSelected || []).length) {
      toast('请先勾选机柜，或使用「导出筛选结果」', true);
      return;
    }
    exportStatsCabinets(state.statsSelected, $('#sfExportSelected'));
  };
  if ($('#sfExportVisible')) $('#sfExportVisible').onclick = () => {
    if (!(state.statsVisible || []).length) {
      toast('当前筛选没有可导出的机柜', true);
      return;
    }
    exportStatsCabinets(state.statsVisible, $('#sfExportVisible'));
  };
  renderStatsChips();
}

bindStatsFilters();
// 顶部快捷搜索：输入即筛（列表重渲染不影响输入框焦点）
if ($('#trashQuickSearch')) {
  $('#trashQuickSearch').addEventListener('input', () => {
    state.trashQuick = $('#trashQuickSearch').value;
    renderTrash();
  });
  // Esc 快速清空
  $('#trashQuickSearch').addEventListener('keydown', ev => {
    if (ev.key !== 'Escape') return;
    ev.target.value = '';
    state.trashQuick = '';
    renderTrash();
  });
}
// 高级筛选面板默认收起，按需展开
if ($('#trashAdvancedToggle')) $('#trashAdvancedToggle').onclick = () => {
  const panel = $('#trashSearchPanel');
  if (!panel) return;
  const open = panel.style.display === 'flex';
  panel.style.display = open ? 'none' : 'flex';
  $('#trashAdvancedToggle').textContent = open ? '⌕ 高级筛选' : '收起筛选';
};
if ($('#addTrashFilterBtn')) $('#addTrashFilterBtn').onclick = () => {
  state.trashFilters = collectTrashFilters();
  state.trashFilters.push({ field: trashFilterFields()[0], pattern: '' });
  renderTrashFilters();
};
if ($('#applyTrashFilterBtn')) $('#applyTrashFilterBtn').onclick = () => renderTrash();
if ($('#clearTrashFilterBtn')) $('#clearTrashFilterBtn').onclick = () => {
  state.trashFilters = [];
  state.trashQuick = '';
  const quick = $('#trashQuickSearch');
  if (quick) quick.value = '';
  renderTrashFilters();
  renderTrash();
};
bindFieldCombos();
bindTagFields();
loadFieldOptions();
if ($('#rackRequestForm')) {
  const form = $('#rackRequestForm');
  renderRackTagFields();
  loadCustomerOptions().then(() => bindCustomerInputs(form)).catch(e => toast(e.message, true));
  form.onsubmit = submitRackRequest;
  form.elements['序列号'].addEventListener('change', autofillRackOffFields);
  // 输入即带出（防抖），不必等失焦；否则直接点提交时客户id 还是空的
  form.elements['序列号'].addEventListener('input', () => {
    clearTimeout(rackAutofillTimer);
    rackAutofillTimer = setTimeout(autofillRackOffFields, 350);
  });
  form.elements['请求类型'].addEventListener('change', () => {
    syncRackOffFieldLocks();
    autofillRackOffFields();
  });
  syncRackOffFieldLocks();
}
if ($('#rackRequestImportInput')) $('#rackRequestImportInput').onchange = importRackRequests;
if ($('#rackRequestCancelEditBtn')) $('#rackRequestCancelEditBtn').onclick = resetRackRequestForm;
$$('[data-rack-request-status]').forEach(button => {
  button.onclick = async () => {
    state.rackRequestStatus = button.dataset.rackRequestStatus;
    state.rackRequestFilters = [];
    state.rackRequestExpanded = [];
    resetRackRequestForm();
    await loadRackRequests();
  };
});
if ($('#addRackRequestFilterBtn')) $('#addRackRequestFilterBtn').onclick = () => {
  state.rackRequestFilters = collectRackRequestFilters();
  state.rackRequestFilters.push({ field: RACK_REVIEW_FILTER_FIELDS[0], pattern: '' });
  renderRackRequestFilters();
};
if ($('#applyRackRequestFilterBtn')) $('#applyRackRequestFilterBtn').onclick = () => renderRackRequestList();
if ($('#clearRackRequestFilterBtn')) $('#clearRackRequestFilterBtn').onclick = () => {
  state.rackRequestFilters = [];
  renderRackRequestFilters();
  renderRackRequestList();
};
if ($('#settingsForm')) $('#settingsForm').onsubmit = saveSettings;
if ($('#manualBackupBtn')) $('#manualBackupBtn').onclick = runBackup;
if ($('#refreshSnapshotsBtn')) $('#refreshSnapshotsBtn').onclick = loadSnapshots;
if ($('#resetFlowStateBtn')) $('#resetFlowStateBtn').onclick = resetFlowState;
if ($('#addSystemUserBtn')) $('#addSystemUserBtn').onclick = () => {
  state.systemUsers.push({ '用户id': '', '密码': '', '身份': '业务人员', '业务单位': '', '所属机房': '' });
  renderSystemUsers();
};
if ($('#saveSystemUsersBtn')) $('#saveSystemUsersBtn').onclick = saveSystemUsers;
applyCapabilityVisibility();
loadEntity().catch(e => toast(e.message, true));
if (hasCapability('view_trash') && $('#trashBadge')) loadTrash().catch(() => {});
if (APP_ROLE === 'admin') refreshBadge();
