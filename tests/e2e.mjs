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

    await page.reload({ waitUntil: 'networkidle' });
    assert.deepEqual(await visibleTitles(), [WORK_TITLE, ...SEEDS.map((seed) => seed.title)]);
    assert.equal(await cardByTitle(WORK_TITLE).locator('.card-body').isVisible(), false);
    assert.deepEqual(await cardByTitle(WORK_TITLE).locator('.tag-pill').allTextContents(), ['工作', '汇报']);
    assert.equal((await readStored()).prompts.length, 4);
  });

  await runTest('一键复制：剪贴板是完整正文，按钮与浮层都提示「已复制」', async () => {
    const card = cardByTitle(WORK_TITLE);
    const copyButton = card.getByRole('button', { name: '复制「' + WORK_TITLE + '」的正文' });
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
    assert.deepEqual(stored.prompts[4], mergeBackup.prompts[3]);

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

    const copyButton = cardByTitle('解释概念').getByRole('button', { name: '复制「解释概念」的正文' });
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
      assert.deepEqual(await visibleTitles(), SEEDS.map((seed) => seed.title));
      assert.equal((await readStored()).prompts.length, 3);
      assert.equal(await cardByTitle('另一位访客的收藏').count(), 0);
    } finally {
      if (otherContext) await otherContext.close();
      await rm(otherProfileDir, { recursive: true, force: true }).catch(() => {});
    }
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
