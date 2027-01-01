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

// 48 个标签、13 条提示词的真实数量级样例，用来展示标签区收起和展开两种状态。
// 前 8 个标签的次数为 11、8、7、7、6、5、5、4；次数相同的标签故意不按名称排列。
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
  const prompts = Array.from({ length: 13 }, (_, index) => ({
    id: 'tag-filter-' + index,
    title: '标签样本 ' + String(index + 1).padStart(2, '0'),
    tags: [],
    content: '用于展示标签筛选区的折叠和展开。',
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    pinned: false,
    lastUsedAt: null
  }));
  let cursor = 0;
  names.forEach((name, tagIndex) => {
    for (let used = 0; used < counts[tagIndex]; used += 1) {
      let tries = 0;
      while (prompts[cursor].tags.length >= 8 || prompts[cursor].tags.includes(name)) {
        cursor = (cursor + 1) % prompts.length;
        tries += 1;
        if (tries > prompts.length) throw new Error('截图样例装不下标签：' + name);
      }
      prompts[cursor].tags.push(name);
      cursor = (cursor + 1) % prompts.length;
    }
  });
  return prompts;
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

  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.evaluate((prompts) => {
    localStorage.setItem('prompt-favorites:v1', JSON.stringify({ version: 1, prompts }));
  }, buildTagFixture());
  await page.reload({ waitUntil: 'networkidle' });
  await page.screenshot({ path: path.join(outputDir, 'tags-desktop-collapsed.png') });
  await page.locator('.tag-toggle').click();
  await page.screenshot({ path: path.join(outputDir, 'tags-desktop-expanded.png') });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload({ waitUntil: 'networkidle' });
  await page.screenshot({ path: path.join(outputDir, 'tags-mobile-collapsed.png') });
  await page.locator('.tag-toggle').click();
  await page.locator('.tag-filter').screenshot({
    path: path.join(outputDir, 'tags-mobile-expanded.png')
  });

  await context.close();
  console.log(`已生成 12 张界面截图：${outputDir}`);
} finally {
  if (browser) await browser.close();
  if (serverProcess) serverProcess.kill();
  await rm(fixtureDir, { recursive: true, force: true }).catch(() => {});
}
