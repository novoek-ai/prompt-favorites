import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let baseUrl = process.env.BASE_URL || '';
let origin = baseUrl ? new URL(baseUrl).origin : '';
let serverProcess = null;
const profileDir = path.join(root, 'tests', '.profile');
const shotsDir = path.join(root, 'tests', 'screenshots');
const importDir = path.join(root, 'tests', '.import');
const otherProfileDir = path.join(root, 'tests', '.other-profile');
const STORAGE_KEY = 'prompt-favorites:v1';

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

const SEEDS = [
  {
    title: '修页面问题',
    tags: ['修复'],
    content:
      '现象：【我看到了什么，什么条件下】位置：【改哪里】期望：【改完应该是什么样】做法：【允许怎么改】范围：只改这一处，不要动其他已完成的部分。验收：【怎么检查改对了】改完告诉我你改了什么、保留了什么。'
  },
  {
    title: '做新功能',
    tags: ['开发'],
    content:
      '目标：【要做成什么】给谁用：【谁，在什么设备上】功能要求：【逐条列清】不要做：【明确排除的功能】验收：【逐条可检查的标准】'
  },
  {
    title: '解释概念',
    tags: ['学习'],
    content: '用大白话解释【概念】：它是什么、为什么需要它、举一个我生活里的例子、我最容易搞错的点是什么。'
  }
];

// 升级前的本地数据形态：没有 pinned / lastUsedAt 字段。
const LEGACY_PROMPTS = SEEDS.map((seed, index) => ({
  id: 'legacy-' + ['fix', 'feature', 'explain'][index],
  title: seed.title,
  tags: seed.tags.slice(),
  content: seed.content,
  createdAt: '2025-0' + (index + 1) + '-01T08:00:00.000Z',
  updatedAt: '2025-0' + (index + 1) + '-15T12:30:00.000Z'
}));

// 用于验证置顶、最近使用、从未使用三种排序的组合数据。
const SORT_FIXTURE = [
  {
    id: 'sort-a',
    title: '甲·普通开发',
    tags: ['共用', '开发'],
    content: '共同关键词：排序验证。\n甲没有用过。',
    createdAt: '2025-03-01T08:00:00.000Z',
    updatedAt: '2025-03-01T08:00:00.000Z',
    pinned: false,
    lastUsedAt: null
  },
  {
    id: 'sort-b',
    title: '乙·置顶开发',
    tags: ['共用', '开发'],
    content: '共同关键词：排序验证。\n乙置顶，从未使用。',
    createdAt: '2025-03-02T08:00:00.000Z',
    updatedAt: '2025-03-02T08:00:00.000Z',
    pinned: true,
    lastUsedAt: null
  },
  {
    id: 'sort-c',
    title: '丙·普通学习',
    tags: ['共用', '学习'],
    content: '共同关键词：排序验证。\n丙没有用过。',
    createdAt: '2025-03-03T08:00:00.000Z',
    updatedAt: '2025-03-03T08:00:00.000Z',
    pinned: false,
    lastUsedAt: null
  },
  {
    id: 'sort-d',
    title: '丁·最近使用',
    tags: ['共用', '学习'],
    content: '共同关键词：排序验证。\n丁最近用过。',
    createdAt: '2025-03-04T08:00:00.000Z',
    updatedAt: '2025-03-04T08:00:00.000Z',
    pinned: false,
    lastUsedAt: '2025-03-06T09:00:00.000Z'
  },
  {
    id: 'sort-e',
    title: '戊·较早使用',
    tags: ['共用', '开发'],
    content: '共同关键词：排序验证。\n戊较早用过。',
    createdAt: '2025-03-05T08:00:00.000Z',
    updatedAt: '2025-03-05T08:00:00.000Z',
    pinned: false,
    lastUsedAt: '2025-03-05T09:00:00.000Z'
  }
];

const LOCAL_ONLY_PROMPT = {
  id: 'local-only',
  title: '只在本机的条目',
  tags: ['本地'],
  content: '这条只在本机，不来自备份。',
  createdAt: '2025-04-01T08:00:00.000Z',
  updatedAt: '2025-04-02T08:00:00.000Z'
};

const WORK_TITLE = '写周报';
const WORK_TITLE_V2 = '写周报（新版）';
const WORK_CONTENT_V1 = '目标：把本周的进展、风险和下一步写清楚。\n验收：每条结论都有事实依据。';
const WORK_CONTENT_V2 = '目标：把本周的进展、风险和下一步写清楚。\n验收：每条结论都有事实依据，并写明负责人。';

let context;
let page;
let passed = 0;
const runtimeErrors = [];
const requests = [];
let exportedBackup = null;
let exportedBackupPath = '';
let mergeBackupPath = '';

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
      reject(new Error('等待测试用本地服务启动超时。'));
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
      reject(new Error(`测试用本地服务启动失败：code=${code} signal=${signal} ${stderr}`));
    });
  });
}

async function openProfile() {
  context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    executablePath,
    viewport: { width: 1280, height: 900 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    acceptDownloads: true
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  page = context.pages()[0] || (await context.newPage());
  page.on('pageerror', (error) => runtimeErrors.push('pageerror: ' + error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') {
      runtimeErrors.push('console.error: ' + message.text());
    }
  });
  page.on('request', (request) => requests.push(request.url()));
  await page.goto(baseUrl, { waitUntil: 'networkidle' });
}

async function runTest(name, body) {
  try {
    await body();
    passed += 1;
    console.log('PASS  ' + name);
  } catch (error) {
    console.error('FAIL  ' + name);
    throw error;
  }
}

function cardByTitle(title) {
  return page
    .locator('.prompt-card')
    .filter({ has: page.getByRole('heading', { name: title, exact: true }) });
}

function tagChip(name) {
  return page.locator('#tag-filter').getByRole('button', { name: new RegExp('标签“' + escapeRegExp(name) + '”') });
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function visibleTitles() {
  return page.locator('.card-title').allTextContents();
}

async function readStored() {
  return JSON.parse(await page.evaluate((key) => window.localStorage.getItem(key), STORAGE_KEY));
}

async function search(text) {
  await page.locator('#search-input').fill(text);
}

async function clipboardText() {
  return page.evaluate(() => navigator.clipboard.readText());
}

function normalizeClipboard(value) {
  // Windows 剪贴板使用 CRLF 表示换行；比较时统一为正文使用的 LF。
  return value.replace(/\r\n/g, '\n');
}

async function replaceStoredPrompts(prompts) {
  await page.evaluate(
    ({ key, payload }) => window.localStorage.setItem(key, JSON.stringify(payload)),
    { key: STORAGE_KEY, payload: { version: 1, prompts } }
  );
  await page.reload({ waitUntil: 'networkidle' });
}

async function copyAndWait(title, expectedContent) {
  await cardByTitle(title).locator('[data-action="copy"]').click();
  await page.waitForFunction((cardTitle) => {
    const card = Array.from(document.querySelectorAll('.prompt-card')).find(
      (item) => item.querySelector('.card-title')?.textContent === cardTitle
    );
    const button = card && card.querySelector('[data-action="copy"]');
    return Boolean(button && button.classList.contains('is-copied'));
  }, title);
  const copied = await clipboardText();
  assert.equal(normalizeClipboard(copied), expectedContent);
}

function withoutSortingFields(prompt) {
  const { pinned, lastUsedAt, ...original } = prompt;
  return original;
}

async function run() {
  await rm(profileDir, { recursive: true, force: true });
  await rm(importDir, { recursive: true, force: true });
  await rm(otherProfileDir, { recursive: true, force: true });
  await mkdir(shotsDir, { recursive: true });
  await mkdir(importDir, { recursive: true });
  if (!baseUrl) {
    const started = await startLocalServer();
    serverProcess = started.child;
    baseUrl = started.url;
    origin = new URL(baseUrl).origin;
  }
  await openProfile();

  await runTest('首次打开：预置 3 条示例，正文默认折叠，数据已保存', async () => {
    assert.equal(await page.title(), '提示词收藏夹');
    assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN');
    assert.deepEqual(await visibleTitles(), SEEDS.map((seed) => seed.title));
    assert.equal(await page.locator('.prompt-card').count(), 3);

    for (const seed of SEEDS) {
      const card = cardByTitle(seed.title);
      assert.equal(await card.count(), 1);
      assert.deepEqual(await card.locator('.tag-pill').allTextContents(), seed.tags);
      assert.equal(await card.locator('.card-body').isVisible(), false);
      assert.equal(await card.locator('.card-body').getAttribute('hidden'), '');
      assert.equal(await card.locator('.card-content').textContent(), seed.content);
      assert.equal(await card.locator('.card-toggle').getAttribute('aria-expanded'), 'false');
      assert.equal(await card.locator('.toggle-label').textContent(), '展开正文');
    }

    const stored = await readStored();
    assert.equal(stored.version, 1);
    assert.equal(stored.prompts.length, 3);
    stored.prompts.forEach((prompt, index) => {
      assert.equal(prompt.title, SEEDS[index].title);
      assert.deepEqual(prompt.tags, SEEDS[index].tags);
      assert.equal(prompt.content, SEEDS[index].content);
      assert.equal(typeof prompt.id, 'string');
      assert.ok(!Number.isNaN(Date.parse(prompt.createdAt)));
      assert.ok(!Number.isNaN(Date.parse(prompt.updatedAt)));
    });
  });

  await runTest('展开、收起正文，显示完整内容', async () => {
    const card = cardByTitle('解释概念');
    const toggle = card.locator('.card-toggle');
    await toggle.click();
    assert.equal(await card.locator('.card-body').isVisible(), true);
    assert.equal(await card.locator('.card-content').textContent(), SEEDS[2].content);
    assert.equal(await card.locator('.card-content').isVisible(), true);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(await card.locator('.toggle-label').textContent(), '收起正文');
    assert.equal(await toggle.getAttribute('aria-label'), '收起「解释概念」的正文');

    await page.screenshot({ path: path.join(shotsDir, 'desktop-expanded.png'), fullPage: true });
    await toggle.click();
    assert.equal(await card.locator('.card-body').isVisible(), false);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    assert.equal(await card.locator('.toggle-label').textContent(), '展开正文');
  });

  await runTest('按标签筛选：顶部标签与卡片标签都能点', async () => {
    await tagChip('开发').click();
    assert.deepEqual(await visibleTitles(), ['做新功能']);
    assert.equal(await page.locator('#list-heading').textContent(), '标签：开发');
    assert.equal(await page.locator('#results-summary').textContent(), '共 1 条提示词');
    assert.equal(await tagChip('开发').getAttribute('aria-pressed'), 'true');
    assert.equal(await tagChip('修复').getAttribute('aria-pressed'), 'false');

    await page.locator('#tag-filter').getByRole('button', { name: /^全部标签/ }).click();
    assert.equal((await visibleTitles()).length, 3);

    await cardByTitle('解释概念').locator('.tag-pill').click();
    assert.deepEqual(await visibleTitles(), ['解释概念']);
    assert.equal(await page.locator('#list-heading').textContent(), '标签：学习');
    assert.equal(await tagChip('学习').getAttribute('aria-pressed'), 'true');
    assert.equal(await tagChip('学习').evaluate((element) => document.activeElement === element), true);

    await page.locator('#tag-filter').getByRole('button', { name: /^全部标签/ }).click();
    assert.equal((await visibleTitles()).length, 3);
  });

  await runTest('搜索：标题、标签、正文、多关键词与无结果状态', async () => {
    await search('页面');
    assert.deepEqual(await visibleTitles(), ['修页面问题']);
    assert.equal(await page.locator('#list-heading').textContent(), '搜索结果');
    assert.equal(await page.locator('#results-summary').textContent(), '找到 1 条提示词');
    assert.equal(await page.locator('#clear-search').isVisible(), true);
    assert.equal(await page.locator('#clear-filters').isVisible(), true);

    await search('修复');
    assert.deepEqual(await visibleTitles(), ['修页面问题']);

    await search('大白话');
    assert.deepEqual(await visibleTitles(), ['解释概念']);

    await search('验收');
    assert.deepEqual(await visibleTitles(), ['修页面问题', '做新功能']);
    assert.equal(await page.locator('#results-summary').textContent(), '找到 2 条提示词');

    await search('目标 给谁用');
    assert.deepEqual(await visibleTitles(), ['做新功能']);

    await search('修复 验收');
    assert.deepEqual(await visibleTitles(), ['修页面问题']);

    await tagChip('开发').click();
    assert.equal((await visibleTitles()).length, 0);
    assert.equal(await page.locator('#list-heading').textContent(), '筛选结果');
    assert.equal(await page.locator('#results-summary').textContent(), '找到 0 条提示词');
    assert.equal(await page.locator('.empty-state').isVisible(), true);
    assert.match(await page.locator('.empty-state').innerText(), /没有找到匹配的提示词/);

    await search('大白话');
    assert.deepEqual(await visibleTitles(), []);
    await page.locator('.empty-state').getByRole('button', { name: '清除筛选' }).click();
    assert.equal(await page.locator('#search-input').inputValue(), '');
    assert.equal((await visibleTitles()).length, 3);
    assert.equal(await page.locator('#clear-filters').isVisible(), false);
    assert.equal(await page.locator('#clear-search').isVisible(), false);

    await tagChip('开发').click();
    await search('验收');
    assert.deepEqual(await visibleTitles(), ['做新功能']);
    await page.locator('#clear-filters').click();
    assert.equal(await page.locator('#search-input').inputValue(), '');
    assert.equal((await visibleTitles()).length, 3);
    assert.equal(
      await page.locator('#tag-filter').getByRole('button', { name: /^全部标签/ }).getAttribute('aria-pressed'),
      'true'
    );

    await search('页面');
    await page.locator('#clear-search').click();
    assert.equal(await page.locator('#search-input').inputValue(), '');
    assert.equal((await visibleTitles()).length, 3);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'search-input');
  });

  await runTest('新增：必填校验、标签规范化、保存置顶、刷新后仍在', async () => {
    await page.locator('#add-prompt').click();
    assert.equal(await page.locator('#prompt-dialog').isVisible(), true);
    assert.equal(await page.locator('#dialog-title').textContent(), '新增提示词');
    assert.equal(await page.locator('#save-prompt').textContent(), '保存提示词');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'prompt-title');

    await page.locator('#save-prompt').click();
    assert.equal(await page.locator('#title-error').textContent(), '请填写标题。');
    assert.equal(await page.locator('#tags-error').textContent(), '请至少填写一个标签。');
    assert.equal(await page.locator('#content-error').textContent(), '请填写正文。');
    assert.equal(await page.locator('#prompt-title').getAttribute('aria-invalid'), 'true');
    assert.equal(await page.locator('#prompt-dialog').isVisible(), true);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'prompt-title');
    assert.equal((await readStored()).prompts.length, 3);

    await page.locator('#prompt-title').fill(WORK_TITLE);
    assert.equal(await page.locator('#title-error').isVisible(), false);
    await page.locator('#prompt-tags').fill('工作，汇报，工作');
    await page.locator('#prompt-content').fill(WORK_CONTENT_V1);
    assert.equal(await page.locator('#content-count').textContent(), Array.from(WORK_CONTENT_V1).length + ' 字');
    await page.screenshot({ path: path.join(shotsDir, 'desktop-editor.png') });

    await page.locator('#save-prompt').click();
    await page.locator('#prompt-dialog').waitFor({ state: 'hidden' });
    assert.deepEqual(await visibleTitles(), [WORK_TITLE, ...SEEDS.map((seed) => seed.title)]);
    assert.equal(await page.locator('.prompt-card').count(), 4);
    assert.deepEqual(await cardByTitle(WORK_TITLE).locator('.tag-pill').allTextContents(), ['工作', '汇报']);
    assert.equal(await cardByTitle(WORK_TITLE).locator('.card-body').isVisible(), false);
    assert.equal(await cardByTitle(WORK_TITLE).locator('.card-content').textContent(), WORK_CONTENT_V1);
    assert.equal(await page.locator('#toast').isVisible(), true);
    assert.equal(await page.locator('#toast-message').textContent(), '已保存，新提示词已放在最前面');
    assert.equal(await page.evaluate(() => document.activeElement.classList.contains('prompt-card')), true);

    const stored = await readStored();
    assert.equal(stored.prompts.length, 4);
    assert.equal(stored.prompts[0].title, WORK_TITLE);
    assert.deepEqual(stored.prompts[0].tags, ['工作', '汇报']);
    assert.equal(stored.prompts[0].content, WORK_CONTENT_V1);
    assert.equal(typeof stored.prompts[0].id, 'string');
    assert.equal(stored.prompts[0].pinned, false);
    assert.equal(stored.prompts[0].lastUsedAt, null);

    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await visibleTitles(), [WORK_TITLE, ...SEEDS.map((seed) => seed.title)]);
    assert.equal(await cardByTitle(WORK_TITLE).locator('.card-body').isVisible(), false);
    assert.deepEqual(await cardByTitle(WORK_TITLE).locator('.tag-pill').allTextContents(), ['工作', '汇报']);
    assert.equal((await readStored()).prompts.length, 4);
  });

  await runTest('一键复制：剪贴板是完整正文，按钮与浮层都提示「已复制」', async () => {
    const card = cardByTitle(WORK_TITLE);
    // 复制后列表会按最近使用重排并重建，用 data 属性定位最新的那个按钮。
    const copyButton = card.locator('[data-action="copy"]');
    await copyButton.click();

    let copied = '';
    for (let attempt = 0; attempt < 20; attempt += 1) {
      copied = await clipboardText();
      if (normalizeClipboard(copied) === WORK_CONTENT_V1) {
        break;
      }
      await page.waitForTimeout(100);
    }
    assert.equal(normalizeClipboard(copied), WORK_CONTENT_V1);
    assert.equal(await copyButton.locator('.btn-label').textContent(), '已复制');
    assert.equal(await copyButton.getAttribute('aria-label'), '已复制「' + WORK_TITLE + '」的正文');
    assert.equal(await copyButton.locator('use').getAttribute('href'), '#icon-check');
    assert.equal(await page.locator('#toast').isVisible(), true);
    assert.equal(await page.locator('#toast-message').textContent(), '已复制完整正文');

    await page.locator('#add-prompt').click();
    await page.locator('#prompt-content').click();
    await page.keyboard.press('Control+V');
    assert.equal(await page.locator('#prompt-content').inputValue(), WORK_CONTENT_V1);
    await page.locator('#cancel-dialog').click();
    await page.locator('#prompt-dialog').waitFor({ state: 'hidden' });
    assert.equal((await readStored()).prompts.length, 4);
  });

  await runTest('编辑：表单回填、取消不改、保存更新内容与标签并保留位置', async () => {
    const before = await readStored();
    const beforeEdited = before.prompts[0];
    const card = cardByTitle(WORK_TITLE);
    await card.getByRole('button', { name: '编辑「' + WORK_TITLE + '」' }).click();
    assert.equal(await page.locator('#prompt-dialog').isVisible(), true);
    assert.equal(await page.locator('#dialog-title').textContent(), '编辑提示词');
    assert.equal(await page.locator('#save-prompt').textContent(), '保存修改');
    assert.equal(await page.locator('#prompt-title').inputValue(), WORK_TITLE);
    assert.equal(await page.locator('#prompt-tags').inputValue(), '工作，汇报');
    assert.equal(await page.locator('#prompt-content').inputValue(), WORK_CONTENT_V1);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'prompt-title');

    await page.locator('#prompt-title').fill('这次不保存');
    await page.locator('#cancel-dialog').click();
    await page.locator('#prompt-dialog').waitFor({ state: 'hidden' });
    assert.deepEqual(await visibleTitles(), [WORK_TITLE, ...SEEDS.map((seed) => seed.title)]);
    assert.deepEqual(await readStored(), before);

    await cardByTitle(WORK_TITLE).getByRole('button', { name: '编辑「' + WORK_TITLE + '」' }).click();
    await page.locator('#prompt-title').fill(WORK_TITLE_V2);
    await page.locator('#prompt-tags').fill('工作、复盘、#工作');
    await page.locator('#prompt-content').fill(WORK_CONTENT_V2 + '\n');
    await page.waitForTimeout(20);
    await page.locator('#save-prompt').click();
    await page.locator('#prompt-dialog').waitFor({ state: 'hidden' });

    assert.deepEqual(await visibleTitles(), [WORK_TITLE_V2, ...SEEDS.map((seed) => seed.title)]);
    assert.equal(await cardByTitle(WORK_TITLE).count(), 0);
    assert.deepEqual(await cardByTitle(WORK_TITLE_V2).locator('.tag-pill').allTextContents(), ['工作', '复盘']);
    assert.equal(await cardByTitle(WORK_TITLE_V2).locator('.card-content').textContent(), WORK_CONTENT_V2);
    assert.equal(await cardByTitle(WORK_TITLE_V2).locator('.card-body').isVisible(), false);
    assert.equal(await page.locator('#toast-message').textContent(), '已保存修改');

    const after = await readStored();
    assert.equal(after.prompts.length, 4);
    assert.equal(after.prompts[0].id, beforeEdited.id);
    assert.equal(after.prompts[0].title, WORK_TITLE_V2);
    assert.deepEqual(after.prompts[0].tags, ['工作', '复盘']);
    assert.equal(after.prompts[0].content, WORK_CONTENT_V2);
    assert.equal(after.prompts[0].createdAt, beforeEdited.createdAt);
    assert.notEqual(after.prompts[0].updatedAt, beforeEdited.updatedAt);
    assert.ok(Date.parse(after.prompts[0].updatedAt) >= Date.parse(beforeEdited.updatedAt));

    await search(WORK_TITLE);
    assert.deepEqual(await visibleTitles(), [WORK_TITLE_V2]);
    await search('复盘');
    assert.deepEqual(await visibleTitles(), [WORK_TITLE_V2]);
    await page.locator('#clear-search').click();

    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await visibleTitles(), [WORK_TITLE_V2, ...SEEDS.map((seed) => seed.title)]);
    assert.deepEqual(await cardByTitle(WORK_TITLE_V2).locator('.tag-pill').allTextContents(), ['工作', '复盘']);
    assert.equal(await cardByTitle(WORK_TITLE_V2).locator('.card-body').isVisible(), false);
    assert.equal((await readStored()).prompts[0].content, WORK_CONTENT_V2);
  });

  await runTest('关闭浏览器后重新打开：新增和编辑的数据都还在', async () => {
    await context.close();
    context = null;
    await openProfile();
    assert.deepEqual(await visibleTitles(), [WORK_TITLE_V2, ...SEEDS.map((seed) => seed.title)]);
    assert.equal(await page.locator('.prompt-card').count(), 4);
    assert.equal(await cardByTitle(WORK_TITLE_V2).locator('.card-content').textContent(), WORK_CONTENT_V2);
    assert.deepEqual(await cardByTitle(WORK_TITLE_V2).locator('.tag-pill').allTextContents(), ['工作', '复盘']);
    assert.equal((await readStored()).prompts.length, 4);
  });

  await runTest('删除：取消保留，确认后移除，刷新与重开后不复现', async () => {
    const beforeId = (await readStored()).prompts[0].id;
    const card = cardByTitle(WORK_TITLE_V2);
    await card.getByRole('button', { name: '删除「' + WORK_TITLE_V2 + '」' }).click();
    assert.equal(await page.locator('#delete-dialog').isVisible(), true);
    assert.equal(await page.locator('#delete-prompt-title').textContent(), WORK_TITLE_V2);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'delete-cancel');
    assert.equal((await readStored()).prompts.length, 4);

    await page.locator('#delete-cancel').click();
    await page.locator('#delete-dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.prompt-card').count(), 4);
    assert.equal(await cardByTitle(WORK_TITLE_V2).count(), 1);
    assert.equal((await readStored()).prompts.length, 4);

    await cardByTitle(WORK_TITLE_V2).getByRole('button', { name: '删除「' + WORK_TITLE_V2 + '」' }).click();
    await page.locator('#delete-confirm').click();
    await page.locator('#delete-dialog').waitFor({ state: 'hidden' });
    assert.deepEqual(await visibleTitles(), SEEDS.map((seed) => seed.title));
    assert.equal(await page.locator('.prompt-card').count(), 3);
    assert.equal(await page.locator('#toast-message').textContent(), '已删除');
    const stored = await readStored();
    assert.equal(stored.prompts.length, 3);
    assert.equal(stored.prompts.some((prompt) => prompt.id === beforeId), false);

    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await visibleTitles(), SEEDS.map((seed) => seed.title));

    await context.close();
    context = null;
    await openProfile();
    assert.deepEqual(await visibleTitles(), SEEDS.map((seed) => seed.title));
    assert.equal((await readStored()).prompts.length, 3);
  });

  await runTest('导出备份：下载 JSON 文件，包含全部提示词而非只含筛选结果', async () => {
    const stored = await readStored();
    await search('大白话');
    assert.deepEqual(await visibleTitles(), ['解释概念']);

    const downloadPromise = page.waitForEvent('download');
    await page.locator('#export-button').click();
    const download = await downloadPromise;
    assert.match(
      download.suggestedFilename(),
      /^提示词收藏夹-备份-\d{4}-\d{2}-\d{2}_\d{4}\.json$/
    );
    const filePath = await download.path();
    assert.ok(filePath);
    const backup = JSON.parse(await readFile(filePath, 'utf8'));
    assert.equal(backup.app, '提示词收藏夹');
    assert.equal(backup.version, 1);
    assert.ok(!Number.isNaN(Date.parse(backup.exportedAt)));
    assert.deepEqual(backup.prompts, stored.prompts);
    assert.equal(backup.prompts.length, 3);
    exportedBackup = backup;
    exportedBackupPath = path.join(importDir, 'initial-backup.json');
    await writeFile(exportedBackupPath, JSON.stringify(backup, null, 2), 'utf8');
    assert.equal(await page.locator('#toast-message').textContent(), '已导出全部 3 条提示词');
    assert.equal(await page.locator('#toast').isVisible(), true);
    await page.locator('#clear-filters').click();
    assert.equal((await visibleTitles()).length, 3);
  });

  await runTest('导入备份：合并前展示影响，只加入新条目并保留同 ID 的现有版本', async () => {
    await page.locator('#add-prompt').click();
    await page.locator('#prompt-title').fill('只在本机的提示词');
    await page.locator('#prompt-tags').fill('本地');
    await page.locator('#prompt-content').fill('这条提示词只保存在当前浏览器里。');
    await page.locator('#save-prompt').click();
    await page.locator('#prompt-dialog').waitFor({ state: 'hidden' });
    assert.equal((await readStored()).prompts.length, 4);
    await search('只在本机');
    assert.deepEqual(await visibleTitles(), ['只在本机的提示词']);

    const mergeBackup = JSON.parse(JSON.stringify(exportedBackup));
    mergeBackup.exportedAt = '2026-12-26T13:30:00.000Z';
    mergeBackup.prompts[0].title = '备份里的旧版修页面';
    mergeBackup.prompts.push({
      id: 'import-merge-1',
      title: '导入的复盘模板',
      tags: ['复盘', '工作'],
      content: '复盘三问：\n1. 做了什么？\n2. 学到什么？\n3. 下一步是什么？',
      createdAt: '2026-12-26T13:15:00.000Z',
      updatedAt: '2026-12-26T13:16:00.000Z'
    });
    mergeBackupPath = path.join(importDir, 'backup-with-new-prompt.json');
    await writeFile(mergeBackupPath, JSON.stringify(mergeBackup, null, 2), 'utf8');

    await page.locator('#import-file').setInputFiles(mergeBackupPath);
    await page.locator('#import-dialog').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#import-mode-merge').isChecked(), true);
    assert.equal(await page.locator('#import-mode-overwrite').isChecked(), false);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'import-mode-merge');
    assert.equal(await page.locator('#import-file-name').textContent(), 'backup-with-new-prompt.json');
    assert.equal(await page.locator('#import-file-meta').textContent(), '共 4 条提示词 · 导出于 2026-12-26 21:30');
    assert.equal(
      await page.locator('#import-impact').textContent(),
      '保留当前的 4 条，从备份中加入 1 条；另有 3 条已经存在，会保留现有版本。'
    );
    assert.equal(await page.locator('#import-confirm').textContent(), '合并并导入 1 条');
    assert.equal(await page.locator('#import-confirm').isDisabled(), false);
    assert.match(await page.locator('#import-confirm').getAttribute('class'), /\bbtn-primary\b/);
    assert.match(await page.locator('#import-impact').getAttribute('class'), /\bimport-impact\b/);
    await page.screenshot({ path: path.join(shotsDir, 'desktop-import-merge.png') });

    await page.locator('#import-confirm').click();
    await page.locator('#import-dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#toast-message').textContent(), '已合并导入 1 条提示词');
    assert.equal(await page.locator('#search-input').inputValue(), '');
    const mergedTitles = ['只在本机的提示词', ...SEEDS.map((seed) => seed.title), '导入的复盘模板'];
    assert.deepEqual(await visibleTitles(), mergedTitles);

    const stored = await readStored();
    assert.equal(stored.prompts.length, 5);
    assert.deepEqual(stored.prompts.map((prompt) => prompt.title), mergedTitles);
    assert.equal(stored.prompts[1].title, '修页面问题');
    // 旧版备份没有新字段：导入时只补默认值，原有字段原样保留。
    assert.deepEqual(stored.prompts[4], {
      ...mergeBackup.prompts[3],
      pinned: false,
      lastUsedAt: null
    });

    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await visibleTitles(), mergedTitles);
    assert.equal((await readStored()).prompts.length, 5);

    await page.locator('#import-file').setInputFiles(mergeBackupPath);
    await page.locator('#import-dialog').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#import-mode-merge').isChecked(), true);
    assert.equal(await page.locator('#import-confirm').isDisabled(), true);
    assert.equal(await page.locator('#import-confirm').textContent(), '没有可合并的新提示词');
    assert.equal(
      await page.locator('#import-impact').textContent(),
      '当前收藏已经包含这份备份中的全部条目。合并不会改动任何内容；如需用备份替换现有内容，请选择「覆盖导入」。'
    );
    await page.locator('#import-mode-overwrite').check();
    assert.equal(
      await page.locator('#import-impact').textContent(),
      '将清空当前的 5 条提示词，改为备份中的 4 条。此操作无法撤销。'
    );
    assert.equal(await page.locator('#import-confirm').textContent(), '覆盖并导入 4 条');
    assert.equal(await page.locator('#import-confirm').isDisabled(), false);
    assert.match(await page.locator('#import-confirm').getAttribute('class'), /\bbtn-danger\b/);
    assert.match(await page.locator('#import-impact').getAttribute('class'), /\bis-danger\b/);
    await page.locator('#import-cancel').click();
    await page.locator('#import-dialog').waitFor({ state: 'hidden' });
    assert.equal((await readStored()).prompts.length, 5);
  });

  await runTest('导入备份：覆盖前明确警告且可取消，确认后替换并恢复备份内容，刷新和重开仍在', async () => {
    const editedBackup = JSON.parse(JSON.stringify(exportedBackup));
    editedBackup.prompts[0].title = '修页面问题（备份恢复）';
    editedBackup.prompts[0].tags = ['修复', '备份'];
    editedBackup.prompts[0].content = '恢复自备份的正文。\n第二行。';
    editedBackup.prompts[0].updatedAt = '2026-12-26T13:40:00.000Z';
    const editedBackupPath = path.join(importDir, 'modified-backup.json');
    await writeFile(editedBackupPath, JSON.stringify(editedBackup, null, 2), 'utf8');

    await page.locator('#import-file').setInputFiles(editedBackupPath);
    await page.locator('#import-dialog').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#import-mode-merge').isChecked(), true);
    assert.equal(await page.locator('#import-confirm').isDisabled(), true);
    await page.locator('#import-mode-overwrite').check();
    assert.equal(
      await page.locator('#import-impact').textContent(),
      '将清空当前的 5 条提示词，改为备份中的 3 条。此操作无法撤销。'
    );
    assert.equal(await page.locator('#import-confirm').textContent(), '覆盖并导入 3 条');
    assert.equal(await page.locator('#import-confirm').isDisabled(), false);
    assert.match(await page.locator('#import-confirm').getAttribute('class'), /\bbtn-danger\b/);
    assert.match(await page.locator('#import-impact').getAttribute('class'), /\bis-danger\b/);
    await page.screenshot({ path: path.join(shotsDir, 'desktop-import-overwrite.png') });

    await page.locator('#import-cancel').click();
    await page.locator('#import-dialog').waitFor({ state: 'hidden' });
    let stored = await readStored();
    assert.equal(stored.prompts.length, 5);
    assert.ok(stored.prompts.some((prompt) => prompt.title === '只在本机的提示词'));

    await page.locator('#import-file').setInputFiles(editedBackupPath);
    await page.locator('#import-dialog').waitFor({ state: 'visible' });
    await page.locator('#import-mode-overwrite').check();
    await page.locator('#import-confirm').click();
    await page.locator('#import-dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#toast-message').textContent(), '已覆盖导入 3 条提示词');
    const restoredTitles = ['修页面问题（备份恢复）', '做新功能', '解释概念'];
    assert.deepEqual(await visibleTitles(), restoredTitles);
    stored = await readStored();
    assert.equal(stored.prompts.length, 3);
    assert.deepEqual(stored.prompts, editedBackup.prompts);
    assert.equal(await cardByTitle('修页面问题（备份恢复）').locator('.card-content').textContent(), editedBackup.prompts[0].content);

    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await visibleTitles(), restoredTitles);
    assert.deepEqual((await readStored()).prompts, editedBackup.prompts);

    await page.locator('#import-file').setInputFiles(exportedBackupPath);
    await page.locator('#import-dialog').waitFor({ state: 'visible' });
    await page.locator('#import-mode-overwrite').check();
    assert.equal(await page.locator('#import-confirm').textContent(), '覆盖并导入 3 条');
    await page.locator('#import-confirm').click();
    await page.locator('#import-dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('#toast-message').textContent(), '已覆盖导入 3 条提示词');
    assert.deepEqual(await visibleTitles(), SEEDS.map((seed) => seed.title));
    assert.deepEqual((await readStored()).prompts, exportedBackup.prompts);

    await context.close();
    context = null;
    await openProfile();
    assert.deepEqual(await visibleTitles(), SEEDS.map((seed) => seed.title));
    assert.deepEqual((await readStored()).prompts, exportedBackup.prompts);
  });

  await runTest('导入备份：非法 JSON、错误来源、未来版本和缺字段的文件整份拒绝且不改动数据', async () => {
    const before = await readStored();
    const invalidCases = [
      {
        name: 'not-json.json',
        body: '{ 这不是有效的 JSON',
        message: '无法导入：文件不是有效的 JSON，未导入任何内容。'
      },
      {
        name: 'other-app.json',
        body: JSON.stringify({ app: '其他工具', version: 1, prompts: [] }),
        message: '这不是「提示词收藏夹」导出的备份文件，未导入任何内容。'
      },
      {
        name: 'future-version.json',
        body: JSON.stringify({ app: '提示词收藏夹', version: 2, prompts: [] }),
        message: '不支持这个备份文件的版本，未导入任何内容。'
      },
      {
        name: 'missing-content.json',
        body: JSON.stringify({
          app: '提示词收藏夹',
          version: 1,
          exportedAt: '2026-12-26T13:50:00.000Z',
          prompts: [
            exportedBackup.prompts[0],
            { id: 'incomplete-2', title: '缺少正文', tags: ['测试'], content: '   ' }
          ]
        }),
        message: '备份中的第 2 条提示词缺少正文，未导入任何内容。'
      }
    ];

    for (const testCase of invalidCases) {
      const filePath = path.join(importDir, testCase.name);
      await writeFile(filePath, testCase.body, 'utf8');
      await page.locator('#import-file').setInputFiles(filePath);
      await page.waitForFunction(
        (expected) => document.getElementById('toast-message').textContent === expected,
        testCase.message
      );
      assert.equal(await page.locator('#toast').isVisible(), true);
      assert.equal(await page.locator('#import-dialog').isVisible(), false);
      assert.deepEqual((await readStored()).prompts, before.prompts);
    }
  });

  await runTest('390px 手机：不横向滚动、按钮够大、搜索/复制/弹窗仍可用', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#toast').waitFor({ state: 'hidden', timeout: 8000 });
    await page.screenshot({ path: path.join(shotsDir, 'mobile-main.png'), fullPage: true });
    assert.equal(await page.evaluate(() => window.innerWidth), 390);

    async function assertNoHorizontalOverflow() {
      const metrics = await page.evaluate(() => ({
        innerWidth: window.innerWidth,
        documentWidth: document.documentElement.scrollWidth,
        bodyWidth: document.body.scrollWidth
      }));
      assert.ok(metrics.documentWidth <= metrics.innerWidth, JSON.stringify(metrics));
      assert.ok(metrics.bodyWidth <= metrics.innerWidth, JSON.stringify(metrics));
    }

    async function assertButtonsUsable() {
      const buttons = await page.evaluate(() =>
        Array.from(document.querySelectorAll('button'))
          .filter((button) => {
            const style = window.getComputedStyle(button);
            const rect = button.getBoundingClientRect();
            return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
          })
          .map((button) => {
            const rect = button.getBoundingClientRect();
            return {
              label: button.getAttribute('aria-label') || button.innerText.trim(),
              width: rect.width,
              height: rect.height,
              left: rect.left,
              right: rect.right
            };
          })
      );
      assert.ok(buttons.length > 10);
      for (const button of buttons) {
        assert.ok(button.height >= 44, button.label + ' 高度不足 44px：' + JSON.stringify(button));
        assert.ok(button.width >= 44, button.label + ' 宽度不足 44px：' + JSON.stringify(button));
        assert.ok(button.left >= -0.5 && button.right <= 390.5, button.label + ' 超出屏幕：' + JSON.stringify(button));
      }
    }

    await assertNoHorizontalOverflow();
    await assertButtonsUsable();

    await search('验收');
    assert.equal((await visibleTitles()).length, 2);
    await assertButtonsUsable();
    await page.locator('#clear-search').click();
    assert.equal((await visibleTitles()).length, 3);

    const copyButton = cardByTitle('解释概念').locator('[data-action="copy"]');
    await copyButton.click();
    let copied = '';
    for (let attempt = 0; attempt < 20; attempt += 1) {
      copied = await clipboardText();
      if (normalizeClipboard(copied) === SEEDS[2].content) {
        break;
      }
      await page.waitForTimeout(100);
    }
    assert.equal(normalizeClipboard(copied), SEEDS[2].content);
    assert.equal(await copyButton.locator('.btn-label').textContent(), '已复制');
    await assertNoHorizontalOverflow();

    await page.locator('#add-prompt').click();
    assert.equal(await page.locator('#prompt-dialog').isVisible(), true);
    const addBox = await page.locator('#prompt-dialog').boundingBox();
    assert.ok(addBox.x >= 0 && addBox.x + addBox.width <= 390.5, JSON.stringify(addBox));
    assert.ok(addBox.y >= 0 && addBox.y + addBox.height <= 844.5, JSON.stringify(addBox));
    const addMetrics = await page.evaluate(() => {
      const dialog = document.getElementById('prompt-dialog');
      return { scrollWidth: dialog.scrollWidth, clientWidth: dialog.clientWidth };
    });
    assert.ok(addMetrics.scrollWidth <= addMetrics.clientWidth, JSON.stringify(addMetrics));
    await assertButtonsUsable();
    await page.screenshot({ path: path.join(shotsDir, 'mobile-editor.png') });
    await page.locator('#cancel-dialog').click();
    await page.locator('#prompt-dialog').waitFor({ state: 'hidden' });

    await cardByTitle('解释概念').getByRole('button', { name: '删除「解释概念」' }).click();
    assert.equal(await page.locator('#delete-dialog').isVisible(), true);
    const deleteBox = await page.locator('#delete-dialog').boundingBox();
    assert.ok(deleteBox.x >= 0 && deleteBox.x + deleteBox.width <= 390.5, JSON.stringify(deleteBox));
    assert.ok(deleteBox.y >= 0 && deleteBox.y + deleteBox.height <= 844.5, JSON.stringify(deleteBox));
    await assertButtonsUsable();
    await page.screenshot({ path: path.join(shotsDir, 'mobile-delete.png') });
    await page.locator('#delete-cancel').click();
    await page.locator('#delete-dialog').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.prompt-card').count(), 3);
    assert.equal((await readStored()).prompts.length, 3);
    await assertNoHorizontalOverflow();

    await page.locator('#import-file').setInputFiles(mergeBackupPath);
    await page.locator('#import-dialog').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#import-mode-merge').isChecked(), true);
    assert.equal(await page.locator('#import-confirm').textContent(), '合并并导入 1 条');
    const importBox = await page.locator('#import-dialog').boundingBox();
    assert.ok(importBox.x >= 0 && importBox.x + importBox.width <= 390.5, JSON.stringify(importBox));
    assert.ok(importBox.y >= 0 && importBox.y + importBox.height <= 844.5, JSON.stringify(importBox));
    const importMetrics = await page.evaluate(() => {
      const dialog = document.getElementById('import-dialog');
      return { scrollWidth: dialog.scrollWidth, clientWidth: dialog.clientWidth };
    });
    assert.ok(importMetrics.scrollWidth <= importMetrics.clientWidth, JSON.stringify(importMetrics));
    await assertButtonsUsable();
    await page.screenshot({ path: path.join(shotsDir, 'mobile-import.png') });
    await page.locator('#import-mode-overwrite').check();
    assert.equal(await page.locator('#import-confirm').textContent(), '覆盖并导入 4 条');
    await assertButtonsUsable();
    await page.locator('#import-cancel').click();
    await page.locator('#import-dialog').waitFor({ state: 'hidden' });
    assert.equal((await readStored()).prompts.length, 3);
    await assertNoHorizontalOverflow();
  });

  await runTest('访客数据隔离：另一个独立浏览器会话只看到自己的收藏，互不混用', async () => {
    let otherContext;
    try {
      otherContext = await chromium.launchPersistentContext(otherProfileDir, {
        headless: true,
        executablePath,
        viewport: { width: 1280, height: 900 },
        locale: 'zh-CN'
      });
      const otherPage = otherContext.pages()[0] || (await otherContext.newPage());
      await otherPage.goto(baseUrl, { waitUntil: 'networkidle' });
      assert.deepEqual(
        await otherPage.locator('.card-title').allTextContents(),
        SEEDS.map((seed) => seed.title)
      );
      assert.equal(
        await otherPage.evaluate((key) => JSON.parse(localStorage.getItem(key)).prompts.length, STORAGE_KEY),
        3
      );

      await otherPage.locator('#add-prompt').click();
      await otherPage.locator('#prompt-title').fill('另一位访客的收藏');
      await otherPage.locator('#prompt-tags').fill('独立');
      await otherPage.locator('#prompt-content').fill('只保存在这位访客自己的浏览器里。');
      await otherPage.locator('#save-prompt').click();
      await otherPage.locator('#prompt-dialog').waitFor({ state: 'hidden' });
      assert.deepEqual(
        await otherPage.locator('.card-title').allTextContents(),
        ['另一位访客的收藏', ...SEEDS.map((seed) => seed.title)]
      );

      await page.reload({ waitUntil: 'networkidle' });
      // 上一组在手机上复制过「解释概念」，它应仍是未置顶条目里最近使用的一条。
      assert.deepEqual(await visibleTitles(), ['解释概念', '修页面问题', '做新功能']);
      assert.equal((await readStored()).prompts.length, 3);
      assert.equal(await cardByTitle('另一位访客的收藏').count(), 0);
    } finally {
      if (otherContext) await otherContext.close();
      await rm(otherProfileDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  await runTest('数据兼容：旧版本地数据自动补默认值并写回，原条目一条不丢、字段不变', async () => {
    await replaceStoredPrompts(LEGACY_PROMPTS);
    const migrated = await readStored();
    assert.deepEqual(migrated, {
      version: 1,
      prompts: LEGACY_PROMPTS.map((prompt) => ({
        ...prompt,
        pinned: false,
        lastUsedAt: null
      }))
    });
    assert.deepEqual(await visibleTitles(), LEGACY_PROMPTS.map((prompt) => prompt.title));

    for (const prompt of LEGACY_PROMPTS) {
      const card = cardByTitle(prompt.title);
      assert.equal(await card.locator('.pinned-badge').isVisible(), false);
      assert.equal(await card.locator('.pin-label').textContent(), '置顶');
      assert.equal(await card.locator('[data-action="pin"]').getAttribute('aria-pressed'), 'false');
      assert.equal(await card.locator('[data-action="pin"]').getAttribute('aria-label'), '置顶「' + prompt.title + '」');
    }

    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await readStored(), migrated);
    assert.deepEqual(await visibleTitles(), LEGACY_PROMPTS.map((prompt) => prompt.title));
  });

  await runTest('置顶：点一下置顶并刷新仍在最前，取消置顶并刷新恢复原顺序', async () => {
    await replaceStoredPrompts(LEGACY_PROMPTS);
    const before = await readStored();
    await cardByTitle('做新功能').locator('[data-action="pin"]').click();

    assert.deepEqual(await visibleTitles(), ['做新功能', '修页面问题', '解释概念']);
    assert.equal(await page.locator('#toast-message').textContent(), '已置顶');
    let pinnedCard = cardByTitle('做新功能');
    assert.equal(await pinnedCard.locator('.pinned-badge').isVisible(), true);
    assert.equal(await pinnedCard.locator('.pinned-badge').textContent(), '置顶');
    assert.equal(await pinnedCard.locator('.pin-label').textContent(), '取消置顶');
    assert.equal(await pinnedCard.locator('[data-action="pin"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await pinnedCard.locator('[data-action="pin"]').getAttribute('aria-label'), '取消置顶「做新功能」');
    assert.equal(await cardByTitle('修页面问题').locator('.pinned-badge').isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.action), 'pin');

    let stored = await readStored();
    assert.equal(stored.prompts.length, 3);
    assert.deepEqual(
      stored.prompts,
      before.prompts.map((prompt) =>
        prompt.id === 'legacy-feature' ? { ...prompt, pinned: true } : prompt
      )
    );

    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await visibleTitles(), ['做新功能', '修页面问题', '解释概念']);
    assert.deepEqual(await readStored(), stored);
    pinnedCard = cardByTitle('做新功能');
    assert.equal(await pinnedCard.locator('.pinned-badge').isVisible(), true);
    assert.equal(await pinnedCard.locator('.pin-label').textContent(), '取消置顶');

    await pinnedCard.locator('[data-action="pin"]').click();
    assert.deepEqual(await visibleTitles(), ['修页面问题', '做新功能', '解释概念']);
    assert.equal(await page.locator('#toast-message').textContent(), '已取消置顶');
    assert.equal(await cardByTitle('做新功能').locator('.pinned-badge').isVisible(), false);
    assert.equal(await cardByTitle('做新功能').locator('.pin-label').textContent(), '置顶');
    assert.equal(await cardByTitle('做新功能').locator('[data-action="pin"]').getAttribute('aria-pressed'), 'false');
    assert.deepEqual(await readStored(), before);

    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await visibleTitles(), ['修页面问题', '做新功能', '解释概念']);
    assert.deepEqual(await readStored(), before);
  });

  await runTest('最近使用：复制排在后面的条目后它移到未置顶最前，刷新保持且原有内容不变', async () => {
    await replaceStoredPrompts(LEGACY_PROMPTS);
    const before = await readStored();
    const copyStartedAt = Date.now();

    await copyAndWait('解释概念', SEEDS[2].content);
    assert.equal(await page.locator('#toast-message').textContent(), '已复制完整正文');
    let stored = await readStored();
    const explain = stored.prompts.find((prompt) => prompt.id === 'legacy-explain');
    const explainUsedAt = Date.parse(explain.lastUsedAt);
    assert.ok(Number.isFinite(explainUsedAt));
    assert.ok(explainUsedAt >= copyStartedAt && explainUsedAt <= Date.now());
    assert.equal(explain.pinned, false);
    for (const prompt of stored.prompts.filter((item) => item.id !== 'legacy-explain')) {
      assert.equal(prompt.pinned, false);
      assert.equal(prompt.lastUsedAt, null);
    }
    assert.equal(stored.prompts.length, 3);
    assert.deepEqual(
      stored.prompts.map(withoutSortingFields),
      before.prompts.map(withoutSortingFields)
    );
    assert.deepEqual(await visibleTitles(), ['解释概念', '修页面问题', '做新功能']);

    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await readStored(), stored);
    assert.deepEqual(await visibleTitles(), ['解释概念', '修页面问题', '做新功能']);

    // 「做新功能」原本排在最后，再复制它应超过「解释概念」升到未置顶条目最前。
    await copyAndWait('做新功能', SEEDS[1].content);
    stored = await readStored();
    const featureUsedAt = Date.parse(
      stored.prompts.find((prompt) => prompt.id === 'legacy-feature').lastUsedAt
    );
    assert.ok(featureUsedAt > explainUsedAt);
    assert.equal(
      stored.prompts.find((prompt) => prompt.id === 'legacy-explain').lastUsedAt,
      explain.lastUsedAt
    );
    assert.deepEqual(await visibleTitles(), ['做新功能', '解释概念', '修页面问题']);
    assert.deepEqual(
      stored.prompts.map(withoutSortingFields),
      before.prompts.map(withoutSortingFields)
    );

    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await readStored(), stored);
    assert.deepEqual(await visibleTitles(), ['做新功能', '解释概念', '修页面问题']);
  });

  await runTest('排序规则：置顶最前，未置顶按最近使用倒序，没用过的保持原相对顺序；搜索和标签筛选一致', async () => {
    const initialOrder = ['乙·置顶开发', '丁·最近使用', '戊·较早使用', '甲·普通开发', '丙·普通学习'];
    const afterCopyOrder = ['乙·置顶开发', '丙·普通学习', '丁·最近使用', '戊·较早使用', '甲·普通开发'];
    await replaceStoredPrompts(SORT_FIXTURE);
    assert.deepEqual(await visibleTitles(), initialOrder);

    await search('排序验证');
    assert.deepEqual(await visibleTitles(), initialOrder);
    await page.locator('#clear-search').click();
    assert.deepEqual(await visibleTitles(), initialOrder);

    await tagChip('共用').click();
    assert.deepEqual(await visibleTitles(), initialOrder);
    await search('排序验证');
    assert.deepEqual(await visibleTitles(), initialOrder);
    await page.locator('#clear-filters').click();
    assert.deepEqual(await visibleTitles(), initialOrder);

    const beforeCopy = await readStored();
    await copyAndWait('丙·普通学习', SORT_FIXTURE[2].content);
    assert.deepEqual(await visibleTitles(), afterCopyOrder);
    let stored = await readStored();
    const copied = stored.prompts.find((prompt) => prompt.id === 'sort-c');
    assert.ok(Date.parse(copied.lastUsedAt) > Date.parse(SORT_FIXTURE[3].lastUsedAt));
    assert.equal(copied.pinned, false);
    assert.equal(stored.prompts.find((prompt) => prompt.id === 'sort-b').pinned, true);
    assert.equal(stored.prompts.find((prompt) => prompt.id === 'sort-b').lastUsedAt, null);
    assert.deepEqual(
      stored.prompts.map(withoutSortingFields),
      beforeCopy.prompts.map(withoutSortingFields)
    );
    assert.deepEqual(
      stored.prompts.map((prompt) => prompt.id),
      beforeCopy.prompts.map((prompt) => prompt.id),
      '展示排序不应改写底层存储顺序'
    );
    assert.equal(await cardByTitle('乙·置顶开发').locator('.pinned-badge').isVisible(), true);
    assert.equal(await cardByTitle('丙·普通学习').locator('.pinned-badge').isVisible(), false);

    await search('排序验证');
    assert.deepEqual(await visibleTitles(), afterCopyOrder);
    await page.locator('#clear-filters').click();
    await tagChip('共用').click();
    assert.deepEqual(await visibleTitles(), afterCopyOrder);
    await search('排序验证');
    assert.deepEqual(await visibleTitles(), afterCopyOrder);
    await page.locator('#clear-filters').click();
    assert.deepEqual(await visibleTitles(), afterCopyOrder);

    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await readStored(), stored);
    assert.deepEqual(await visibleTitles(), afterCopyOrder);
  });

  await runTest('编辑置顶或用过的条目：保留置顶状态与最近使用时间，刷新仍按原规则排序', async () => {
    await replaceStoredPrompts(SORT_FIXTURE);
    await copyAndWait('丙·普通学习', SORT_FIXTURE[2].content);
    const before = await readStored();
    const usedBefore = before.prompts.find((prompt) => prompt.id === 'sort-c');
    const pinnedBefore = before.prompts.find((prompt) => prompt.id === 'sort-b');

    await cardByTitle('丙·普通学习')
      .getByRole('button', { name: '编辑「丙·普通学习」' })
      .click();
    await page.locator('#prompt-title').fill('丙·普通学习（已编辑）');
    await page.locator('#prompt-tags').fill('共用，学习，更新');
    await page.locator('#prompt-content').fill('编辑后的正文，仍保留最近使用时间。');
    await page.locator('#save-prompt').click();
    await page.locator('#prompt-dialog').waitFor({ state: 'hidden' });

    let stored = await readStored();
    let usedAfter = stored.prompts.find((prompt) => prompt.id === 'sort-c');
    assert.equal(usedAfter.title, '丙·普通学习（已编辑）');
    assert.deepEqual(usedAfter.tags, ['共用', '学习', '更新']);
    assert.equal(usedAfter.content, '编辑后的正文，仍保留最近使用时间。');
    assert.equal(usedAfter.pinned, false);
    assert.equal(usedAfter.lastUsedAt, usedBefore.lastUsedAt);
    assert.equal(usedAfter.createdAt, usedBefore.createdAt);
    assert.notEqual(usedAfter.updatedAt, usedBefore.updatedAt);
    assert.deepEqual(await visibleTitles(), [
      '乙·置顶开发',
      '丙·普通学习（已编辑）',
      '丁·最近使用',
      '戊·较早使用',
      '甲·普通开发'
    ]);

    await cardByTitle('乙·置顶开发')
      .getByRole('button', { name: '编辑「乙·置顶开发」' })
      .click();
    await page.locator('#prompt-title').fill('乙·置顶开发（已编辑）');
    await page.locator('#prompt-content').fill('置顶条目的正文已修改，但置顶状态不变。');
    await page.locator('#save-prompt').click();
    await page.locator('#prompt-dialog').waitFor({ state: 'hidden' });

    stored = await readStored();
    const pinnedAfter = stored.prompts.find((prompt) => prompt.id === 'sort-b');
    usedAfter = stored.prompts.find((prompt) => prompt.id === 'sort-c');
    assert.equal(pinnedAfter.title, '乙·置顶开发（已编辑）');
    assert.equal(pinnedAfter.content, '置顶条目的正文已修改，但置顶状态不变。');
    assert.equal(pinnedAfter.pinned, true);
    assert.equal(pinnedAfter.lastUsedAt, pinnedBefore.lastUsedAt);
    assert.equal(usedAfter.lastUsedAt, usedBefore.lastUsedAt);
    assert.deepEqual(await visibleTitles(), [
      '乙·置顶开发（已编辑）',
      '丙·普通学习（已编辑）',
      '丁·最近使用',
      '戊·较早使用',
      '甲·普通开发'
    ]);
    assert.equal(await cardByTitle('乙·置顶开发（已编辑）').locator('.pinned-badge').isVisible(), true);

    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await readStored(), stored);
    assert.deepEqual(await visibleTitles(), [
      '乙·置顶开发（已编辑）',
      '丙·普通学习（已编辑）',
      '丁·最近使用',
      '戊·较早使用',
      '甲·普通开发'
    ]);
  });

  await runTest('导出再导入：JSON 带置顶与使用时间，合并和覆盖都能恢复，重复合并不产生重复条目', async () => {
    await replaceStoredPrompts(SORT_FIXTURE);
    const storedBeforeExport = await readStored();
    const downloadPromise = page.waitForEvent('download');
    await page.locator('#export-button').click();
    const download = await downloadPromise;
    const roundtripPath = path.join(importDir, 'roundtrip-pin-usage.json');
    await download.saveAs(roundtripPath);
    const backup = JSON.parse(await readFile(roundtripPath, 'utf8'));

    assert.deepEqual(backup.prompts, storedBeforeExport.prompts);
    for (const prompt of backup.prompts) {
      assert.equal(Object.hasOwn(prompt, 'pinned'), true);
      assert.equal(Object.hasOwn(prompt, 'lastUsedAt'), true);
      assert.equal(typeof prompt.pinned, 'boolean');
    }
    assert.equal(backup.prompts.find((prompt) => prompt.id === 'sort-b').pinned, true);
    assert.equal(backup.prompts.find((prompt) => prompt.id === 'sort-d').lastUsedAt, '2025-03-06T09:00:00.000Z');
    assert.equal(backup.prompts.find((prompt) => prompt.id === 'sort-e').lastUsedAt, '2025-03-05T09:00:00.000Z');
    assert.equal(backup.prompts.find((prompt) => prompt.id === 'sort-c').lastUsedAt, null);

    await replaceStoredPrompts([LOCAL_ONLY_PROMPT]);
    const localBefore = await readStored();
    assert.deepEqual(localBefore.prompts, [{ ...LOCAL_ONLY_PROMPT, pinned: false, lastUsedAt: null }]);

    await page.locator('#import-file').setInputFiles(roundtripPath);
    await page.locator('#import-dialog').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#import-mode-merge').isChecked(), true);
    assert.equal(await page.locator('#import-confirm').textContent(), '合并并导入 5 条');
    await page.locator('#import-confirm').click();
    await page.locator('#import-dialog').waitFor({ state: 'hidden' });

    let stored = await readStored();
    assert.deepEqual(stored.prompts, [...localBefore.prompts, ...backup.prompts]);
    assert.equal(stored.prompts.length, 6);
    assert.equal(new Set(stored.prompts.map((prompt) => prompt.id)).size, 6);
    const mergedPinned = stored.prompts.find((prompt) => prompt.id === 'sort-b');
    assert.equal(mergedPinned.pinned, true);
    assert.equal(mergedPinned.lastUsedAt, null);
    assert.equal(await cardByTitle('乙·置顶开发').locator('.pinned-badge').isVisible(), true);
    assert.deepEqual(await visibleTitles(), [
      '乙·置顶开发',
      '丁·最近使用',
      '戊·较早使用',
      '只在本机的条目',
      '甲·普通开发',
      '丙·普通学习'
    ]);

    // 同一份备份再合并一次：没有新增，不产生重复 ID，置顶状态与数量不变。
    await page.locator('#import-file').setInputFiles(roundtripPath);
    await page.locator('#import-dialog').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#import-confirm').isDisabled(), true);
    assert.equal(await page.locator('#import-confirm').textContent(), '没有可合并的新提示词');
    await page.locator('#import-cancel').click();
    await page.locator('#import-dialog').waitFor({ state: 'hidden' });
    assert.deepEqual(await readStored(), stored);
    assert.equal(await page.locator('.prompt-card').count(), 6);

    // 选择覆盖导入则用备份中的置顶状态与使用时间完整替换当前数据。
    await page.locator('#import-file').setInputFiles(roundtripPath);
    await page.locator('#import-dialog').waitFor({ state: 'visible' });
    await page.locator('#import-mode-overwrite').check();
    assert.equal(await page.locator('#import-confirm').textContent(), '覆盖并导入 5 条');
    await page.locator('#import-confirm').click();
    await page.locator('#import-dialog').waitFor({ state: 'hidden' });
    stored = await readStored();
    assert.deepEqual(stored.prompts, backup.prompts);
    assert.deepEqual(await visibleTitles(), [
      '乙·置顶开发',
      '丁·最近使用',
      '戊·较早使用',
      '甲·普通开发',
      '丙·普通学习'
    ]);
    assert.equal(await cardByTitle('乙·置顶开发').locator('.pinned-badge').isVisible(), true);
    assert.equal(await cardByTitle('乙·置顶开发').locator('.pin-label').textContent(), '取消置顶');
    assert.equal(await cardByTitle('只在本机的条目').count(), 0);

    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await readStored(), stored);
    assert.deepEqual(await visibleTitles(), [
      '乙·置顶开发',
      '丁·最近使用',
      '戊·较早使用',
      '甲·普通开发',
      '丙·普通学习'
    ]);
  });

  await runTest('导入旧版 JSON：缺少置顶和使用时间字段也能合并、覆盖，并自动补默认值', async () => {
    const oldBackup = {
      app: '提示词收藏夹',
      version: 1,
      exportedAt: '2025-05-01T08:00:00.000Z',
      prompts: LEGACY_PROMPTS.slice(0, 2).map((prompt, index) => ({
        ...prompt,
        id: 'old-backup-' + (index + 1),
        title: prompt.title + '（旧备份）'
      }))
    };
    const oldBackupPath = path.join(importDir, 'legacy-without-sorting-fields.json');
    await writeFile(oldBackupPath, JSON.stringify(oldBackup, null, 2), 'utf8');
    const expectedRestored = oldBackup.prompts.map((prompt) => ({
      ...prompt,
      pinned: false,
      lastUsedAt: null
    }));

    await replaceStoredPrompts(SORT_FIXTURE);
    const before = await readStored();
    await page.locator('#import-file').setInputFiles(oldBackupPath);
    await page.locator('#import-dialog').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#import-mode-merge').isChecked(), true);
    assert.equal(await page.locator('#import-confirm').textContent(), '合并并导入 2 条');
    await page.locator('#import-confirm').click();
    await page.locator('#import-dialog').waitFor({ state: 'hidden' });
    let stored = await readStored();
    assert.equal(stored.prompts.length, 7);
    assert.deepEqual(stored.prompts, [...before.prompts, ...expectedRestored]);
    assert.equal(new Set(stored.prompts.map((prompt) => prompt.id)).size, 7);
    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await readStored(), stored);

    await page.locator('#import-file').setInputFiles(oldBackupPath);
    await page.locator('#import-dialog').waitFor({ state: 'visible' });
    await page.locator('#import-mode-overwrite').check();
    assert.equal(await page.locator('#import-confirm').textContent(), '覆盖并导入 2 条');
    await page.locator('#import-confirm').click();
    await page.locator('#import-dialog').waitFor({ state: 'hidden' });
    stored = await readStored();
    assert.deepEqual(stored.prompts, expectedRestored);
    assert.deepEqual(await visibleTitles(), oldBackup.prompts.map((prompt) => prompt.title));
    for (const prompt of expectedRestored) {
      const card = cardByTitle(prompt.title);
      assert.equal(await card.locator('.pinned-badge').isVisible(), false);
      assert.equal(await card.locator('.pin-label').textContent(), '置顶');
      assert.equal(await card.locator('[data-action="pin"]').getAttribute('aria-pressed'), 'false');
    }
    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await readStored(), stored);
    assert.deepEqual(await visibleTitles(), oldBackup.prompts.map((prompt) => prompt.title));
  });

  await runTest('390px 手机：置顶标记与置顶/取消置顶按钮不溢出、够大，状态切换正常', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await replaceStoredPrompts(SORT_FIXTURE);
    const initialOrder = ['乙·置顶开发', '丁·最近使用', '戊·较早使用', '甲·普通开发', '丙·普通学习'];
    assert.deepEqual(await visibleTitles(), initialOrder);
    assert.equal(await cardByTitle('乙·置顶开发').locator('.pinned-badge').isVisible(), true);
    assert.equal(await cardByTitle('乙·置顶开发').locator('.pin-label').textContent(), '取消置顶');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));

    const pinButtons = await page.locator('[data-action="pin"]').evaluateAll((buttons) =>
      buttons.map((button) => {
        const rect = button.getBoundingClientRect();
        return {
          label: button.getAttribute('aria-label'),
          width: rect.width,
          height: rect.height,
          left: rect.left,
          right: rect.right
        };
      })
    );
    assert.equal(pinButtons.length, 5);
    for (const button of pinButtons) {
      assert.ok(button.height >= 44, button.label + ' 高度不足 44px：' + JSON.stringify(button));
      assert.ok(button.width >= 44, button.label + ' 宽度不足 44px：' + JSON.stringify(button));
      assert.ok(button.left >= 0 && button.right <= 390.5, button.label + ' 超出屏幕：' + JSON.stringify(button));
    }
    await page.screenshot({ path: path.join(shotsDir, 'mobile-pinned.png'), fullPage: true });

    await cardByTitle('乙·置顶开发').locator('[data-action="pin"]').click();
    assert.deepEqual(await visibleTitles(), [
      '丁·最近使用',
      '戊·较早使用',
      '甲·普通开发',
      '乙·置顶开发',
      '丙·普通学习'
    ]);
    assert.equal(await cardByTitle('乙·置顶开发').locator('.pin-label').textContent(), '置顶');
    assert.equal(await cardByTitle('乙·置顶开发').locator('.pinned-badge').isVisible(), false);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));

    await cardByTitle('乙·置顶开发').locator('[data-action="pin"]').click();
    assert.deepEqual(await visibleTitles(), initialOrder);
    assert.equal(await cardByTitle('乙·置顶开发').locator('.pin-label').textContent(), '取消置顶');
    assert.equal(await cardByTitle('乙·置顶开发').locator('.pinned-badge').isVisible(), true);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await visibleTitles(), initialOrder);
    await page.setViewportSize({ width: 1280, height: 900 });
  });

  await runTest('回归：原有、导入和新建条目都能置顶、取消置顶，刷新保持且总数不变', async () => {
    await replaceStoredPrompts(LEGACY_PROMPTS);
    const originalStored = await readStored();
    const importedPrompt = {
      id: 'imported-pin-regression',
      title: '导入的置顶条目',
      tags: ['导入'],
      content: '这是通过导入备份加入的正文。\n置顶后应保留全部内容。',
      createdAt: '2026-12-20T08:00:00.000Z',
      updatedAt: '2026-12-20T08:00:00.000Z'
    };
    const importedBackup = {
      app: '提示词收藏夹',
      version: 1,
      exportedAt: '2026-12-20T08:05:00.000Z',
      prompts: [importedPrompt]
    };
    const importPath = path.join(importDir, 'pin-regression-imported.json');
    await writeFile(importPath, JSON.stringify(importedBackup, null, 2), 'utf8');
    await page.locator('#import-file').setInputFiles(importPath);
    await page.locator('#import-dialog').waitFor({ state: 'visible' });
    await page.locator('#import-confirm').click();
    await page.locator('#import-dialog').waitFor({ state: 'hidden' });

    const originalOrder = ['修页面问题', '做新功能', '解释概念', '导入的置顶条目'];
    const baseline = await readStored();
    assert.deepEqual(
      baseline.prompts,
      originalStored.prompts.concat({ ...importedPrompt, pinned: false, lastUsedAt: null })
    );
    assert.equal(baseline.prompts.length, 4);
    assert.deepEqual(await visibleTitles(), originalOrder);

    async function assertPinState(title, pinned) {
      const card = cardByTitle(title);
      assert.equal(await card.locator('.pin-label').textContent(), pinned ? '取消置顶' : '置顶');
      assert.equal(
        await card.locator('[data-action="pin"]').getAttribute('aria-pressed'),
        pinned ? 'true' : 'false'
      );
      assert.equal(await card.locator('.pinned-badge').isVisible(), pinned);
    }

    // 导入前不存在于列表中的真实导入条目。
    await cardByTitle('导入的置顶条目').locator('[data-action="pin"]').click();
    assert.deepEqual(await visibleTitles(), [
      '导入的置顶条目',
      '修页面问题',
      '做新功能',
      '解释概念'
    ]);
    assert.equal(await page.locator('#toast-message').textContent(), '已置顶');
    await assertPinState('导入的置顶条目', true);
    let stored = await readStored();
    assert.equal(stored.prompts.length, 4);
    assert.deepEqual(
      stored.prompts,
      baseline.prompts.map((prompt) =>
        prompt.id === importedPrompt.id ? { ...prompt, pinned: true } : prompt
      )
    );
    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await visibleTitles(), [
      '导入的置顶条目',
      '修页面问题',
      '做新功能',
      '解释概念'
    ]);
    await assertPinState('导入的置顶条目', true);
    assert.deepEqual(await readStored(), stored);

    await cardByTitle('导入的置顶条目').locator('[data-action="pin"]').click();
    assert.equal(await page.locator('#toast-message').textContent(), '已取消置顶');
    await assertPinState('导入的置顶条目', false);
    assert.deepEqual(await visibleTitles(), originalOrder);
    assert.deepEqual(await readStored(), baseline);
    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await visibleTitles(), originalOrder);
    await assertPinState('导入的置顶条目', false);
    assert.deepEqual(await readStored(), baseline);

    // 升级前就存在的原有条目。
    await cardByTitle('做新功能').locator('[data-action="pin"]').click();
    assert.deepEqual(await visibleTitles(), [
      '做新功能',
      '修页面问题',
      '解释概念',
      '导入的置顶条目'
    ]);
    await assertPinState('做新功能', true);
    stored = await readStored();
    assert.equal(stored.prompts.length, 4);
    assert.equal(stored.prompts.find((prompt) => prompt.title === '做新功能').pinned, true);
    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await visibleTitles(), [
      '做新功能',
      '修页面问题',
      '解释概念',
      '导入的置顶条目'
    ]);
    await assertPinState('做新功能', true);
    await cardByTitle('做新功能').locator('[data-action="pin"]').click();
    assert.deepEqual(await visibleTitles(), originalOrder);
    await assertPinState('做新功能', false);
    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await visibleTitles(), originalOrder);
    await assertPinState('做新功能', false);
    assert.deepEqual(await readStored(), baseline);

    // 通过“新增提示词”新建的条目。
    await page.locator('#add-prompt').click();
    await page.locator('#prompt-title').fill('新建的置顶条目');
    await page.locator('#prompt-tags').fill('新条目');
    await page.locator('#prompt-content').fill('这是新建条目的正文，置顶后刷新仍应保留。');
    await page.locator('#save-prompt').click();
    await page.locator('#prompt-dialog').waitFor({ state: 'hidden' });
    stored = await readStored();
    assert.equal(stored.prompts.length, 5);
    const created = stored.prompts.find((prompt) => prompt.title === '新建的置顶条目');
    assert.ok(created);
    assert.equal(created.pinned, false);
    assert.equal(created.lastUsedAt, null);
    await cardByTitle('新建的置顶条目').locator('[data-action="pin"]').click();
    assert.equal(await page.locator('#toast-message').textContent(), '已置顶');
    await assertPinState('新建的置顶条目', true);
    stored = await readStored();
    assert.equal(stored.prompts.length, 5);
    assert.equal(stored.prompts.find((prompt) => prompt.id === created.id).pinned, true);
    await page.reload({ waitUntil: 'networkidle' });
    assert.equal((await visibleTitles())[0], '新建的置顶条目');
    await assertPinState('新建的置顶条目', true);
    assert.equal((await readStored()).prompts.length, 5);
    await cardByTitle('新建的置顶条目').locator('[data-action="pin"]').click();
    await assertPinState('新建的置顶条目', false);
    await page.reload({ waitUntil: 'networkidle' });
    await assertPinState('新建的置顶条目', false);
    stored = await readStored();
    assert.equal(stored.prompts.length, 5);
    assert.ok(stored.prompts.every((prompt) => prompt.pinned === false));
  });

  await runTest('数据修复：缺 ID、重复 ID 或缺其他字段的旧条目自动补齐，原有内容不丢且都能置顶', async () => {
    const fixedTime = '2026-01-02T03:04:05.000Z';
    const rawPrompts = [
      {
        title: '缺 ID 的导入条目',
        tags: ['导入', '旧数据'],
        content: '导入时缺少 ID 的正文。\n第二行也必须保留。',
        createdAt: fixedTime,
        updatedAt: fixedTime
      },
      {
        id: 'keep-valid',
        title: '原本完整且已置顶的条目',
        tags: ['原有'],
        content: '完整条目的正文和状态都不应改变。',
        createdAt: fixedTime,
        updatedAt: fixedTime,
        pinned: true,
        lastUsedAt: '2026-01-03T03:04:05.000Z'
      },
      {
        id: 'legacy-without-new-fields',
        title: '只有旧字段的原有条目',
        tags: ['原有'],
        content: '旧版正文保持不变。',
        createdAt: '2025-01-01T00:00:00.000Z',
        updatedAt: '2025-01-02T00:00:00.000Z'
      },
      {
        id: 'duplicate-id',
        title: '重复 ID 的第一条',
        tags: ['旧数据'],
        content: '重复 ID 的第一条正文。',
        createdAt: fixedTime,
        updatedAt: fixedTime
      },
      {
        id: 'duplicate-id',
        title: '重复 ID 的第二条',
        tags: ['旧数据'],
        content: '重复 ID 的第二条正文。',
        createdAt: fixedTime,
        updatedAt: fixedTime
      },
      {
        id: 'missing-fields',
        title: '缺少标签、正文和时间的条目'
      },
      {
        id: 42,
        title: '数字 ID 的条目',
        tags: ['旧数据'],
        content: '数字 ID 也应能置顶。',
        createdAt: fixedTime,
        updatedAt: fixedTime
      }
    ];
    const rawPayload = { version: 1, prompts: rawPrompts };
    await page.evaluate(
      ({ key, payload }) => {
        window.localStorage.clear();
        window.localStorage.setItem(key, JSON.stringify(payload));
      },
      { key: STORAGE_KEY, payload: rawPayload }
    );
    await page.reload({ waitUntil: 'networkidle' });

    const repaired = await readStored();
    assert.equal(repaired.version, 1);
    assert.equal(repaired.prompts.length, rawPrompts.length);
    assert.equal(new Set(repaired.prompts.map((prompt) => prompt.id)).size, rawPrompts.length);
    for (const prompt of repaired.prompts) {
      assert.equal(typeof prompt.id, 'string');
      assert.ok(prompt.id.trim());
      assert.equal(typeof prompt.title, 'string');
      assert.ok(prompt.title.trim());
      assert.equal(typeof prompt.content, 'string');
      assert.ok(prompt.content.trim());
      assert.ok(Array.isArray(prompt.tags) && prompt.tags.length > 0);
      assert.equal(typeof prompt.pinned, 'boolean');
      assert.ok(prompt.lastUsedAt === null || typeof prompt.lastUsedAt === 'string');
      assert.ok(typeof prompt.createdAt === 'string' && prompt.createdAt.trim());
      assert.ok(typeof prompt.updatedAt === 'string' && prompt.updatedAt.trim());
    }
    rawPrompts.forEach((rawPrompt, index) => {
      const prompt = repaired.prompts[index];
      if (typeof rawPrompt.title === 'string') {
        assert.equal(prompt.title, rawPrompt.title);
      }
      if (typeof rawPrompt.content === 'string') {
        assert.equal(prompt.content, rawPrompt.content);
      }
      if (Array.isArray(rawPrompt.tags)) {
        assert.deepEqual(prompt.tags, rawPrompt.tags);
      }
      if (rawPrompt.id !== undefined && index !== 4) {
        assert.equal(prompt.id, String(rawPrompt.id));
      }
    });
    assert.notEqual(repaired.prompts[3].id, repaired.prompts[4].id);
    // 重复 ID 保留第一条原 ID，只给后来冲突的条目生成新 ID。
    assert.equal(repaired.prompts[3].id, 'duplicate-id');
    assert.notEqual(repaired.prompts[4].id, 'duplicate-id');
    assert.ok(repaired.prompts[4].id.trim());
    assert.equal(repaired.prompts[6].id, '42');
    assert.equal(repaired.prompts[0].pinned, false);
    assert.equal(repaired.prompts[0].lastUsedAt, null);
    assert.equal(repaired.prompts[1].pinned, true);
    assert.equal(repaired.prompts[1].lastUsedAt, '2026-01-03T03:04:05.000Z');
    assert.equal(repaired.prompts[2].pinned, false);
    assert.equal(repaired.prompts[2].lastUsedAt, null);
    assert.deepEqual(repaired.prompts[5].tags, ['未分类']);
    assert.ok(repaired.prompts[5].content.trim());

    const rawKeyInfo = await page.evaluate((key) => {
      const keys = Object.keys(window.localStorage).filter((name) => name.startsWith(key + ':before-repair:'));
      return { count: keys.length, value: keys.length === 1 ? window.localStorage.getItem(keys[0]) : null };
    }, STORAGE_KEY);
    assert.equal(rawKeyInfo.count, 1);
    assert.equal(rawKeyInfo.value, JSON.stringify(rawPayload));

    const repairedOrder = [
      '原本完整且已置顶的条目',
      '缺 ID 的导入条目',
      '只有旧字段的原有条目',
      '重复 ID 的第一条',
      '重复 ID 的第二条',
      '缺少标签、正文和时间的条目',
      '数字 ID 的条目'
    ];
    assert.deepEqual(await visibleTitles(), repairedOrder);
    const generatedId = repaired.prompts[0].id;
    const missingIdCard = cardByTitle('缺 ID 的导入条目');
    assert.equal(await missingIdCard.getAttribute('data-id'), generatedId);
    assert.equal(await missingIdCard.locator('.pin-label').textContent(), '置顶');
    await missingIdCard.locator('[data-action="pin"]').click();
    assert.equal(await page.locator('#toast-message').textContent(), '已置顶');
    assert.deepEqual(await visibleTitles(), [
      '缺 ID 的导入条目',
      '原本完整且已置顶的条目',
      '只有旧字段的原有条目',
      '重复 ID 的第一条',
      '重复 ID 的第二条',
      '缺少标签、正文和时间的条目',
      '数字 ID 的条目'
    ]);
    const missingIdPinnedCard = cardByTitle('缺 ID 的导入条目');
    assert.equal(await missingIdPinnedCard.getAttribute('data-id'), generatedId);
    assert.equal(await missingIdPinnedCard.locator('.pin-label').textContent(), '取消置顶');
    assert.equal(await missingIdPinnedCard.locator('.pinned-badge').isVisible(), true);
    assert.equal(await missingIdPinnedCard.locator('[data-action="pin"]').getAttribute('aria-pressed'), 'true');
    let stored = await readStored();
    assert.equal(stored.prompts.length, rawPrompts.length);
    assert.equal(stored.prompts[0].id, generatedId);
    assert.equal(stored.prompts[0].pinned, true);
    assert.equal(stored.prompts[0].title, rawPrompts[0].title);
    assert.equal(stored.prompts[0].content, rawPrompts[0].content);
    assert.equal(stored.prompts[1].pinned, true);

    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await readStored(), stored);
    assert.deepEqual(await visibleTitles(), [
      '缺 ID 的导入条目',
      '原本完整且已置顶的条目',
      '只有旧字段的原有条目',
      '重复 ID 的第一条',
      '重复 ID 的第二条',
      '缺少标签、正文和时间的条目',
      '数字 ID 的条目'
    ]);
    assert.equal(await cardByTitle('缺 ID 的导入条目').locator('.pin-label').textContent(), '取消置顶');
    assert.equal(
      (await page.evaluate((key) => Object.keys(window.localStorage).filter((name) => name.startsWith(key + ':before-repair:')).length, STORAGE_KEY)),
      1
    );

    await cardByTitle('缺 ID 的导入条目').locator('[data-action="pin"]').click();
    assert.equal(await page.locator('#toast-message').textContent(), '已取消置顶');
    assert.equal(await cardByTitle('缺 ID 的导入条目').locator('.pin-label').textContent(), '置顶');
    assert.equal(await cardByTitle('缺 ID 的导入条目').locator('.pinned-badge').isVisible(), false);
    assert.equal(await cardByTitle('缺 ID 的导入条目').getAttribute('data-id'), generatedId);
    assert.deepEqual(await visibleTitles(), repairedOrder);
    stored = await readStored();
    assert.equal(stored.prompts.length, rawPrompts.length);
    assert.equal(stored.prompts[0].pinned, false);
    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await visibleTitles(), repairedOrder);
    assert.deepEqual(await readStored(), stored);

    // 重复 ID 的第二条、数字 ID、缺正文等经过补齐的条目也要能单独置顶。
    for (const title of ['重复 ID 的第二条', '数字 ID 的条目', '缺少标签、正文和时间的条目']) {
      const card = cardByTitle(title);
      assert.equal(await card.locator('.pin-label').textContent(), '置顶');
      await card.locator('[data-action="pin"]').click();
      assert.equal(await page.locator('#toast-message').textContent(), '已置顶');
      assert.equal(await cardByTitle(title).locator('.pin-label').textContent(), '取消置顶');
      assert.equal(await cardByTitle(title).locator('.pinned-badge').isVisible(), true);
      assert.equal((await readStored()).prompts.length, rawPrompts.length);
      await cardByTitle(title).locator('[data-action="pin"]').click();
      assert.equal(await cardByTitle(title).locator('.pin-label').textContent(), '置顶');
      assert.equal((await readStored()).prompts.length, rawPrompts.length);
    }
    assert.equal((await readStored()).prompts[1].pinned, true);
    assert.equal((await readStored()).prompts[1].title, rawPrompts[1].title);
    assert.equal((await readStored()).prompts[1].content, rawPrompts[1].content);
  });

  await runTest('更新生效：页面实际加载带版本号的新脚本和样式，不再混用旧版置顶代码', async () => {
    const assets = await page.evaluate(() => ({
      script: document.querySelector('script[src]').getAttribute('src'),
      style: document.querySelector('link[rel="stylesheet"]').getAttribute('href')
    }));
    assert.match(assets.script, /^app\.js\?v=\d+$/);
    assert.match(assets.style, /^styles\.css\?v=\d+$/);
    assert.ok(
      Array.from(new Set(requests)).some((url) => /\/app\.js\?v=\d+$/.test(url)),
      '浏览器实际请求的 app.js 应带版本号'
    );
    assert.ok(
      Array.from(new Set(requests)).some((url) => /\/styles\.css\?v=\d+$/.test(url)),
      '浏览器实际请求的 styles.css 应带版本号'
    );
  });

  await runTest('运行期间没有脚本错误，也没有请求外部网络', async () => {
    assert.deepEqual(runtimeErrors, []);
    const external = Array.from(new Set(requests)).filter((url) => !url.startsWith(origin));
    assert.deepEqual(external, []);
    assert.ok(requests.some((url) => url === baseUrl));
  });
}

try {
  await run();
  console.log('\n全部 ' + passed + ' 组验收通过。');
} catch (error) {
  console.error('\n' + (error.stack || error));
  process.exitCode = 1;
} finally {
  if (context) {
    await context.close().catch(() => {});
  }
  if (serverProcess) {
    serverProcess.kill();
  }
  await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  await rm(importDir, { recursive: true, force: true }).catch(() => {});
  await rm(otherProfileDir, { recursive: true, force: true }).catch(() => {});
}
