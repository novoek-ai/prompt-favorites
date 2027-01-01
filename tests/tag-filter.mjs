import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const importDir = path.join(root, 'tests', '.tag-import');
const shotsDir = path.join(root, 'tests', 'screenshots');
const STORAGE_KEY = 'prompt-favorites:v1';
const COLLAPSED_COUNT = 8;

const executablePath = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].filter(Boolean).find(existsSync);

if (!executablePath) {
  throw new Error('没有找到 Chrome 或 Edge，请用 CHROME_PATH 指定浏览器可执行文件。');
}

function startLocalServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.mjs'], {
      cwd: root,
      env: { ...process.env, PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('等待标签筛选测试服务启动超时。'));
    }, 10000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve({ child, url: match[0] + '/' });
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`标签筛选测试服务启动失败：code=${code} signal=${signal} ${stderr}`));
    });
  });
}

// 48 个标签、13 条提示词；前 8 个标签的次数为 11、8、7、7、6、5、5、4。
// 相同次数的标签故意不按名称排列，用来验证排序是稳定的。
function buildTagFixture() {
  const names = [
    '深入', '入门', '写作', '阅读', '复盘', '决策', '学习', '效率',
    '知识问答', '编程', '英语', '翻译', '总结', '会议纪要', '邮件', '周报',
    '数据分析', '表格', '演示文稿', '产品设计', '用户研究', '需求分析', '测试', '调试',
    '架构', '数据库', '网络安全', '自动化', '图像生成', '视频脚本', '文案', '营销',
    '运营', '客服', '招聘', '面试', '项目管理', '时间管理', '沟通', '演讲',
    '谈判', '财务', '法律', '医疗', '教育', '亲子', '旅行', '摄影'
  ];
  const counts = [11, 8, 7, 7, 6, 5, 5, 4, 3, 3, 3, 2, 2, 2, 2, ...Array(33).fill(1)];
  assert.equal(names.length, 48);
  assert.equal(counts.length, 48);

  const prompts = Array.from({ length: 13 }, (_, index) => ({
    id: 'tag-filter-' + index,
    title: '标签样本 ' + String(index + 1).padStart(2, '0'),
    tags: [],
    content: '用于检查标签筛选区的布局。',
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()
  }));

  let cursor = 0;
  names.forEach((name, tagIndex) => {
    for (let used = 0; used < counts[tagIndex]; used += 1) {
      let tries = 0;
      while (prompts[cursor].tags.length >= 8 || prompts[cursor].tags.includes(name)) {
        cursor = (cursor + 1) % prompts.length;
        tries += 1;
        if (tries > prompts.length) {
          throw new Error('测试数据装不下标签：' + name);
        }
      }
      prompts[cursor].tags.push(name);
      cursor = (cursor + 1) % prompts.length;
    }
  });
  return prompts;
}

const FIXTURE = buildTagFixture();

function expectedTagStats(prompts) {
  const counts = new Map();
  prompts.forEach((prompt) => {
    prompt.tags.forEach((tag) => counts.set(tag, (counts.get(tag) || 0) + 1));
  });
  return Array.from(counts, ([name, count], index) => ({ name, count, index }))
    .sort((a, b) => b.count - a.count || a.index - b.index)
    .map(({ name, count }) => ({ name, count }));
}

function buildSmallFixture(tagNames) {
  return tagNames.map((tag, index) => ({
    id: 'small-' + index,
    title: '小样本 ' + String(index + 1).padStart(2, '0'),
    tags: [tag],
    content: '用于验证 8 个标签的边界。',
    createdAt: new Date(Date.UTC(2026, 1, 1, 0, index)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 1, 1, 0, index)).toISOString()
  }));
}

let baseUrl = '';
let serverProcess = null;
let browser = null;
let context = null;
let page = null;
let passed = 0;
const runtimeErrors = [];

async function readUi() {
  return page.evaluate(() => {
    const filter = document.querySelector('#tag-filter');
    const filterBox = filter.getBoundingClientRect();
    const buttons = Array.from(filter.querySelectorAll('.tag-button'));
    const tops = [];
    const layout = buttons.map((button) => {
      const box = button.getBoundingClientRect();
      const top = Math.round(box.top);
      if (!tops.includes(top)) tops.push(top);
      return {
        action: button.dataset.tagAction,
        left: box.left,
        right: box.right,
        top,
        width: box.width,
        height: box.height
      };
    });
    return {
      collapsedClass: filter.classList.contains('tag-filter--collapsed'),
      filterLeft: filterBox.left,
      filterRight: filterBox.right,
      filterScrollWidth: filter.scrollWidth,
      filterClientWidth: filter.clientWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      viewportWidth: window.innerWidth,
      rows: tops.length,
      layout,
      items: buttons.map((button) => ({
        action: button.dataset.tagAction,
        name: button.dataset.tagName || null,
        label: button.querySelector('.tag-label')
          ? button.querySelector('.tag-label').textContent
          : button.textContent.trim(),
        count: button.querySelector('.tag-count') ? button.querySelector('.tag-count').textContent : null,
        pressed: button.getAttribute('aria-pressed'),
        expanded: button.getAttribute('aria-expanded')
      }))
    };
  });
}

function tagLocator(name) {
  return page.locator(`#tag-filter .tag-button[data-tag-action="tag"][data-tag-name="${name}"]`);
}

function toggleLocator() {
  return page.locator('#tag-filter .tag-toggle');
}

async function storedRaw() {
  return page.evaluate((key) => localStorage.getItem(key), STORAGE_KEY);
}

async function readStored() {
  return JSON.parse(await storedRaw());
}

async function loadPrompts(items) {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(
    ({ key, prompts }) => localStorage.setItem(key, JSON.stringify({ version: 1, prompts })),
    { key: STORAGE_KEY, prompts: items }
  );
  await page.reload({ waitUntil: 'networkidle' });
  await page.evaluate(() => window.scrollTo(0, 0));
}

async function loadFixture() {
  await loadPrompts(FIXTURE);
}

async function visibleTitles() {
  return page.locator('.prompt-card .card-title').allTextContents();
}

async function search(value) {
  await page.locator('#search-input').fill(value);
}

async function addPrompt({ title, tags, content }) {
  await page.locator('#add-prompt').click();
  await page.locator('#prompt-dialog').waitFor({ state: 'visible' });
  await page.locator('#prompt-title').fill(title);
  await page.locator('#prompt-tags').fill(tags);
  await page.locator('#prompt-content').fill(content);
  await page.locator('#save-prompt').click();
  await page.locator('#prompt-dialog').waitFor({ state: 'hidden' });
}

function cardByTitle(title) {
  return page.locator('.prompt-card').filter({
    has: page.locator('.card-title', { hasText: new RegExp('^' + title + '$') })
  });
}

async function run(name, callback) {
  await callback();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

function assertCollapsedGeometry(ui, expectedRows = 1) {
  assert.equal(ui.documentScrollWidth, ui.viewportWidth, '页面不应横向滚动');
  assert.equal(ui.filterScrollWidth, ui.filterClientWidth, '标签区不应横向溢出');
  assert.equal(ui.rows, expectedRows, '收起后的胶囊行数不符合预期');
  ui.layout.forEach((item, index) => {
    assert.ok(item.left >= ui.filterLeft - 1, `第 ${index + 1} 个胶囊左侧溢出`);
    assert.ok(item.right <= ui.filterRight + 1, `第 ${index + 1} 个胶囊右侧溢出`);
    assert.ok(item.height >= 42, `第 ${index + 1} 个胶囊太矮`);
    assert.ok(item.width >= 42, `第 ${index + 1} 个胶囊太窄`);
  });
}

async function runTests() {
  await mkdir(importDir, { recursive: true });
  await mkdir(shotsDir, { recursive: true });

  await run('默认收起：全部 + 前 8 个标签 + 动态展开按钮，正好一行且不截断', async () => {
    await loadFixture();
    const stored = await readStored();
    const expected = expectedTagStats(stored.prompts);
    assert.equal(expected.length, 48);
    assert.deepEqual(expected.slice(0, 8).map((tag) => tag.name), [
      '深入', '入门', '阅读', '写作', '复盘', '决策', '学习', '效率'
    ]);
    assert.deepEqual(expected.slice(0, 8).map((tag) => tag.count), [11, 8, 7, 7, 6, 5, 5, 4]);

    const ui = await readUi();
    assert.equal(ui.items.length, 10);
    assert.deepEqual(ui.items.map((item) => item.action), [
      'all',
      ...Array(8).fill('tag'),
      'toggle'
    ]);
    assert.equal(ui.items[0].label, '全部');
    assert.equal(ui.items[0].count, '13');
    assert.equal(ui.items[0].pressed, 'true');
    assert.deepEqual(
      ui.items.slice(1, 9).map((item) => ({ name: item.name, count: Number(item.count), pressed: item.pressed })),
      expected.slice(0, 8).map((tag) => ({ name: tag.name, count: tag.count, pressed: 'false' }))
    );

    const toggle = ui.items[9];
    assert.equal(toggle.label, '展开其余 40 个标签 ▾');
    assert.equal(toggle.expanded, 'false');
    assert.equal(toggle.count, null);
    assert.equal(toggle.pressed, null);
    assert.equal(ui.collapsedClass, true);
    assertCollapsedGeometry(ui, 1);

    const visual = await toggleLocator().evaluate((button) => {
      const style = getComputedStyle(button);
      return {
        borderStyle: style.borderTopStyle,
        borderRadius: style.borderTopLeftRadius,
        countBadges: button.querySelectorAll('.tag-count').length,
        tagLabelNodes: button.querySelectorAll('.tag-label').length
      };
    });
    assert.equal(visual.borderStyle, 'dashed');
    assert.equal(visual.borderRadius, '999px');
    assert.equal(visual.countBadges, 0);
    assert.equal(visual.tagLabelNodes, 0);

    const truncated = await page.locator('#tag-filter .tag-label').evaluateAll((labels) =>
      labels.filter((label) => label.scrollWidth > label.clientWidth + 1).map((label) => label.textContent)
    );
    assert.deepEqual(truncated, [], '1280px 桌面收起时前 8 个标签的名称都应完整可见');

    const positions = await page.evaluate(() => {
      const filter = document.querySelector('#tag-filter').getBoundingClientRect();
      const firstCard = document.querySelector('.prompt-card').getBoundingClientRect();
      return { filterBottom: filter.bottom, firstCardTop: firstCard.top, viewportHeight: innerHeight };
    });
    assert.ok(positions.firstCardTop > positions.filterBottom);
    assert.ok(positions.firstCardTop < positions.viewportHeight, '收起后首屏应能看到第一条提示词');
    assert.ok(positions.firstCardTop - positions.filterBottom < 120, '提示词列表应紧跟在标签区下方');
  });

  await run('展开/收起：显示全部 48 个标签，按次数降序且同次数保持原相对顺序', async () => {
    await loadFixture();
    const stored = await readStored();
    const expected = expectedTagStats(stored.prompts);
    await search('用于检查');
    assert.equal((await visibleTitles()).length, 13);
    const beforeRaw = await storedRaw();

    await toggleLocator().click();
    assert.equal(await page.locator('#search-input').inputValue(), '用于检查');
    assert.equal((await visibleTitles()).length, 13);
    const expanded = await readUi();
    assert.equal(expanded.collapsedClass, false);
    assert.equal(expanded.items.length, 50, '全部 + 48 个标签 + 收起按钮');
    assert.equal(expanded.items[0].action, 'all');
    assert.equal(expanded.items.at(-1).action, 'toggle');
    assert.equal(expanded.items.at(-1).label, '收起标签 ▴');
    assert.equal(expanded.items.at(-1).expanded, 'true');
    assert.equal(expanded.items.at(-1).count, null);
    assert.deepEqual(
      expanded.items.slice(1, 49).map((item) => ({ name: item.name, count: Number(item.count) })),
      expected,
      '展开后的标签应按数量降序稳定排序'
    );
    for (let index = 1; index < expected.length; index += 1) {
      assert.ok(expected[index - 1].count >= expected[index].count);
    }
    assert.equal(expanded.documentScrollWidth, expanded.viewportWidth);
    assert.equal(expanded.filterScrollWidth, expanded.filterClientWidth);
    assert.equal(await storedRaw(), beforeRaw, '展开不应写入 localStorage');

    await toggleLocator().click();
    assert.equal(await page.locator('#search-input').inputValue(), '用于检查');
    assert.equal((await visibleTitles()).length, 13);
    assert.equal(await storedRaw(), beforeRaw, '收起不应写入 localStorage');
    const collapsed = await readUi();
    assertCollapsedGeometry(collapsed, 1);
    assert.equal(collapsed.items.at(-1).label, '展开其余 40 个标签 ▾');
    assert.equal(collapsed.items.at(-1).expanded, 'false');
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.tagAction), 'toggle');
    await search('');
  });

  await run('选中靠后标签：展开时不自动收起，收起后放在全部后面并保持筛选', async () => {
    await loadFixture();
    const stored = await readStored();
    const beforeRaw = await storedRaw();
    const knowledgeTitles = stored.prompts.filter((prompt) => prompt.tags.includes('知识问答')).map((prompt) => prompt.title);
    assert.equal(knowledgeTitles.length, 3);

    await toggleLocator().click();
    await tagLocator('知识问答').click();
    let ui = await readUi();
    assert.equal(ui.collapsedClass, false, '展开状态下点标签不应自动收起');
    assert.equal(ui.items.at(-1).action, 'toggle');
    assert.equal(ui.items.at(-1).expanded, 'true');
    assert.equal(ui.items.at(-1).label, '收起标签 ▴');
    assert.equal(ui.items.find((item) => item.name === '知识问答').pressed, 'true');
    assert.deepEqual(await visibleTitles(), knowledgeTitles);
    assert.equal(await storedRaw(), beforeRaw, '筛选不应写入 localStorage');

    await search('标签样本');
    assert.deepEqual(await visibleTitles(), knowledgeTitles);
    await toggleLocator().click();
    ui = await readUi();
    assert.equal(ui.collapsedClass, true);
    assert.equal(ui.items.length, 10);
    assert.equal(ui.items[0].action, 'all');
    assert.equal(ui.items[0].pressed, 'false');
    assert.equal(ui.items[1].name, '知识问答', '已选隐藏标签应放在全部后面');
    assert.equal(ui.items[1].pressed, 'true');
    assert.equal(ui.items[1].count, '3');
    assert.deepEqual(
      ui.items.slice(2, 9).map((item) => item.name),
      expectedTagStats(stored.prompts).slice(0, 7).map((tag) => tag.name),
      '其余可见标签应取前 7 个，总数保持 8 个标签名额'
    );
    assert.equal(ui.items[9].label, '展开其余 40 个标签 ▾');
    assert.equal(ui.items[9].expanded, 'false');
    assert.equal(await page.locator('#search-input').inputValue(), '标签样本');
    assert.deepEqual(await visibleTitles(), knowledgeTitles, '收起不应改变搜索、筛选结果和列表顺序');
    assert.equal(await tagLocator('知识问答').isVisible(), true);
    assert.equal(await storedRaw(), beforeRaw);
    assertCollapsedGeometry(ui, 1);

    await search('');
    assert.deepEqual(await visibleTitles(), knowledgeTitles);
    assert.equal((await readUi()).items[1].pressed, 'true', '清空搜索不应清除已选标签');
    await page.locator('#tag-filter [data-tag-action="all"]').click();
    ui = await readUi();
    assert.equal(ui.items.at(-1).expanded, 'false', '点「全部」不应改变当前收起状态');
    assert.equal(ui.collapsedClass, true);
    await tagLocator('入门').click();
    ui = await readUi();
    assert.equal(ui.items.at(-1).expanded, 'false', '收起状态下点标签不应自动展开');
    assert.equal(ui.collapsedClass, true);
    assert.equal(ui.items.find((item) => item.name === '入门').pressed, 'true');
    assert.deepEqual(
      ui.items.slice(1, 9).map((item) => item.name),
      expectedTagStats(stored.prompts).slice(0, 8).map((tag) => tag.name),
      '已选标签本来就在前 8 个时保持原本的排序位置'
    );
    const beginnerTitles = stored.prompts.filter((prompt) => prompt.tags.includes('入门')).map((prompt) => prompt.title);
    assert.deepEqual(await visibleTitles(), beginnerTitles);
    await page.locator('#tag-filter [data-tag-action="all"]').click();
    assert.equal((await visibleTitles()).length, 13);
  });

  await run('展开时新增带新标签：保持展开，标签按新次数重排；刷新回到收起且数据完整', async () => {
    await loadFixture();
    await toggleLocator().click();
    await addPrompt({
      title: '新增的标签测试',
      tags: '深入，新标签',
      content: '新增条目：用来验证展开状态保持。'
    });
    const afterAdd = await readStored();
    assert.equal(afterAdd.prompts.length, 14);
    assert.equal(afterAdd.prompts.filter((prompt) => prompt.title === '新增的标签测试').length, 1);
    const expected = expectedTagStats(afterAdd.prompts);
    assert.equal(expected.length, 49);
    assert.equal(expected.find((tag) => tag.name === '深入').count, 12);
    assert.equal(expected.find((tag) => tag.name === '新标签').count, 1);
    assert.equal(expected.find((tag) => tag.name === '知识问答').count, 3);

    let ui = await readUi();
    assert.equal(ui.collapsedClass, false, '新增后应保持展开');
    assert.equal(ui.items.length, 51, '全部 + 49 个标签 + 收起按钮');
    assert.equal(ui.items.at(-1).label, '收起标签 ▴');
    assert.equal(ui.items.at(-1).expanded, 'true');
    assert.deepEqual(
      ui.items.slice(1, 50).map((item) => ({ name: item.name, count: Number(item.count) })),
      expected,
      '新增后标签应仍按次数稳定排序，新标签在其次数对应的位置'
    );
    assert.ok(ui.items.some((item) => item.name === '新标签' && item.count === '1'));
    assert.equal(ui.items[0].count, '14');
    const afterAddRaw = await storedRaw();
    const beforeTitles = FIXTURE.map((prompt) => ({ title: prompt.title, content: prompt.content, tags: prompt.tags }));
    for (const original of beforeTitles) {
      const current = afterAdd.prompts.find((prompt) => prompt.title === original.title);
      assert.ok(current, '刷新前原条目 ' + original.title + ' 不应丢失');
      assert.equal(current.content, original.content);
      assert.deepEqual(current.tags, original.tags);
    }
    assert.ok(afterAdd.prompts.every((prompt) => prompt.pinned === false && prompt.lastUsedAt === null));

    await page.reload({ waitUntil: 'networkidle' });
    ui = await readUi();
    assert.equal(ui.collapsedClass, true, '刷新后应回到默认收起');
    assert.equal(ui.items.length, 10);
    assert.equal(ui.items.at(-1).expanded, 'false');
    assert.equal(ui.items.at(-1).label, '展开其余 41 个标签 ▾', '隐藏数量应随新增标签动态变化');
    assert.deepEqual(ui.items.slice(1, 9).map((item) => item.name), expected.slice(0, 8).map((tag) => tag.name));
    assertCollapsedGeometry(ui, 1);
    assert.equal(await storedRaw(), afterAddRaw);
    assert.equal((await visibleTitles()).length, 14);
  });

  await run('收起且选中隐藏标签时：新增、编辑、删除后不重置状态或筛选', async () => {
    await loadFixture();
    await toggleLocator().click();
    await tagLocator('知识问答').click();
    await toggleLocator().click();
    assert.equal((await readUi()).items[1].name, '知识问答');
    assert.equal((await readUi()).items[1].pressed, 'true');

    await addPrompt({
      title: '收起时新增',
      tags: '知识问答, 新标签二',
      content: '折叠状态下新增。'
    });
    let stored = await readStored();
    assert.equal(stored.prompts.length, 14);
    let ui = await readUi();
    assert.equal(ui.collapsedClass, true, '收起状态下新增不应自动展开');
    assert.equal(ui.items.at(-1).expanded, 'false');
    assert.equal(ui.items.at(-1).label, '展开其余 41 个标签 ▾');
    let stats = expectedTagStats(stored.prompts);
    assert.ok(stats.findIndex((tag) => tag.name === '知识问答') < COLLAPSED_COUNT, '此时知识问答应已凭次数进入前 8');
    assert.equal(ui.items.find((item) => item.name === '知识问答').pressed, 'true');
    assert.equal(ui.items.find((item) => item.name === '知识问答').count, '4');
    assert.deepEqual(ui.items.slice(1, 9).map((item) => item.name), stats.slice(0, 8).map((tag) => tag.name));
    assert.equal(await tagLocator('知识问答').isVisible(), true);
    let titles = await visibleTitles();
    assert.equal(titles.length, 4);
    assert.ok(titles.includes('收起时新增'));

    await cardByTitle('收起时新增').locator('[data-action="edit"]').click();
    await page.locator('#prompt-dialog').waitFor({ state: 'visible' });
    await page.locator('#prompt-title').fill('收起时编辑后');
    await page.locator('#prompt-content').fill('折叠状态下编辑后的正文。');
    await page.locator('#save-prompt').click();
    await page.locator('#prompt-dialog').waitFor({ state: 'hidden' });
    ui = await readUi();
    assert.equal(ui.collapsedClass, true, '收起状态下编辑不应自动展开');
    stats = expectedTagStats((await readStored()).prompts);
    assert.equal(ui.items.find((item) => item.name === '知识问答').pressed, 'true');
    assert.equal(ui.items.find((item) => item.name === '知识问答').count, '4');
    assert.deepEqual(ui.items.slice(1, 9).map((item) => item.name), stats.slice(0, 8).map((tag) => tag.name));
    titles = await visibleTitles();
    assert.ok(titles.includes('收起时编辑后'));
    assert.ok(!titles.includes('收起时新增'));
    stored = await readStored();
    const edited = stored.prompts.find((prompt) => prompt.title === '收起时编辑后');
    assert.equal(edited.content, '折叠状态下编辑后的正文。');

    await cardByTitle('收起时编辑后').locator('[data-action="delete"]').click();
    await page.locator('#delete-dialog').waitFor({ state: 'visible' });
    await page.locator('#delete-confirm').click();
    await page.locator('#delete-dialog').waitFor({ state: 'hidden' });
    ui = await readUi();
    assert.equal(ui.collapsedClass, true, '收起状态下删除不应自动展开');
    assert.equal(ui.items.at(-1).expanded, 'false');
    assert.equal(ui.items.at(-1).label, '展开其余 40 个标签 ▾');
    assert.equal(ui.items[1].name, '知识问答');
    assert.equal(ui.items[1].pressed, 'true');
    assert.equal(ui.items[1].count, '3');
    assert.equal(await tagLocator('知识问答').isVisible(), true);
    titles = await visibleTitles();
    assert.equal(titles.length, 3);
    assert.ok(!titles.includes('收起时编辑后'));
    stored = await readStored();
    assert.equal(stored.prompts.length, 13);
    assert.equal(stored.prompts.some((prompt) => prompt.title === '收起时编辑后'), false);
  });

  await run('导入备份：保留展开状态和选中标签，合并后筛选结果立即包含导入条目', async () => {
    await loadFixture();
    await toggleLocator().click();
    await tagLocator('知识问答').click();
    await search('标签样本');
    const before = await readStored();
    const backup = {
      app: '提示词收藏夹',
      version: 1,
      exportedAt: '2027-01-01T08:00:00.000Z',
      prompts: before.prompts.concat({
        id: 'tag-filter-imported',
        title: '导入的标签测试',
        tags: ['知识问答', '导入新标签'],
        content: '导入备份中的新条目。',
        createdAt: '2027-01-01T07:00:00.000Z',
        updatedAt: '2027-01-01T07:00:00.000Z',
        pinned: false,
        lastUsedAt: null
      })
    };
    const backupPath = path.join(importDir, 'tag-filter-backup.json');
    await writeFile(backupPath, JSON.stringify(backup, null, 2), 'utf8');
    await page.locator('#import-file').setInputFiles(backupPath);
    await page.locator('#import-dialog').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#import-mode-merge').isChecked(), true);
    assert.match(await page.locator('#import-impact').textContent(), /加入 1 条/);
    await page.locator('#import-confirm').click();
    await page.locator('#import-dialog').waitFor({ state: 'hidden' });

    const stored = await readStored();
    assert.equal(stored.prompts.length, 14, '同 ID 条目不应重复，只合并一条新条目');
    assert.equal(new Set(stored.prompts.map((prompt) => prompt.id)).size, 14);
    assert.equal(stored.prompts.filter((prompt) => prompt.title === '导入的标签测试').length, 1);
    assert.equal(await page.locator('#search-input').inputValue(), '');

    let ui = await readUi();
    assert.equal(ui.collapsedClass, false, '导入重渲染后应保持展开');
    assert.equal(ui.items.at(-1).label, '收起标签 ▴');
    assert.equal(ui.items.at(-1).expanded, 'true');
    assert.equal(ui.items[0].count, '14');
    assert.equal(ui.items.find((item) => item.name === '知识问答').pressed, 'true');
    assert.equal(ui.items.find((item) => item.name === '知识问答').count, '4');
    assert.ok(ui.items.some((item) => item.name === '导入新标签' && item.count === '1'));
    assert.deepEqual(
      ui.items.slice(1, 50).map((item) => ({ name: item.name, count: Number(item.count) })),
      expectedTagStats(stored.prompts)
    );
    let titles = await visibleTitles();
    assert.equal(titles.length, 4, '选中标签的筛选应保留，并包含合并进来的条目');
    assert.ok(titles.includes('导入的标签测试'));

    await toggleLocator().click();
    ui = await readUi();
    assert.equal(ui.collapsedClass, true);
    assert.equal(ui.items[1].name, '知识问答');
    assert.equal(ui.items[1].pressed, 'true');
    assert.equal(ui.items[1].count, '4');
    assert.equal(ui.items.at(-1).label, '展开其余 41 个标签 ▾');
    assert.equal((await visibleTitles()).length, 4);
  });

  await run('边界：8 个标签全部直接显示且没有按钮；第 9 个才出现「展开其余 1 个标签」', async () => {
    const eight = ['甲一', '乙二', '丙三', '丁四', '戊五', '己六', '庚七', '辛八'];
    await loadPrompts(buildSmallFixture(eight));
    let ui = await readUi();
    assert.equal(ui.items.length, 9, '全部 + 8 个标签，无展开按钮');
    assert.equal(ui.items.some((item) => item.action === 'toggle'), false);
    assert.equal(await page.locator('.tag-toggle').count(), 0);
    assert.equal(ui.collapsedClass, false);
    assert.deepEqual(ui.items.slice(1).map((item) => item.name), eight);

    await loadPrompts(buildSmallFixture(eight.concat('壬九')));
    ui = await readUi();
    assert.equal(ui.items.length, 10, '全部 + 前 8 个 + 展开 1 个');
    assert.equal(ui.items.at(-1).action, 'toggle');
    assert.equal(ui.items.at(-1).label, '展开其余 1 个标签 ▾');
    assert.equal(ui.items.at(-1).expanded, 'false');
    assert.equal(ui.items.some((item) => item.name === '壬九'), false);
    await toggleLocator().click();
    ui = await readUi();
    assert.equal(ui.items.length, 11);
    assert.equal(ui.items.at(-1).label, '收起标签 ▴');
    assert.equal(ui.items.at(-1).expanded, 'true');
    assert.equal(ui.items.at(-2).name, '壬九');
  });

  await run('390px 手机：默认只显示 10 个胶囊、自然换行且不横向溢出，展开选择后收起仍可见', async () => {
    await loadFixture();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload({ waitUntil: 'networkidle' });
    const stored = await readStored();
    const beforeRaw = await storedRaw();
    let ui = await readUi();
    assert.equal(ui.viewportWidth, 390);
    assert.equal(ui.items.length, 10);
    assert.equal(ui.items.at(-1).label, '展开其余 40 个标签 ▾');
    assert.equal(ui.items.at(-1).expanded, 'false');
    assertCollapsedGeometry(ui, 3);
    assert.ok(ui.rows >= 2 && ui.rows <= 3, '390px 下默认 10 个胶囊应自然换成两三行');
    assert.equal(await toggleLocator().isVisible(), true);
    await page.screenshot({ path: path.join(shotsDir, 'tag-mobile-collapsed.png'), fullPage: false });

    await toggleLocator().click();
    ui = await readUi();
    assert.equal(ui.items.length, 50);
    assert.deepEqual(
      ui.items.slice(1, 49).map((item) => ({ name: item.name, count: Number(item.count) })),
      expectedTagStats(stored.prompts)
    );
    assert.equal(ui.items.at(-1).label, '收起标签 ▴');
    assert.equal(ui.items.at(-1).expanded, 'true');
    assert.equal(ui.documentScrollWidth, 390);
    assert.equal(ui.filterScrollWidth, ui.filterClientWidth);
    assert.ok(ui.rows > 3, '展开后应自然换行显示全部标签');
    const expandedButtonCount = ui.layout.length;
    await page.locator('#tag-filter .tag-button[data-tag-name="知识问答"]').scrollIntoViewIfNeeded();
    await page.locator('#tag-filter .tag-button[data-tag-name="知识问答"]').click();
    let titles = await visibleTitles();
    assert.equal(titles.length, 3);
    const expectedTitles = stored.prompts
      .filter((prompt) => prompt.tags.includes('知识问答'))
      .map((prompt) => prompt.title);
    assert.deepEqual(titles, expectedTitles);
    assert.equal((await tagLocator('知识问答').getAttribute('aria-pressed')), 'true');
    assert.equal((await toggleLocator().getAttribute('aria-expanded')), 'true');
    await page.screenshot({ path: path.join(shotsDir, 'tag-mobile-selected-expanded.png'), fullPage: false });

    await toggleLocator().click();
    ui = await readUi();
    assert.equal(ui.collapsedClass, true);
    assert.equal(ui.items.length, 10);
    assert.equal(ui.items[1].name, '知识问答');
    assert.equal(ui.items[1].pressed, 'true');
    assert.equal(ui.items.at(-1).label, '展开其余 40 个标签 ▾');
    assert.equal(ui.items.at(-1).expanded, 'false');
    assert.ok(ui.rows >= 2 && ui.rows <= 4);
    assert.equal(ui.documentScrollWidth, 390);
    assert.equal(ui.filterScrollWidth, ui.filterClientWidth);
    ui.layout.forEach((item) => {
      assert.ok(item.left >= ui.filterLeft - 1 && item.right <= ui.filterRight + 1);
      assert.ok(item.height >= 44 && item.width >= 44, '手机上的胶囊触控区域应至少 44px');
    });
    assert.equal(await tagLocator('知识问答').isVisible(), true);
    assert.equal(await tagLocator('知识问答').evaluate((button) => {
      const box = button.getBoundingClientRect();
      return box.top >= 0 && box.bottom <= window.innerHeight && box.left >= 0 && box.right <= window.innerWidth;
    }), true, '收起后已选标签应仍在手机视口内可见');
    assert.deepEqual(await visibleTitles(), expectedTitles, '收起后列表仍应是选中标签的筛选结果');
    assert.equal(await storedRaw(), beforeRaw, '手机上的展开、筛选、收起不写入 localStorage');
    await page.screenshot({ path: path.join(shotsDir, 'tag-mobile-collapsed-selected.png'), fullPage: false });

    await page.reload({ waitUntil: 'networkidle' });
    ui = await readUi();
    assert.equal(ui.items.length, 10);
    assert.equal(ui.items.at(-1).expanded, 'false');
    assert.equal(ui.items.some((item) => item.pressed === 'true' && item.action === 'tag'), false);
    assertCollapsedGeometry(ui, 3);
    assert.equal((await visibleTitles()).length, 13);
    assert.equal(await storedRaw(), beforeRaw, '手机刷新后数据应原样保留');
    assert.equal(expandedButtonCount, 50);
  });

  assert.deepEqual(runtimeErrors, [], '页面运行期间不应出现脚本错误');
}

try {
  const started = await startLocalServer();
  serverProcess = started.child;
  baseUrl = started.url;
  browser = await chromium.launch({ headless: true, executablePath });
  context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    deviceScaleFactor: 1
  });
  context.setDefaultTimeout(8000);
  page = await context.newPage();
  page.on('pageerror', (error) => runtimeErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') runtimeErrors.push(message.text());
  });
  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await runTests();
  console.log('\n全部 ' + passed + ' 组标签筛选验收通过。');
} catch (error) {
  console.error('\n' + (error.stack || error));
  process.exitCode = 1;
} finally {
  if (context) await context.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (serverProcess) serverProcess.kill();
  await rm(importDir, { recursive: true, force: true }).catch(() => {});
}
