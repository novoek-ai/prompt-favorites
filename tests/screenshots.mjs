import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputDir = path.join(root, 'docs', 'screenshots');
let baseUrl = process.env.BASE_URL || '';
let serverProcess = null;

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
      reject(new Error('等待截图用本地服务启动超时。'));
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
      reject(new Error(`截图用本地服务启动失败：code=${code} signal=${signal} ${stderr}`));
    });
  });
}

let browser;
const fixtureDir = path.join(root, 'tests', '.screenshot-fixture');
try {
  await mkdir(outputDir, { recursive: true });
  await rm(fixtureDir, { recursive: true, force: true });
  await mkdir(fixtureDir, { recursive: true });
  if (!baseUrl) {
    const started = await startLocalServer();
    serverProcess = started.child;
    baseUrl = started.url;
  }

  browser = await chromium.launch({ headless: true, executablePath });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    deviceScaleFactor: 1
  });
  const page = await context.newPage();
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin: new URL(baseUrl).origin
  });
  await page.goto(baseUrl, { waitUntil: 'networkidle' });

  await page.screenshot({ path: path.join(outputDir, 'desktop.png') });
  await page
    .locator('.prompt-card')
    .filter({ hasText: '解释概念' })
    .locator('.card-toggle')
    .click();
  await page.screenshot({
    path: path.join(outputDir, 'desktop-expanded.png'),
    fullPage: true
  });

  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('prompt-favorites:v1')));
  const backup = {
    app: '提示词收藏夹',
    version: 1,
    exportedAt: '2026-12-26T13:30:00.000Z',
    prompts: stored.prompts.concat({
      id: 'screenshot-import-review',
      title: '导入的复盘模板',
      tags: ['复盘', '工作'],
      content: '复盘三问：\n1. 做了什么？\n2. 学到什么？\n3. 下一步是什么？',
      createdAt: '2026-12-26T13:15:00.000Z',
      updatedAt: '2026-12-26T13:16:00.000Z'
    })
  };
  const backupPath = path.join(fixtureDir, '提示词收藏夹-备份-2026-12-26_2130.json');
  await writeFile(backupPath, JSON.stringify(backup, null, 2), 'utf8');
  await page.locator('#import-file').setInputFiles(backupPath);
  await page.locator('#import-dialog').waitFor({ state: 'visible' });
  await page.screenshot({ path: path.join(outputDir, 'desktop-import.png') });
  await page.locator('#import-mode-overwrite').check();
  await page.screenshot({ path: path.join(outputDir, 'desktop-import-overwrite.png') });
  await page.locator('#import-cancel').click();
  await page.locator('#import-dialog').waitFor({ state: 'hidden' });

  // 置顶「做新功能」，再复制「解释概念」留下最近使用时间，刷新后截一张新排序的图。
  await page
    .locator('.prompt-card')
    .filter({ hasText: '做新功能' })
    .locator('[data-action="pin"]')
    .click();
  await page
    .locator('.prompt-card')
    .filter({ hasText: '解释概念' })
    .locator('[data-action="copy"]')
    .click();
  await page.waitForFunction(() => {
    const stored = JSON.parse(localStorage.getItem('prompt-favorites:v1'));
    return stored.prompts.some((prompt) => typeof prompt.lastUsedAt === 'string');
  });
  await page.reload({ waitUntil: 'networkidle' });
  await page.screenshot({
    path: path.join(outputDir, 'desktop-pinned.png'),
    fullPage: true
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload({ waitUntil: 'networkidle' });
  await page.screenshot({ path: path.join(outputDir, 'mobile.png'), fullPage: true });
  await page.locator('#add-prompt').click();
  await page.screenshot({ path: path.join(outputDir, 'mobile-editor.png') });
  await page.locator('#cancel-dialog').click();
  await page.locator('#prompt-dialog').waitFor({ state: 'hidden' });
  await page.locator('#import-file').setInputFiles(backupPath);
  await page.locator('#import-dialog').waitFor({ state: 'visible' });
  await page.screenshot({ path: path.join(outputDir, 'mobile-import.png') });
  await page.locator('#import-cancel').click();
  await page.locator('#import-dialog').waitFor({ state: 'hidden' });

  await context.close();
  console.log(`已生成 8 张界面截图：${outputDir}`);
} finally {
  if (browser) await browser.close();
  if (serverProcess) serverProcess.kill();
  await rm(fixtureDir, { recursive: true, force: true }).catch(() => {});
}
