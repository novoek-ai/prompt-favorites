import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fileUrl = pathToFileURL(path.join(root, 'index.html')).href;
const profileDir = path.join(root, 'tests', '.file-profile');
const importFile = path.join(root, 'tests', '.file-import.json');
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
const errors = [];
let context;

async function openProfile() {
  context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    executablePath,
    viewport: { width: 390, height: 844 },
    locale: 'zh-CN'
  });
  const page = context.pages()[0] || (await context.newPage());
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return page;
}

try {
  await rm(profileDir, { recursive: true, force: true });
  let page = await openProfile();
  await page.goto(fileUrl, { waitUntil: 'load' });
  assert.equal(await page.locator('.prompt-card').count(), 3);
  assert.equal(await page.evaluate(() => location.protocol), 'file:');
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('prompt-favorites:v1')).prompts.length), 3);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

  const content = '用大白话解释【概念】：它是什么、为什么需要它、举一个我生活里的例子、我最容易搞错的点是什么。';
  const card = page.locator('.prompt-card').filter({ hasText: '解释概念' });
  await card.getByRole('button', { name: '复制「解释概念」的正文' }).click();
  await page.waitForTimeout(300);
  const copiedLabel = await card.locator('.btn-label').textContent();
  if (copiedLabel !== '已复制') {
    console.log('copy feedback:', copiedLabel, '| toast:', await page.locator('#toast-message').textContent());
  }
  assert.equal(copiedLabel, '已复制');
  assert.equal(await page.locator('#toast-message').textContent(), '已复制完整正文');

  await page.locator('#add-prompt').click();
  await page.locator('#prompt-content').click();
  await page.keyboard.press('Control+V');
  assert.equal(await page.locator('#prompt-content').inputValue(), content);
  await page.locator('#cancel-dialog').click();

  await page.locator('#add-prompt').click();
  await page.locator('#prompt-title').fill('离线双击测试');
  await page.locator('#prompt-tags').fill('测试');
  await page.locator('#prompt-content').fill('直接双击页面也能用。');
  await page.locator('#save-prompt').click();
  assert.equal(await page.locator('.prompt-card').count(), 4);
  await page.reload({ waitUntil: 'load' });
  assert.equal(await page.locator('.prompt-card').count(), 4);

  const downloadPromise = page.waitForEvent('download');
  await page.locator('#export-button').click();
  const download = await downloadPromise;
  assert.match(download.suggestedFilename(), /^提示词收藏夹-备份-\d{4}-\d{2}-\d{2}_\d{4}\.json$/);
  const backup = JSON.parse(await readFile(await download.path(), 'utf8'));
  backup.prompts.push({
    id: 'file-import-1',
    title: '离线导入备份',
    tags: ['导入', '测试'],
    content: '直接双击页面，也能从备份文件恢复提示词。',
    createdAt: '2026-12-26T14:00:00.000Z',
    updatedAt: '2026-12-26T14:00:00.000Z'
  });
  await writeFile(importFile, JSON.stringify(backup, null, 2), 'utf8');
  await page.locator('#import-file').setInputFiles(importFile);
  await page.locator('#import-dialog').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#import-mode-merge').isChecked(), true);
  assert.equal(await page.locator('#import-confirm').textContent(), '合并并导入 1 条');
  await page.locator('#import-confirm').click();
  await page.locator('#import-dialog').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#toast-message').textContent(), '已合并导入 1 条提示词');
  assert.equal(await page.locator('.prompt-card').count(), 5);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('prompt-favorites:v1')).prompts.length), 5);
  await page.reload({ waitUntil: 'load' });
  assert.equal(await page.locator('.prompt-card').count(), 5);

  await context.close();
  page = await openProfile();
  await page.goto(fileUrl, { waitUntil: 'load' });
  assert.equal(await page.locator('.prompt-card').count(), 5);
  assert.equal(await page.locator('.card-title').filter({ hasText: '离线双击测试' }).count(), 1);
  assert.equal(await page.locator('.card-title').filter({ hasText: '离线导入备份' }).count(), 1);
  assert.deepEqual(errors, []);
  console.log('PASS  file:// 直接打开：示例、复制粘贴、新增、导出、导入后刷新及关闭重开均可用');
} finally {
  if (context) await context.close().catch(() => {});
  await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  await rm(importFile, { force: true }).catch(() => {});
}
