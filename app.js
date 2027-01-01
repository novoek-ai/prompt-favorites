(function () {
  'use strict';

  const STORAGE_KEY = 'prompt-favorites:v1';
  const DATA_VERSION = 1;
  const MAX_TITLE_LENGTH = 80;
  const MAX_TAGS = 8;
  const COLLAPSED_TAG_COUNT = 8;
  const MAX_TAG_LENGTH = 24;
  const COPY_FEEDBACK_MS = 2000;
  const TOAST_DEFAULT_MS = 2800;
  const MAX_BACKUP_BYTES = 10 * 1024 * 1024;
  const RECOVERED_TITLE = '未命名提示词';
  const RECOVERED_TAG = '未分类';
  const RECOVERED_CONTENT = '（原条目缺少正文，请编辑补充。）';

  const SEED_DEFINITIONS = [
    {
      id: 'seed-fix-page',
      title: '修页面问题',
      tags: ['修复'],
      content:
        '现象：【我看到了什么，什么条件下】位置：【改哪里】期望：【改完应该是什么样】做法：【允许怎么改】范围：只改这一处，不要动其他已完成的部分。验收：【怎么检查改对了】改完告诉我你改了什么、保留了什么。'
    },
    {
      id: 'seed-new-feature',
      title: '做新功能',
      tags: ['开发'],
      content:
        '目标：【要做成什么】给谁用：【谁，在什么设备上】功能要求：【逐条列清】不要做：【明确排除的功能】验收：【逐条可检查的标准】'
    },
    {
      id: 'seed-explain-concept',
      title: '解释概念',
      tags: ['学习'],
      content: '用大白话解释【概念】：它是什么、为什么需要它、举一个我生活里的例子、我最容易搞错的点是什么。'
    }
  ];

  const state = {
    prompts: [],
    query: '',
    activeTag: null,
    tagsExpanded: false,
    expandedIds: new Set(),
    editingId: null,
    deletingId: null,
    pendingImport: null
  };

  const dom = {};
  const copyTimers = new WeakMap();
  let toastTimer = 0;
  let isComposingQuery = false;
  let importReadToken = 0;

  init();

  function init() {
    cacheDom();
    const loaded = loadPrompts();
    state.prompts = loaded.prompts;
    bindEvents();
    renderAll();

    if (loaded.warning) {
      showToast(loaded.warning, 'error', 6500);
    }
  }

  function cacheDom() {
    [
      'import-button',
      'import-file',
      'export-button',
      'search-form',
      'search-input',
      'clear-search',
      'add-prompt',
      'tag-filter',
      'list-heading',
      'results-summary',
      'clear-filters',
      'prompt-list',
      'prompt-dialog',
      'dialog-title',
      'close-dialog',
      'prompt-form',
      'prompt-title',
      'title-error',
      'prompt-tags',
      'tags-error',
      'prompt-content',
      'content-error',
      'content-count',
      'form-error',
      'cancel-dialog',
      'save-prompt',
      'import-dialog',
      'close-import-dialog',
      'import-file-name',
      'import-file-meta',
      'import-mode-merge',
      'import-mode-overwrite',
      'import-impact',
      'import-error',
      'import-cancel',
      'import-confirm',
      'delete-dialog',
      'delete-prompt-title',
      'delete-cancel',
      'delete-confirm',
      'toast',
      'toast-icon-use',
      'toast-message',
      'card-template',
      'tag-template'
    ].forEach(function (id) {
      dom[toCamelCase(id)] = document.getElementById(id);
    });
  }

  function toCamelCase(value) {
    return value.replace(/-([a-z])/g, function (_, letter) {
      return letter.toUpperCase();
    });
  }

  function createSeeds() {
    const now = new Date().toISOString();
    return SEED_DEFINITIONS.map(function (seed) {
      return {
        id: seed.id,
        title: seed.title,
        tags: seed.tags.slice(),
        content: seed.content,
        createdAt: now,
        updatedAt: now,
        pinned: false,
        lastUsedAt: null
      };
    });
  }

  function normalizeStoredText(value, fallback) {
    if (typeof value === 'string' && value.trim()) {
      return value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
    if (typeof value === 'boolean') {
      return String(value);
    }
    return fallback;
  }

  function normalizeStoredTags(value) {
    if (!Array.isArray(value)) {
      return [RECOVERED_TAG];
    }
    const seen = new Set();
    const tags = [];
    value.forEach(function (tag) {
      let normalized = '';
      if (typeof tag === 'string') {
        normalized = tag.trim();
      } else if (typeof tag === 'number' && Number.isFinite(tag)) {
        normalized = String(tag);
      } else if (typeof tag === 'boolean') {
        normalized = String(tag);
      }
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        tags.push(normalized);
      }
    });
    return tags.length ? tags : [RECOVERED_TAG];
  }

  // 存储里的旧条目可能来自旧版本、手工编辑或旧的导入逻辑。
  // 这里只补齐缺失或无法使用的字段，不丢弃条目，也不改动仍然有效的内容。
  function normalizeStoredPrompt(rawPrompt, seenIds, now) {
    const isRecord =
      rawPrompt !== null && typeof rawPrompt === 'object' && !Array.isArray(rawPrompt);
    const source = isRecord
      ? rawPrompt
      : {
          content:
            typeof rawPrompt === 'string'
              ? rawPrompt
              : rawPrompt === null || rawPrompt === undefined
                ? ''
                : JSON.stringify(rawPrompt)
        };
    let needsRepair = !isRecord;
    let needsSafetyCopy = !isRecord;

    let id = null;
    if (typeof source.id === 'string') {
      id = source.id.trim();
    } else if (typeof source.id === 'number' && Number.isFinite(source.id)) {
      id = String(source.id);
    }
    if (!id || seenIds.has(id)) {
      do {
        id = makeId();
      } while (seenIds.has(id));
      needsRepair = true;
      needsSafetyCopy = true;
    }
    if (id !== source.id) {
      needsRepair = true;
    }
    seenIds.add(id);

    const title = normalizeStoredText(source.title, RECOVERED_TITLE);
    if (title !== source.title) {
      needsRepair = true;
      needsSafetyCopy = true;
    }

    const content = normalizeStoredText(source.content, RECOVERED_CONTENT);
    if (content !== source.content) {
      needsRepair = true;
      needsSafetyCopy = true;
    }

    const tags = normalizeStoredTags(source.tags);
    if (!Array.isArray(source.tags) || JSON.stringify(tags) !== JSON.stringify(source.tags)) {
      needsRepair = true;
      needsSafetyCopy = true;
    }

    const pinned = typeof source.pinned === 'boolean' ? source.pinned : false;
    if (typeof source.pinned !== 'boolean') {
      needsRepair = true;
    }
    const lastUsedAt = normalizeStoredLastUsedAt(source.lastUsedAt);
    if (source.lastUsedAt !== null && source.lastUsedAt !== lastUsedAt) {
      needsRepair = true;
    }

    let createdAt = source.createdAt;
    let updatedAt = source.updatedAt;
    if (typeof createdAt !== 'string' || !createdAt.trim()) {
      createdAt = now;
      needsRepair = true;
    }
    if (typeof updatedAt !== 'string' || !updatedAt.trim()) {
      updatedAt = createdAt;
      needsRepair = true;
    }

    return {
      prompt: {
        id: id,
        title: title,
        tags: tags,
        content: content,
        createdAt: createdAt,
        updatedAt: updatedAt,
        pinned: pinned,
        lastUsedAt: lastUsedAt
      },
      needsRepair: needsRepair,
      needsSafetyCopy: needsSafetyCopy
    };
  }

  function loadPrompts() {
    let raw;

    try {
      raw = window.localStorage.getItem(STORAGE_KEY);
    } catch (error) {
      return {
        prompts: createSeeds(),
        warning: '无法读取浏览器本地存储，刷新后数据可能不会保留。'
      };
    }

    if (raw === null) {
      const seeds = createSeeds();
      return {
        prompts: seeds,
        warning: persistPrompts(seeds)
          ? null
          : '无法写入浏览器本地存储，刷新后数据可能不会保留。'
      };
    }

    try {
      const data = JSON.parse(raw);
      const isCurrentVersion = data !== null && typeof data === 'object' && data.version === DATA_VERSION;
      const isUnversioned = data !== null && typeof data === 'object' && data.version === undefined;
      if ((!isCurrentVersion && !isUnversioned) || !Array.isArray(data.prompts)) {
        throw new Error('Unexpected data format');
      }

      const seenIds = new Set();
      const now = new Date().toISOString();
      let needsMigration = !isCurrentVersion;
      let needsSafetyCopy = false;
      const prompts = data.prompts.map(function (rawPrompt) {
        const normalized = normalizeStoredPrompt(rawPrompt, seenIds, now);
        if (normalized.needsRepair) {
          needsMigration = true;
        }
        if (normalized.needsSafetyCopy) {
          needsSafetyCopy = true;
        }
        return normalized.prompt;
      });

      if (needsMigration) {
        if (needsSafetyCopy) {
          // 写回归一化结果前留一份原文，极端情况下仍可手动找回未识别的数据。
          try {
            window.localStorage.setItem(STORAGE_KEY + ':before-repair:' + Date.now(), raw);
          } catch (backupError) {
            // 空间不足时不阻断无损补齐；主存储写回失败会在下面给出提示。
          }
        }
        const migrated = persistPrompts(prompts);
        return {
          prompts: prompts,
          warning: migrated
            ? null
            : '收藏中的旧字段已自动补齐，但无法写回浏览器本地存储，刷新后可能不会保留。'
        };
      }

      return { prompts: prompts, warning: null };
    } catch (error) {
      // 不直接丢弃读不懂的数据：先留一份原文，再载入示例。
      try {
        window.localStorage.setItem(STORAGE_KEY + ':unreadable:' + Date.now(), raw);
      } catch (backupError) {
        // 存储空间不足时无法备份原文，但页面仍然可以继续使用。
      }
      return {
        prompts: createSeeds(),
        warning: '本地数据无法读取，已保留原数据并载入示例。'
      };
    }
  }

  function persistPrompts(prompts) {
    try {
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ version: DATA_VERSION, prompts: prompts })
      );
      return true;
    } catch (error) {
      return false;
    }
  }

  function normalizeStoredLastUsedAt(value) {
    if (typeof value !== 'string' || !value.trim()) {
      return null;
    }
    const time = Date.parse(value);
    return Number.isNaN(time) ? null : new Date(time).toISOString();
  }

  function bindEvents() {
    dom.addPrompt.addEventListener('click', function () {
      openEditor(null);
    });

    dom.exportButton.addEventListener('click', exportBackup);

    dom.importButton.addEventListener('click', function () {
      dom.importFile.click();
    });

    dom.importFile.addEventListener('change', handleImportFileSelection);
    dom.closeImportDialog.addEventListener('click', closeImportDialog);
    dom.importCancel.addEventListener('click', closeImportDialog);
    dom.importConfirm.addEventListener('click', confirmImport);
    dom.importModeMerge.addEventListener('change', refreshImportDialog);
    dom.importModeOverwrite.addEventListener('change', refreshImportDialog);

    dom.importDialog.addEventListener('close', function () {
      state.pendingImport = null;
      hideImportError();
      syncModalClass();
    });

    dom.importDialog.addEventListener('click', function (event) {
      if (event.target === dom.importDialog) {
        closeImportDialog();
      }
    });

    dom.searchInput.addEventListener('compositionstart', function () {
      isComposingQuery = true;
    });

    dom.searchInput.addEventListener('compositionend', function () {
      isComposingQuery = false;
      state.query = dom.searchInput.value;
      renderList();
    });

    dom.searchInput.addEventListener('input', function () {
      if (isComposingQuery) {
        return;
      }
      state.query = dom.searchInput.value;
      renderList();
    });

    dom.searchForm.addEventListener('submit', function (event) {
      event.preventDefault();
      state.query = dom.searchInput.value;
      renderList();
      if (window.matchMedia('(max-width: 760px)').matches) {
        dom.searchInput.blur();
      }
    });

    dom.clearSearch.addEventListener('click', function () {
      isComposingQuery = false;
      state.query = '';
      dom.searchInput.value = '';
      renderList();
      dom.searchInput.focus({ preventScroll: true });
    });

    dom.clearFilters.addEventListener('click', clearAllFilters);

    dom.tagFilter.addEventListener('click', function (event) {
      const target = event.target instanceof Element
        ? event.target.closest('button[data-tag-action]')
        : null;
      if (!target) {
        return;
      }

      if (target.dataset.tagAction === 'toggle') {
        state.tagsExpanded = !state.tagsExpanded;
        renderAll({ action: 'toggle' });
        return;
      }

      if (target.dataset.tagAction === 'all') {
        state.activeTag = null;
        renderAll({ action: 'all' });
        return;
      }

      if (target.dataset.tagAction === 'tag') {
        const tag = target.dataset.tagName || '';
        state.activeTag = tag || null;
        renderAll({ action: 'tag', name: tag });
      }
    });

    dom.promptList.addEventListener('click', handleListClick);

    dom.closeDialog.addEventListener('click', closeEditor);
    dom.cancelDialog.addEventListener('click', closeEditor);
    dom.promptForm.addEventListener('submit', handleFormSubmit);

    dom.promptDialog.addEventListener('close', function () {
      state.editingId = null;
      clearFormErrors();
      syncModalClass();
    });

    dom.promptDialog.addEventListener('click', function (event) {
      // 编辑弹窗故意不响应遮罩点击，避免写到一半误触而丢失内容。
      if (event.target === dom.promptDialog) {
        event.stopPropagation();
      }
    });

    dom.promptTitle.addEventListener('input', function () {
      clearFieldError(dom.promptTitle, dom.titleError);
      hideFormError();
    });

    dom.promptTags.addEventListener('input', function () {
      clearFieldError(dom.promptTags, dom.tagsError);
      hideFormError();
    });

    dom.promptContent.addEventListener('input', function () {
      clearFieldError(dom.promptContent, dom.contentError);
      hideFormError();
      updateContentCount();
    });

    dom.deleteCancel.addEventListener('click', function () {
      dom.deleteDialog.close();
    });

    dom.deleteConfirm.addEventListener('click', confirmDelete);

    dom.deleteDialog.addEventListener('close', function () {
      state.deletingId = null;
      syncModalClass();
    });

    dom.deleteDialog.addEventListener('click', function (event) {
      if (event.target === dom.deleteDialog) {
        dom.deleteDialog.close();
      }
    });
  }

  function collectTags(prompts) {
    const counts = new Map();
    prompts.forEach(function (prompt) {
      prompt.tags.forEach(function (tag) {
        counts.set(tag, (counts.get(tag) || 0) + 1);
      });
    });
    return Array.from(counts, function (entry, index) {
      return { name: entry[0], count: entry[1], originalIndex: index };
    })
      .sort(function (a, b) {
        return b.count - a.count || a.originalIndex - b.originalIndex;
      })
      .map(function (tag) {
        return { name: tag.name, count: tag.count };
      });
  }

  function renderAll(focusTag) {
    const tags = collectTags(state.prompts);
    if (
      state.activeTag !== null &&
      !tags.some(function (tag) {
        return tag.name === state.activeTag;
      })
    ) {
      state.activeTag = null;
    }

    renderTags(tags, focusTag);
    renderList();
  }

  function renderTags(tags, focusTag) {
    dom.tagFilter.replaceChildren();

    const allButton = createTagButton('全部', state.prompts.length, state.activeTag === null);
    allButton.dataset.tagAction = 'all';
    allButton.setAttribute('aria-label', '全部标签，' + state.prompts.length + ' 条提示词');
    dom.tagFilter.appendChild(allButton);

    const hasToggle = tags.length > COLLAPSED_TAG_COUNT;
    const collapsed = hasToggle && !state.tagsExpanded;
    dom.tagFilter.classList.toggle('tag-filter--collapsed', collapsed);

    let visibleTags = tags;
    if (collapsed) {
      const selectedIndex =
        state.activeTag === null
          ? -1
          : tags.findIndex(function (tag) {
              return tag.name === state.activeTag;
            });
      if (selectedIndex >= COLLAPSED_TAG_COUNT) {
        // 已选标签不在前 8 个时放到「全部」后面，占一个可见名额。
        visibleTags = [tags[selectedIndex]].concat(tags.slice(0, COLLAPSED_TAG_COUNT - 1));
      } else {
        visibleTags = tags.slice(0, COLLAPSED_TAG_COUNT);
      }
    }

    visibleTags.forEach(function (tag) {
      const button = createTagButton(tag.name, tag.count, state.activeTag === tag.name);
      button.dataset.tagAction = 'tag';
      button.dataset.tagName = tag.name;
      button.setAttribute('aria-label', '标签“' + tag.name + '”，' + tag.count + ' 条提示词');
      dom.tagFilter.appendChild(button);
    });

    if (hasToggle) {
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'tag-button tag-toggle';
      toggle.dataset.tagAction = 'toggle';
      toggle.setAttribute('aria-expanded', String(state.tagsExpanded));
      toggle.textContent = state.tagsExpanded
        ? '收起标签 ▴'
        : '展开其余 ' + (tags.length - visibleTags.length) + ' 个标签 ▾';
      dom.tagFilter.appendChild(toggle);
    }

    if (!focusTag) {
      return;
    }

    const buttons = Array.from(dom.tagFilter.querySelectorAll('button'));
    const target = buttons.find(function (button) {
      if (focusTag.action === 'all') {
        return button.dataset.tagAction === 'all';
      }
      if (focusTag.action === 'toggle') {
        return button.dataset.tagAction === 'toggle';
      }
      return button.dataset.tagAction === 'tag' && button.dataset.tagName === focusTag.name;
    });

    if (target) {
      target.focus({ preventScroll: true });
    }

    if (focusTag.action === 'toggle' && !state.tagsExpanded) {
      // 收起后标签区会变矮；把它带回视口，确保已选标签和收起按钮都看得见。
      dom.tagFilter.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  function createTagButton(name, count, pressed) {
    const button = dom.tagTemplate.content.firstElementChild.cloneNode(true);
    button.querySelector('.tag-label').textContent = name;
    button.querySelector('.tag-count').textContent = String(count);
    button.setAttribute('aria-pressed', String(pressed));
    return button;
  }

  function getSearchTokens(query) {
    return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  }

  function getLastUsedTime(prompt) {
    return typeof prompt.lastUsedAt === 'string' ? Date.parse(prompt.lastUsedAt) : NaN;
  }

  function sortPromptsForDisplay(prompts) {
    return prompts
      .map(function (prompt, index) {
        return { prompt: prompt, index: index };
      })
      .sort(function (a, b) {
        const aPinned = a.prompt.pinned === true;
        const bPinned = b.prompt.pinned === true;
        if (aPinned !== bPinned) {
          return aPinned ? -1 : 1;
        }
        // 置顶组内部保持原有相对顺序。
        if (aPinned) {
          return a.index - b.index;
        }

        const aUsed = getLastUsedTime(a.prompt);
        const bUsed = getLastUsedTime(b.prompt);
        const aHasUsed = Number.isFinite(aUsed);
        const bHasUsed = Number.isFinite(bUsed);
        if (aHasUsed && bHasUsed) {
          if (aUsed !== bUsed) {
            return bUsed - aUsed;
          }
        } else if (aHasUsed !== bHasUsed) {
          return aHasUsed ? -1 : 1;
        }
        // 都没用过，或使用时间相同：保持原有相对顺序。
        return a.index - b.index;
      })
      .map(function (entry) {
        return entry.prompt;
      });
  }

  function getFilteredPrompts(tokens) {
    const filtered = state.prompts.filter(function (prompt) {
      if (state.activeTag !== null && !prompt.tags.includes(state.activeTag)) {
        return false;
      }
      if (tokens.length === 0) {
        return true;
      }
      const haystack = (prompt.title + '\n' + prompt.tags.join(' ') + '\n' + prompt.content)
        .toLowerCase();
      return tokens.every(function (token) {
        return haystack.includes(token);
      });
    });
    return sortPromptsForDisplay(filtered);
  }

  function renderList() {
    const tokens = getSearchTokens(state.query);
    const hasQuery = tokens.length > 0;
    const hasFilter = hasQuery || state.activeTag !== null;
    const filtered = getFilteredPrompts(tokens);

    dom.clearSearch.hidden = state.query.length === 0;
    dom.clearFilters.hidden = !hasFilter;

    if (!hasFilter) {
      dom.listHeading.textContent = '全部提示词';
      dom.resultsSummary.textContent = '共 ' + state.prompts.length + ' 条提示词';
    } else if (state.activeTag !== null && !hasQuery) {
      dom.listHeading.textContent = '标签：' + state.activeTag;
      dom.resultsSummary.textContent = '共 ' + filtered.length + ' 条提示词';
    } else if (state.activeTag === null) {
      dom.listHeading.textContent = '搜索结果';
      dom.resultsSummary.textContent = '找到 ' + filtered.length + ' 条提示词';
    } else {
      dom.listHeading.textContent = '筛选结果';
      dom.resultsSummary.textContent = '找到 ' + filtered.length + ' 条提示词';
    }

    dom.promptList.replaceChildren();

    if (state.prompts.length === 0) {
      appendEmptyState({
        icon: 'book-open',
        title: '还没有提示词',
        description: '新增一条，把学习中攒下的好模板收进来。',
        buttonLabel: '新增提示词',
        buttonIcon: 'plus',
        action: 'add',
        primary: true
      });
      return;
    }

    if (filtered.length === 0) {
      appendEmptyState({
        icon: 'search',
        title: '没有找到匹配的提示词',
        description: '换个关键词，或清除当前筛选后再试试。',
        buttonLabel: '清除筛选',
        buttonIcon: 'rotate-ccw',
        action: 'clear',
        primary: false
      });
      return;
    }

    const fragment = document.createDocumentFragment();
    filtered.forEach(function (prompt, index) {
      fragment.appendChild(buildCard(prompt, index));
    });
    dom.promptList.appendChild(fragment);
  }

  function appendEmptyState(options) {
    const wrapper = document.createElement('div');
    wrapper.className = 'empty-state';

    const iconWrap = document.createElement('div');
    iconWrap.className = 'empty-icon';
    iconWrap.setAttribute('aria-hidden', 'true');
    iconWrap.appendChild(createIcon(options.icon));

    const title = document.createElement('h3');
    title.textContent = options.title;

    const description = document.createElement('p');
    description.textContent = options.description;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn ' + (options.primary ? 'btn-primary' : 'btn-secondary');
    button.dataset.emptyAction = options.action;
    button.appendChild(createIcon(options.buttonIcon));
    button.appendChild(document.createTextNode(options.buttonLabel));

    wrapper.append(iconWrap, title, description, button);
    dom.promptList.appendChild(wrapper);
  }

  function createIcon(name) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#icon-' + name);
    svg.appendChild(use);
    return svg;
  }

  function buildCard(prompt, index) {
    const fragment = dom.cardTemplate.content.cloneNode(true);
    const card = fragment.querySelector('.prompt-card');
    const titleId = 'prompt-title-' + index;
    const bodyId = 'prompt-body-' + index;
    const charCount = formatCharCount(prompt.content);

    card.dataset.id = prompt.id;
    card.setAttribute('aria-labelledby', titleId);

    const title = card.querySelector('.card-title');
    title.id = titleId;
    title.textContent = prompt.title;

    const pinned = prompt.pinned === true;
    card.querySelector('.pinned-badge').hidden = !pinned;
    const pinButton = card.querySelector('[data-action="pin"]');
    pinButton.setAttribute('aria-pressed', String(pinned));
    pinButton.setAttribute('aria-label', (pinned ? '取消置顶「' : '置顶「') + prompt.title + '」');
    pinButton.querySelector('.pin-label').textContent = pinned ? '取消置顶' : '置顶';

    const tags = card.querySelector('.card-tags');
    prompt.tags.forEach(function (tag) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'tag-pill';
      button.dataset.tag = tag;
      button.textContent = tag;
      button.setAttribute('aria-label', '按标签“' + tag + '”筛选');
      tags.appendChild(button);
    });

    const copyButton = card.querySelector('[data-action="copy"]');
    copyButton.setAttribute('aria-label', '复制「' + prompt.title + '」的正文');

    const editButton = card.querySelector('[data-action="edit"]');
    editButton.setAttribute('aria-label', '编辑「' + prompt.title + '」');

    const deleteButton = card.querySelector('[data-action="delete"]');
    deleteButton.setAttribute('aria-label', '删除「' + prompt.title + '」');

    const body = card.querySelector('.card-body');
    body.id = bodyId;
    body.querySelector('.card-content').textContent = prompt.content;

    const toggle = card.querySelector('[data-action="toggle"]');
    toggle.setAttribute('aria-controls', bodyId);

    card.querySelector('.card-count').textContent = charCount + ' 字';
    applyExpandedState(card, prompt);

    return fragment;
  }

  function applyExpandedState(card, prompt) {
    const expanded = state.expandedIds.has(prompt.id);
    const body = card.querySelector('.card-body');
    const toggle = card.querySelector('[data-action="toggle"]');
    body.hidden = !expanded;
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.setAttribute('aria-label', (expanded ? '收起' : '展开') + '「' + prompt.title + '」的正文');
    toggle.querySelector('.toggle-label').textContent = expanded ? '收起正文' : '展开正文';
  }

  function handleListClick(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) {
      return;
    }

    const emptyButton = target.closest('[data-empty-action]');
    if (emptyButton) {
      if (emptyButton.dataset.emptyAction === 'add') {
        openEditor(null);
      } else {
        clearAllFilters();
      }
      return;
    }

    const tagButton = target.closest('.tag-pill');
    if (tagButton) {
      const tag = tagButton.dataset.tag || '';
      if (tag) {
        state.activeTag = tag;
        renderAll({ action: 'tag', name: tag });
      }
      return;
    }

    const button = target.closest('button[data-action]');
    if (!button) {
      return;
    }

    const card = button.closest('.prompt-card');
    if (!card) {
      return;
    }

    const prompt = state.prompts.find(function (item) {
      return item.id === card.dataset.id;
    });
    if (!prompt) {
      return;
    }

    switch (button.dataset.action) {
      case 'pin':
        togglePinned(prompt);
        break;
      case 'copy':
        copyPrompt(prompt, button);
        break;
      case 'edit':
        openEditor(prompt.id);
        break;
      case 'delete':
        openDeleteDialog(prompt);
        break;
      case 'toggle':
        toggleExpanded(prompt, card);
        break;
      default:
        break;
    }
  }

  function toggleExpanded(prompt, card) {
    if (state.expandedIds.has(prompt.id)) {
      state.expandedIds.delete(prompt.id);
    } else {
      state.expandedIds.add(prompt.id);
    }
    applyExpandedState(card, prompt);
  }

  function togglePinned(prompt) {
    const pinned = !prompt.pinned;
    const nextPrompts = state.prompts.map(function (item) {
      return item.id === prompt.id ? Object.assign({}, item, { pinned: pinned }) : item;
    });

    if (!persistPrompts(nextPrompts)) {
      showToast('置顶失败：浏览器本地存储不可用，请稍后重试。', 'error', 4000);
      return;
    }

    state.prompts = nextPrompts;
    renderList();
    focusCardAction(prompt.id, 'pin');
    showToast(pinned ? '已置顶' : '已取消置顶');
  }

  function clearAllFilters() {
    isComposingQuery = false;
    state.query = '';
    state.activeTag = null;
    dom.searchInput.value = '';
    renderAll();
    dom.listHeading.focus({ preventScroll: true });
  }

  function openEditor(id) {
    if (dom.promptDialog.open) {
      return;
    }

    const prompt = id === null
      ? null
      : state.prompts.find(function (item) {
          return item.id === id;
        });

    if (id !== null && !prompt) {
      showToast('没有找到要编辑的提示词。', 'error');
      return;
    }

    state.editingId = prompt ? prompt.id : null;
    dom.promptForm.reset();
    clearFormErrors();

    dom.dialogTitle.textContent = prompt ? '编辑提示词' : '新增提示词';
    dom.savePrompt.textContent = prompt ? '保存修改' : '保存提示词';

    if (prompt) {
      dom.promptTitle.value = prompt.title;
      dom.promptTags.value = prompt.tags.join('，');
      dom.promptContent.value = prompt.content;
    }
    updateContentCount();

    dom.promptDialog.showModal();
    document.documentElement.classList.add('modal-open');
    dom.promptTitle.focus({ preventScroll: true });
    if (prompt) {
      const end = dom.promptTitle.value.length;
      dom.promptTitle.setSelectionRange(end, end);
    }
  }

  function closeEditor() {
    if (dom.promptDialog.open) {
      dom.promptDialog.close();
    }
  }

  function handleFormSubmit(event) {
    event.preventDefault();
    clearFormErrors();

    const title = dom.promptTitle.value.trim();
    const rawTags = dom.promptTags.value;
    const content = dom.promptContent.value.replace(/\r\n/g, '\n').trim();
    let firstInvalid = null;
    let tags = null;

    function markInvalid(input, errorElement, message) {
      input.setAttribute('aria-invalid', 'true');
      errorElement.textContent = message;
      errorElement.hidden = false;
      if (!firstInvalid) {
        firstInvalid = input;
      }
    }

    if (!title) {
      markInvalid(dom.promptTitle, dom.titleError, '请填写标题。');
    } else if (Array.from(title).length > MAX_TITLE_LENGTH) {
      markInvalid(
        dom.promptTitle,
        dom.titleError,
        '标题最多 ' + MAX_TITLE_LENGTH + ' 个字符。'
      );
    }

    if (!rawTags.trim()) {
      markInvalid(dom.promptTags, dom.tagsError, '请至少填写一个标签。');
    } else {
      const parsed = parseTags(rawTags);
      if (parsed.error) {
        markInvalid(dom.promptTags, dom.tagsError, parsed.error);
      } else {
        tags = parsed.tags;
      }
    }

    if (!content) {
      markInvalid(dom.promptContent, dom.contentError, '请填写正文。');
    }

    if (firstInvalid) {
      firstInvalid.focus({ preventScroll: true });
      dom.promptDialog.scrollTop = 0;
      return;
    }

    const now = new Date().toISOString();
    const wasEditing = state.editingId !== null;
    let nextPrompts;
    let savedPrompt;

    if (wasEditing) {
      const existing = state.prompts.find(function (prompt) {
        return prompt.id === state.editingId;
      });
      if (!existing) {
        showFormError('要编辑的提示词已不存在，请关闭窗口后重试。');
        return;
      }
      savedPrompt = {
        id: existing.id,
        title: title,
        tags: tags,
        content: content,
        createdAt: existing.createdAt,
        updatedAt: now,
        pinned: existing.pinned === true,
        lastUsedAt: existing.lastUsedAt || null
      };
      nextPrompts = state.prompts.map(function (prompt) {
        return prompt.id === existing.id ? savedPrompt : prompt;
      });
    } else {
      let id;
      do {
        id = makeId();
      } while (
        state.prompts.some(function (prompt) {
          return prompt.id === id;
        })
      );
      savedPrompt = {
        id: id,
        title: title,
        tags: tags,
        content: content,
        createdAt: now,
        updatedAt: now,
        pinned: false,
        lastUsedAt: null
      };
      nextPrompts = [savedPrompt].concat(state.prompts);
    }

    if (!persistPrompts(nextPrompts)) {
      showFormError('保存失败：浏览器本地存储不可用或空间不足。请先导出备份，再清理空间后重试。');
      return;
    }

    state.prompts = nextPrompts;
    if (!wasEditing) {
      isComposingQuery = false;
      state.query = '';
      dom.searchInput.value = '';
    }

    dom.promptDialog.close();
    renderAll();
    let savedMessage = '已保存修改';
    if (!wasEditing) {
      const hasPinned = nextPrompts.some(function (prompt) {
        return prompt.pinned === true;
      });
      savedMessage = hasPinned ? '已保存，新提示词已加入收藏' : '已保存，新提示词已放在最前面';
    }
    showToast(savedMessage);
    focusCard(savedPrompt.id);
  }

  function parseTags(raw) {
    const parts = raw
      .split(/[,，、;；\n]+/)
      .map(function (part) {
        return part.trim().replace(/^[#＃]+/, '').trim();
      })
      .filter(Boolean);

    if (parts.length === 0) {
      return { tags: null, error: '请至少填写一个标签。' };
    }

    const unique = [];
    const seen = new Set();
    let error = null;

    parts.forEach(function (tag) {
      if (error) {
        return;
      }
      if (Array.from(tag).length > MAX_TAG_LENGTH) {
        error = '标签“' + shorten(tag, 12) + '”太长了，每个标签最多 ' + MAX_TAG_LENGTH + ' 个字符。';
        return;
      }
      const key = tag.toLocaleLowerCase('zh-CN');
      if (!seen.has(key)) {
        seen.add(key);
        unique.push(tag);
      }
    });

    if (error) {
      return { tags: null, error: error };
    }
    if (unique.length > MAX_TAGS) {
      return { tags: null, error: '最多添加 ' + MAX_TAGS + ' 个标签。' };
    }
    return { tags: unique, error: null };
  }

  function shorten(value, length) {
    const chars = Array.from(value);
    return chars.length > length ? chars.slice(0, length).join('') + '…' : value;
  }

  function makeId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'p-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  function updateContentCount() {
    dom.contentCount.textContent = formatCharCount(dom.promptContent.value) + ' 字';
  }

  function formatCharCount(value) {
    return Array.from(value).length.toLocaleString('zh-CN');
  }

  function clearFieldError(input, errorElement) {
    input.removeAttribute('aria-invalid');
    errorElement.textContent = '';
    errorElement.hidden = true;
  }

  function clearFormErrors() {
    clearFieldError(dom.promptTitle, dom.titleError);
    clearFieldError(dom.promptTags, dom.tagsError);
    clearFieldError(dom.promptContent, dom.contentError);
    hideFormError();
  }

  function showFormError(message) {
    dom.formError.textContent = message;
    dom.formError.hidden = false;
  }

  function hideFormError() {
    dom.formError.textContent = '';
    dom.formError.hidden = true;
  }

  function findCard(id) {
    const card = Array.from(dom.promptList.querySelectorAll('.prompt-card')).find(function (item) {
      return item.dataset.id === id;
    });
    return card || null;
  }

  function focusCard(id) {
    const card = findCard(id);
    if (card) {
      card.focus({ preventScroll: true });
    } else {
      dom.listHeading.focus({ preventScroll: true });
    }
  }

  function focusCardAction(id, action) {
    const card = findCard(id);
    const button = card ? card.querySelector('[data-action="' + action + '"]') : null;
    if (button) {
      button.focus({ preventScroll: true });
    } else {
      dom.listHeading.focus({ preventScroll: true });
    }
  }

  function openDeleteDialog(prompt) {
    if (dom.deleteDialog.open) {
      return;
    }
    state.deletingId = prompt.id;
    dom.deletePromptTitle.textContent = prompt.title;
    dom.deleteDialog.showModal();
    document.documentElement.classList.add('modal-open');
    dom.deleteCancel.focus({ preventScroll: true });
  }

  function confirmDelete() {
    const id = state.deletingId;
    if (id === null) {
      return;
    }

    const nextPrompts = state.prompts.filter(function (prompt) {
      return prompt.id !== id;
    });

    if (!persistPrompts(nextPrompts)) {
      showToast('删除失败：浏览器本地存储不可用，请稍后重试。', 'error', 4000);
      return;
    }

    state.prompts = nextPrompts;
    state.expandedIds.delete(id);
    state.deletingId = null;

    if (
      state.activeTag !== null &&
      !collectTags(nextPrompts).some(function (tag) {
        return tag.name === state.activeTag;
      })
    ) {
      state.activeTag = null;
    }

    dom.deleteDialog.close();
    renderAll();
    showToast('已删除');
    dom.listHeading.focus({ preventScroll: true });
  }

  function syncModalClass() {
    document.documentElement.classList.toggle(
      'modal-open',
      dom.promptDialog.open || dom.deleteDialog.open || dom.importDialog.open
    );
  }

  function exportBackup() {
    try {
      const now = new Date();
      const backup = {
        app: '提示词收藏夹',
        version: DATA_VERSION,
        exportedAt: now.toISOString(),
        prompts: state.prompts.map(function (prompt) {
          return {
            id: prompt.id,
            title: prompt.title,
            tags: prompt.tags.slice(),
            content: prompt.content,
            createdAt: prompt.createdAt,
            updatedAt: prompt.updatedAt,
            pinned: prompt.pinned === true,
            lastUsedAt: normalizeStoredLastUsedAt(prompt.lastUsedAt)
          };
        })
      };

      const blob = new Blob([JSON.stringify(backup, null, 2) + '\n'], {
        type: 'application/json;charset=utf-8'
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = '提示词收藏夹-备份-' + formatFileStamp(now) + '.json';
      link.hidden = true;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(function () {
        URL.revokeObjectURL(url);
      }, 1500);

      const count = state.prompts.length;
      showToast(count === 0 ? '已导出备份（当前没有提示词）' : '已导出全部 ' + count + ' 条提示词');
    } catch (error) {
      showToast('导出失败，请检查浏览器的下载设置后重试。', 'error', 4000);
    }
  }

  async function handleImportFileSelection() {
    const file = dom.importFile.files && dom.importFile.files[0];
    // 清空后再次选择同一个文件也会触发 change。
    dom.importFile.value = '';
    if (!file) {
      return;
    }

    const token = ++importReadToken;
    if (file.size > MAX_BACKUP_BYTES) {
      showToast('备份文件不能超过 10 MB，请确认选择了正确的文件。', 'error', 5000);
      return;
    }

    let text;
    try {
      text = await file.text();
    } catch (error) {
      if (token === importReadToken) {
        showToast('无法读取这个文件，请重新选择备份。', 'error', 4500);
      }
      return;
    }
    if (token !== importReadToken) {
      return;
    }

    let raw;
    try {
      raw = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (error) {
      showToast('无法导入：文件不是有效的 JSON，未导入任何内容。', 'error', 5200);
      return;
    }

    let backup;
    try {
      backup = validateBackupFile(raw);
    } catch (error) {
      showToast(error.message || '备份文件格式有误，未导入任何内容。', 'error', 5600);
      return;
    }

    openImportDialog(file.name, backup);
  }

  function validateBackupFile(data) {
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('这不是有效的提示词备份文件，未导入任何内容。');
    }
    if (data.app !== '提示词收藏夹') {
      throw new Error('这不是「提示词收藏夹」导出的备份文件，未导入任何内容。');
    }
    if (data.version !== DATA_VERSION) {
      throw new Error('不支持这个备份文件的版本，未导入任何内容。');
    }
    if (!Array.isArray(data.prompts)) {
      throw new Error('备份文件缺少提示词列表，未导入任何内容。');
    }

    const now = new Date().toISOString();
    const seenIds = new Set();
    const prompts = data.prompts.map(function (item, index) {
      const label = '备份中的第 ' + (index + 1) + ' 条提示词';
      if (item === null || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error(label + '格式有误，未导入任何内容。');
      }
      if (typeof item.id !== 'string' || !item.id.trim()) {
        throw new Error(label + '缺少有效 ID，未导入任何内容。');
      }
      const id = item.id.trim();
      if (seenIds.has(id)) {
        throw new Error('备份文件中有重复的提示词 ID，未导入任何内容。');
      }
      seenIds.add(id);

      if (typeof item.title !== 'string' || !item.title.trim()) {
        throw new Error(label + '缺少标题，未导入任何内容。');
      }
      const title = item.title.trim();
      if (Array.from(title).length > MAX_TITLE_LENGTH) {
        throw new Error(label + '的标题超过 ' + MAX_TITLE_LENGTH + ' 个字符，未导入任何内容。');
      }
      if (typeof item.content !== 'string' || !item.content.trim()) {
        throw new Error(label + '缺少正文，未导入任何内容。');
      }
      if (!Array.isArray(item.tags) || item.tags.length === 0) {
        throw new Error(label + '缺少标签，未导入任何内容。');
      }

      const seenTags = new Set();
      const tags = [];
      item.tags.forEach(function (tag) {
        if (typeof tag !== 'string' || !tag.trim()) {
          throw new Error(label + '包含无效标签，未导入任何内容。');
        }
        const normalized = tag.trim().replace(/^[#＃]+/, '').trim();
        if (!normalized) {
          throw new Error(label + '包含无效标签，未导入任何内容。');
        }
        if (Array.from(normalized).length > MAX_TAG_LENGTH) {
          throw new Error(label + '的标签超过 ' + MAX_TAG_LENGTH + ' 个字符，未导入任何内容。');
        }
        const key = normalized.toLocaleLowerCase('zh-CN');
        if (!seenTags.has(key)) {
          seenTags.add(key);
          tags.push(normalized);
        }
      });
      if (tags.length > MAX_TAGS) {
        throw new Error(label + '的标签超过 ' + MAX_TAGS + ' 个，未导入任何内容。');
      }

      const createdAt = normalizeBackupDate(item.createdAt, now);
      return {
        id: id,
        title: title,
        tags: tags,
        content: item.content,
        createdAt: createdAt,
        updatedAt: normalizeBackupDate(item.updatedAt, createdAt),
        // 旧版备份没有这两个字段时按“未置顶、未使用”恢复。
        pinned: item.pinned === true,
        lastUsedAt: normalizeStoredLastUsedAt(item.lastUsedAt)
      };
    });

    return {
      prompts: prompts,
      exportedAt: normalizeBackupDate(data.exportedAt, null)
    };
  }

  function normalizeBackupDate(value, fallback) {
    if (typeof value !== 'string') {
      return fallback;
    }
    const time = Date.parse(value);
    return Number.isNaN(time) ? fallback : new Date(time).toISOString();
  }

  function formatImportDate(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return '';
    }
    function pad(number) {
      return String(number).padStart(2, '0');
    }
    return (
      date.getFullYear() +
      '-' +
      pad(date.getMonth() + 1) +
      '-' +
      pad(date.getDate()) +
      ' ' +
      pad(date.getHours()) +
      ':' +
      pad(date.getMinutes())
    );
  }

  function openImportDialog(fileName, backup) {
    if (dom.importDialog.open) {
      return;
    }

    state.pendingImport = {
      fileName: fileName || '已选择的备份文件',
      prompts: backup.prompts,
      exportedAt: backup.exportedAt
    };
    dom.importModeMerge.checked = true;
    dom.importModeOverwrite.checked = false;
    hideImportError();
    dom.importFileName.textContent = state.pendingImport.fileName;

    let meta = '共 ' + backup.prompts.length + ' 条提示词';
    if (backup.exportedAt) {
      meta += ' · 导出于 ' + formatImportDate(backup.exportedAt);
    }
    dom.importFileMeta.textContent = meta;

    refreshImportDialog();
    dom.importDialog.showModal();
    document.documentElement.classList.add('modal-open');
    dom.importModeMerge.focus({ preventScroll: true });
  }

  function closeImportDialog() {
    if (dom.importDialog.open) {
      dom.importDialog.close();
    }
  }

  function refreshImportDialog() {
    const pending = state.pendingImport;
    if (!pending) {
      return;
    }

    const backupCount = pending.prompts.length;
    const currentCount = state.prompts.length;
    const merging = dom.importModeMerge.checked;
    const existingIds = new Set(
      state.prompts.map(function (prompt) {
        return prompt.id;
      })
    );
    const newCount = pending.prompts.filter(function (prompt) {
      return !existingIds.has(prompt.id);
    }).length;
    const duplicateCount = backupCount - newCount;
    let impact;
    let label;

    if (merging) {
      if (newCount === 0) {
        impact = duplicateCount > 0
          ? '当前收藏已经包含这份备份中的全部条目。合并不会改动任何内容；如需用备份替换现有内容，请选择「覆盖导入」。'
          : '这份备份里没有提示词，合并不会改动任何内容。';
        label = '没有可合并的新提示词';
      } else {
        impact = '保留当前的 ' + currentCount + ' 条，从备份中加入 ' + newCount + ' 条';
        if (duplicateCount > 0) {
          impact += '；另有 ' + duplicateCount + ' 条已经存在，会保留现有版本';
        }
        impact += '。';
        label = '合并并导入 ' + newCount + ' 条';
      }
    } else if (backupCount === 0) {
      impact = currentCount === 0
        ? '当前收藏和这份备份都是空的，覆盖后仍为空。'
        : '将清空当前的 ' + currentCount + ' 条提示词，覆盖后收藏为空。此操作无法撤销。';
      label = currentCount === 0 ? '覆盖导入（仍为空）' : '覆盖后清空全部提示词';
    } else {
      impact = '将清空当前的 ' + currentCount + ' 条提示词，改为备份中的 ' + backupCount + ' 条。此操作无法撤销。';
      label = '覆盖并导入 ' + backupCount + ' 条';
    }

    dom.importImpact.textContent = impact;
    dom.importImpact.classList.toggle('is-danger', !merging);
    dom.importImpact.dataset.mode = merging ? 'merge' : 'overwrite';
    dom.importConfirm.textContent = label;
    dom.importConfirm.classList.toggle('btn-primary', merging);
    dom.importConfirm.classList.toggle('btn-danger', !merging);
    dom.importConfirm.disabled = merging && newCount === 0;
    hideImportError();
  }

  function confirmImport() {
    const pending = state.pendingImport;
    if (!pending) {
      return;
    }

    const overwriting = dom.importModeOverwrite.checked;
    let nextPrompts;
    let addedCount = 0;

    if (overwriting) {
      nextPrompts = pending.prompts.map(copyPromptRecord);
    } else {
      const existingIds = new Set(
        state.prompts.map(function (prompt) {
          return prompt.id;
        })
      );
      const additions = pending.prompts
        .filter(function (prompt) {
          return !existingIds.has(prompt.id);
        })
        .map(copyPromptRecord);
      addedCount = additions.length;
      if (addedCount === 0) {
        refreshImportDialog();
        return;
      }
      nextPrompts = state.prompts.concat(additions);
    }

    if (!persistPrompts(nextPrompts)) {
      showImportError(
        '导入失败：浏览器本地存储不可用或空间不足。当前收藏没有改动，请先导出当前收藏，清理浏览器存储后再重试。'
      );
      return;
    }

    state.prompts = nextPrompts;
    state.query = '';
    state.expandedIds.clear();
    isComposingQuery = false;
    dom.searchInput.value = '';

    dom.importDialog.close();
    renderAll();
    if (overwriting) {
      showToast(
        nextPrompts.length === 0
          ? '已用空备份覆盖收藏，当前没有提示词'
          : '已覆盖导入 ' + nextPrompts.length + ' 条提示词'
      );
    } else {
      showToast('已合并导入 ' + addedCount + ' 条提示词');
    }
    dom.listHeading.focus({ preventScroll: true });
  }

  function copyPromptRecord(prompt) {
    return {
      id: prompt.id,
      title: prompt.title,
      tags: prompt.tags.slice(),
      content: prompt.content,
      createdAt: prompt.createdAt,
      updatedAt: prompt.updatedAt,
      pinned: prompt.pinned === true,
      lastUsedAt: prompt.lastUsedAt || null
    };
  }

  function showImportError(message) {
    dom.importError.textContent = message;
    dom.importError.hidden = false;
  }

  function hideImportError() {
    dom.importError.textContent = '';
    dom.importError.hidden = true;
  }

  function formatFileStamp(date) {
    function pad(number) {
      return String(number).padStart(2, '0');
    }
    return (
      date.getFullYear() +
      '-' +
      pad(date.getMonth() + 1) +
      '-' +
      pad(date.getDate()) +
      '_' +
      pad(date.getHours()) +
      pad(date.getMinutes())
    );
  }

  function showToast(message, tone, duration) {
    window.clearTimeout(toastTimer);
    dom.toastMessage.textContent = message;
    dom.toast.classList.toggle('toast--error', tone === 'error');
    dom.toastIconUse.setAttribute('href', tone === 'error' ? '#icon-circle-alert' : '#icon-check');
    dom.toast.hidden = false;
    toastTimer = window.setTimeout(function () {
      dom.toast.hidden = true;
    }, typeof duration === 'number' ? duration : TOAST_DEFAULT_MS);
  }

  function getNextLastUsedAt() {
    let latest = Date.now() - 1;
    state.prompts.forEach(function (item) {
      const time = getLastUsedTime(item);
      if (Number.isFinite(time) && time > latest) {
        latest = time;
      }
    });
    // 连续快速复制时也保证后一次的时间严格更新，排序不会因同一毫秒而摇摆。
    return new Date(latest + 1).toISOString();
  }

  async function copyPrompt(prompt, button) {
    let copied = false;
    try {
      copied = await copyTextToClipboard(prompt.content);
    } catch (error) {
      copied = false;
    }

    if (!copied) {
      showToast('复制失败，请展开正文后手动复制。', 'error', 3800);
      return;
    }

    const hadFocus = document.activeElement === button;
    const current = state.prompts.find(function (item) {
      return item.id === prompt.id;
    });
    let usageSaved = true;

    if (current) {
      const usedAt = getNextLastUsedAt();
      const nextPrompts = state.prompts.map(function (item) {
        return item.id === current.id ? Object.assign({}, item, { lastUsedAt: usedAt }) : item;
      });
      usageSaved = persistPrompts(nextPrompts);
      if (usageSaved) {
        state.prompts = nextPrompts;
        renderList();
        const movedCard = findCard(prompt.id);
        const movedButton = movedCard ? movedCard.querySelector('[data-action="copy"]') : null;
        if (movedButton) {
          button = movedButton;
        }
        if (hadFocus && button.isConnected) {
          button.focus({ preventScroll: true });
        }
      }
    }

    const label = button.querySelector('.btn-label');
    const use = button.querySelector('use');
    label.textContent = '已复制';
    use.setAttribute('href', '#icon-check');
    button.classList.add('is-copied');
    button.setAttribute('aria-label', '已复制「' + prompt.title + '」的正文');
    showToast(
      usageSaved ? '已复制完整正文' : '已复制完整正文，但使用时间未能保存。',
      usageSaved ? undefined : 'error',
      usageSaved ? undefined : 5000
    );

    const previousTimer = copyTimers.get(button);
    if (previousTimer) {
      window.clearTimeout(previousTimer);
    }

    const timer = window.setTimeout(function () {
      copyTimers.delete(button);
      if (!button.isConnected) {
        return;
      }
      label.textContent = '复制正文';
      use.setAttribute('href', '#icon-copy');
      button.classList.remove('is-copied');
      button.setAttribute('aria-label', '复制「' + prompt.title + '」的正文');
    }, COPY_FEEDBACK_MS);
    copyTimers.set(button, timer);
  }

  async function copyTextToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (error) {
        // 本地文件或权限受限时继续尝试兼容方式。
      }
    }
    return fallbackCopy(text);
  }

  function fallbackCopy(text) {
    const previousFocus = document.activeElement;
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.setAttribute('aria-hidden', 'true');
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '-9999px';
    textarea.style.width = '1px';
    textarea.style.height = '1px';
    textarea.style.padding = '0';
    textarea.style.border = '0';
    textarea.style.opacity = '0';
    textarea.style.fontSize = '16px';
    document.body.appendChild(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);

    let copied = false;
    try {
      copied = document.execCommand('copy');
    } catch (error) {
      copied = false;
    }
    textarea.remove();

    if (previousFocus && typeof previousFocus.focus === 'function' && previousFocus.isConnected) {
      previousFocus.focus({ preventScroll: true });
    }
    return copied;
  }
})();
