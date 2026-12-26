import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { toFileUri } from '../../sidecars/panel/backend/discovery.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..', '..');
const MAIN_MJS_PATH = path.join(REPO_ROOT, 'sidecars', 'panel', 'main.mjs');

const findBrowserExecutable = () => {
  const envOverride = process.env.AG_BROWSER_PATH?.trim();
  if (envOverride) {
    if (fs.existsSync(envOverride)) {
      return envOverride;
    }
    throw new Error(`AG_BROWSER_PATH points to a non-existent binary: ${envOverride}`);
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? '';
    const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
    const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    candidates.push(
      path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/microsoft-edge',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    );
    for (const cmd of ['google-chrome', 'microsoft-edge', 'chromium', 'chromium-browser']) {
      try {
        const found = execFileSync('which', [cmd], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        if (found.trim()) candidates.push(found.trim());
      } catch {
        // ignore missing candidate
      }
    }
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    'Headless browser E2E tests require Google Chrome or Microsoft Edge. Set AG_BROWSER_PATH to specify one.',
  );
};

const execGit = (args, cwd, { env = {} } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        ...env,
      },
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => {
      const outText = Buffer.concat(stdout).toString('utf8');
      const errText = Buffer.concat(stderr).toString('utf8');
      if (code !== 0) {
        reject(new Error(`git ${args.join(' ')} failed (${code}) in ${cwd}: ${errText}`));
        return;
      }
      resolve(outText.trim());
    });
  });

const initConfiguredRepo = async (repoDir, branch = 'main') => {
  fs.mkdirSync(repoDir, { recursive: true });
  await execGit(['init', '-b', branch], repoDir);
  await execGit(['config', 'user.name', 'Lynn'], repoDir);
  await execGit(['config', 'user.email', 'lynn@example.com'], repoDir);
  await execGit(['config', 'core.autocrlf', 'false'], repoDir);
  await execGit(['config', 'core.quotepath', 'false'], repoDir);
};

const writeRepoFile = (repoDir, relPath, content) => {
  const fullPath = path.join(repoDir, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
  return fullPath;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const spawnPanelServer = async ({ workspacePaths = [], preferencesDir, env = {} }) => {
  fs.mkdirSync(preferencesDir, { recursive: true });
  const child = spawn(process.execPath, [MAIN_MJS_PATH], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      AG_GIT_PORT: '0',
      AG_GIT_PATHS: workspacePaths.join(path.delimiter),
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: preferencesDir,
      ...env,
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const url = await new Promise((resolve, reject) => {
    let logs = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Standalone server startup. Logs:\n${logs}`));
    }, 10_000);

    const handleChunk = (chunk) => {
      logs += chunk.toString('utf8');
      const match = logs.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    };

    child.stdout.on('data', handleChunk);
    child.stderr.on('data', handleChunk);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Standalone server exited early with code ${code}. Logs:\n${logs}`));
    });
  });

  const close = async () => {
    if (child.exitCode !== null || child.killed) return;
    const exitPromise = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    const settled = await Promise.race([
      exitPromise.then(() => true),
      sleep(3000).then(() => false),
    ]);
    if (!settled && child.exitCode === null) {
      child.kill('SIGKILL');
      await Promise.race([exitPromise, sleep(1500)]);
    }
  };

  return { url, child, close };
};

const launchHeadlessBrowser = async ({ width = 440, height = 760 } = {}) => {
  const executablePath = findBrowserExecutable();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-gw-v2-cdp-'));

  const browserProc = spawn(
    executablePath,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-default-apps',
      '--lang=zh-CN',
      `--window-size=${width},${height}`,
      'about:blank',
    ],
    {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  const browserWsUrl = await new Promise((resolve, reject) => {
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for browser CDP WebSocket. stderr:\n${stderrBuf}`));
    }, 15_000);

    browserProc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    browserProc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Browser process exited early (${code}). stderr:\n${stderrBuf}`));
    });
  });

  const ws = new WebSocket(browserWsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', (err) => reject(err?.error ?? new Error('CDP WebSocket connection error')), { once: true });
  });

  let nextCommandId = 1;
  const pendingCommands = new Map();
  const eventListeners = new Set();

  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(String(event.data));
    if (typeof msg.id === 'number') {
      const pending = pendingCommands.get(msg.id);
      if (pending) {
        pendingCommands.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(`CDP ${pending.method} failed: ${msg.error.message}`));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }
    for (const listener of eventListeners) {
      listener(msg);
    }
  });

  const send = (method, params = {}, sessionId = undefined) => {
    const id = nextCommandId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      pendingCommands.set(id, { resolve, reject, method });
      ws.send(JSON.stringify(payload));
    });
  };

  const newPage = async ({ width: pageWidth = width, height: pageHeight = height } = {}) => {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId: mainSessionId } = await send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });

    const consoleErrors = [];
    const pageErrors = [];
    const failedRequests = [];
    const trackedSessions = new Set([mainSessionId]);
    const attachedFrames = [];

    const onEvent = (msg) => {
      if (msg.method === 'Target.attachedToTarget' && msg.sessionId === mainSessionId) {
        const childSessionId = msg.params?.sessionId;
        const targetInfo = msg.params?.targetInfo;
        if (childSessionId) {
          trackedSessions.add(childSessionId);
          attachedFrames.push({ sessionId: childSessionId, targetInfo });
          void Promise.all([
            send('Runtime.enable', {}, childSessionId),
            send('Log.enable', {}, childSessionId),
            send('Network.enable', {}, childSessionId),
          ]).catch(() => {});
        }
        return;
      }

      if (msg.sessionId && !trackedSessions.has(msg.sessionId)) return;

      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const text = (msg.params.args ?? [])
          .map((arg) => arg.value ?? arg.description ?? '[object]')
          .join(' ');
        consoleErrors.push(text);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const details = msg.params?.exceptionDetails;
        pageErrors.push(details?.exception?.description || details?.text || 'Uncaught page exception');
      } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
        const entry = msg.params.entry;
        const isFaviconNoise = entry.source === 'network' && typeof entry.url === 'string' && entry.url.endsWith('/favicon.ico');
        if (!isFaviconNoise) {
          consoleErrors.push(`[Log:${entry.source}] ${entry.text} (${entry.url || ''})`);
        }
      } else if (msg.method === 'Network.responseReceived') {
        const resp = msg.params?.response;
        const isFaviconNoise = typeof resp?.url === 'string' && resp.url.endsWith('/favicon.ico');
        if (resp && resp.status >= 400 && !isFaviconNoise) {
          failedRequests.push({ status: resp.status, url: resp.url });
        }
      }
    };

    eventListeners.add(onEvent);

    await send('Page.enable', {}, mainSessionId);
    await send('Runtime.enable', {}, mainSessionId);
    await send('Log.enable', {}, mainSessionId);
    await send('Network.enable', {}, mainSessionId);
    await send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    }, mainSessionId);
    await send('Emulation.setDeviceMetricsOverride', {
      width: pageWidth,
      height: pageHeight,
      deviceScaleFactor: 1,
      mobile: false,
    }, mainSessionId);

    const evaluate = async (expression, { sessionId = mainSessionId, awaitPromise = true } = {}) => {
      const response = await send(
        'Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise },
        sessionId,
      );
      if (response.exceptionDetails) {
        const msg = response.exceptionDetails.exception?.description
          || response.exceptionDetails.text
          || 'Runtime.evaluate exception';
        throw new Error(msg);
      }
      return response.result?.value;
    };

    const waitFor = async (predicateExpr, {
      timeoutMs = 10_000,
      intervalMs = 60,
      sessionId = mainSessionId,
      description = predicateExpr,
    } = {}) => {
      const deadline = Date.now() + timeoutMs;
      let lastError = null;
      while (Date.now() < deadline) {
        try {
          const ok = await evaluate(predicateExpr, { sessionId });
          if (ok) return ok;
        } catch (err) {
          lastError = err;
        }
        await sleep(intervalMs);
      }
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for: ${description}${lastError ? ` (last error: ${lastError.message})` : ''}`,
      );
    };

    const navigate = async (url) => {
      const loaded = new Promise((resolve) => {
        const listener = (msg) => {
          if (msg.sessionId === mainSessionId && msg.method === 'Page.loadEventFired') {
            eventListeners.delete(listener);
            resolve();
          }
        };
        eventListeners.add(listener);
      });
      await send('Page.navigate', { url }, mainSessionId);
      await Promise.race([loaded, sleep(6000)]);
    };

    const setViewport = async (nextWidth, nextHeight) => {
      await send('Emulation.setDeviceMetricsOverride', {
        width: nextWidth,
        height: nextHeight,
        deviceScaleFactor: 1,
        mobile: false,
      }, mainSessionId);
      await evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    };

    const getCenterPoint = async (selector, { index = 0, sessionId = mainSessionId, timeoutMs = 4000 } = {}) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const point = await evaluate(
          `(() => {
            const el = document.querySelectorAll(${JSON.stringify(selector)})[${index}];
            if (!el) return null;
            const hoverContainer = el.closest('.gw-file-row, .gw-commit-row, .gw-wt-row, .gw-branch-row');
            if (hoverContainer && hoverContainer !== el && typeof hoverContainer.focus === 'function') {
              hoverContainer.focus({ preventScroll: true });
            }
            el.scrollIntoView({ block: 'center', inline: 'nearest' });
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return null;
            return {
              x: rect.left + rect.width / 2,
              y: rect.top + rect.height / 2,
              width: rect.width,
              height: rect.height,
            };
          })()`,
          { sessionId },
        );
        if (point) return point;
        await sleep(50);
      }
      throw new Error(`Element not found or zero-sized: ${selector}[${index}]`);
    };

    const moveMouse = async (x, y) => {
      await send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x,
        y,
        button: 'none',
        buttons: 0,
        pointerType: 'mouse',
      }, mainSessionId);
    };

    const hoverSelector = async (selector, { index = 0, sessionId = mainSessionId } = {}) => {
      const pt = await getCenterPoint(selector, { index, sessionId });
      await moveMouse(pt.x, pt.y);
      return pt;
    };

    const clickSelector = async (selector, { index = 0, sessionId = mainSessionId } = {}) => {
      const pt = await getCenterPoint(selector, { index, sessionId });
      await moveMouse(pt.x, pt.y);
      await send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: pt.x,
        y: pt.y,
        button: 'left',
        clickCount: 1,
        buttons: 1,
        pointerType: 'mouse',
      }, mainSessionId);
      await send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: pt.x,
        y: pt.y,
        button: 'left',
        clickCount: 1,
        buttons: 0,
        pointerType: 'mouse',
      }, mainSessionId);
      return pt;
    };

    const insertText = async (text) => {
      await send('Input.insertText', { text }, mainSessionId);
    };

    const waitForIframeSession = async (urlPrefix = 'about:srcdoc') => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const hit = attachedFrames.find((item) => item.targetInfo?.url === urlPrefix);
        if (hit) return hit.sessionId;
        await sleep(50);
      }
      throw new Error(`Timed out waiting for CDP auto-attach on iframe (${urlPrefix})`);
    };

    const closePage = async () => {
      eventListeners.delete(onEvent);
      await send('Target.closeTarget', { targetId }).catch(() => {});
    };

    return {
      mainSessionId,
      navigate,
      setViewport,
      evaluate,
      waitFor,
      hoverSelector,
      clickSelector,
      insertText,
      waitForIframeSession,
      getErrors: () => ({
        consoleErrors: [...consoleErrors],
        pageErrors: [...pageErrors],
        failedRequests: [...failedRequests],
      }),
      close: closePage,
    };
  };

  const close = async () => {
    try {
      await send('Browser.close');
    } catch {
      // ignore close error
    }
    try {
      ws.close();
    } catch {
      // ignore close error
    }
    const exited = await Promise.race([
      new Promise((resolve) => {
        if (browserProc.exitCode !== null) resolve(true);
        else browserProc.once('exit', () => resolve(true));
      }),
      sleep(2500).then(() => false),
    ]);
    if (!exited && browserProc.exitCode === null) {
      browserProc.kill('SIGKILL');
    }
    fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  };

  return { newPage, close };
};

const assertNoOverflow = async (page, label, { sessionId } = {}) => {
  for (const width of [320, 360, 420, 560]) {
    await page.setViewport(width, 760);
    const metrics = await page.evaluate(
      `(() => ({
        docScroll: document.documentElement.scrollWidth,
        docClient: document.documentElement.clientWidth,
        bodyScroll: document.body.scrollWidth,
        bodyClient: document.body.clientWidth,
        appScroll: document.getElementById('app').scrollWidth,
        appClient: document.getElementById('app').clientWidth,
      }))()`,
      sessionId ? { sessionId } : {},
    );
    assert.ok(
      metrics.docScroll <= metrics.docClient,
      `[${label}] ${width}px documentElement horizontal overflow: ${metrics.docScroll} > ${metrics.docClient}`,
    );
    assert.ok(
      metrics.bodyScroll <= metrics.bodyClient,
      `[${label}] ${width}px body horizontal overflow: ${metrics.bodyScroll} > ${metrics.bodyClient}`,
    );
    assert.ok(
      metrics.appScroll <= metrics.appClient,
      `[${label}] ${width}px #app horizontal overflow: ${metrics.appScroll} > ${metrics.appClient}`,
    );
  }
  await page.setViewport(440, 760);
};

test('V2 E2E (mock fixture): responsive dark/light matrix, worktrees dock, branches, 26px graph, conflict loop, and persisted popovers', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-e2e-mock-'));
  const prefsDir = path.join(tempRoot, 'prefs');
  const server = await spawnPanelServer({
    preferencesDir: prefsDir,
    env: { AG_GIT_FIXTURE: 'mock' },
  });
  const browser = await launchHeadlessBrowser({ width: 440, height: 760 });

  t.after(async () => {
    await browser.close();
    await server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const page = await browser.newPage({ width: 440, height: 760 });
  await page.navigate(`${server.url}/?fixture=mock&theme=dark`);
  await page.waitFor(
    '!document.getElementById("workbench")?.classList.contains("hidden") && document.querySelectorAll("[data-testid=worktree-row]").length === 3',
    { description: 'V2 mock workbench initial load with 3 worktrees' },
  );

  // 确认 styles.css 正常加载
  const stylesLoaded = await page.evaluate(`(() => {
    const sheets = [...document.styleSheets];
    const css = sheets.find((s) => typeof s.href === 'string' && s.href.includes('/styles.css'));
    return Boolean(css && css.cssRules.length > 0);
  })()`);
  assert.equal(stylesLoaded, true, 'styles.css must load with non-empty CSS rules');

  // 确认顶栏不再重复显示「主·对话」徽标，且双标签各占 ~50% 宽度
  const layoutCheck = await page.evaluate(`(() => {
    const tabs = document.getElementById('workbench-tabs');
    const changes = document.querySelector('[data-testid="tab-changes"]');
    const graph = document.querySelector('[data-testid="tab-graph"]');
    const tabsStyle = tabs ? getComputedStyle(tabs) : null;
    const padX = tabsStyle ? (parseFloat(tabsStyle.paddingLeft) + parseFloat(tabsStyle.paddingRight) + parseFloat(tabsStyle.borderLeftWidth) + parseFloat(tabsStyle.borderRightWidth)) : 0;
    const innerWidth = tabs ? (tabs.getBoundingClientRect().width - padX) : 0;
    const w1 = changes ? changes.getBoundingClientRect().width : 0;
    const w2 = graph ? graph.getBoundingClientRect().width : 0;
    return {
      hasHeaderRoleBadge: document.querySelector('[data-testid="header-role-badge"]') !== null,
      w1,
      w2,
      innerWidth,
    };
  })()`);
  assert.equal(layoutCheck.hasHeaderRoleBadge, false, 'Header must not show redundant main-conversation role badge');
  assert.ok(layoutCheck.innerWidth > 0 && Math.abs(layoutCheck.w1 - layoutCheck.w2) <= 1.5, `Tabs should share equal 50% width: ${JSON.stringify(layoutCheck)}`);
  assert.ok((layoutCheck.w1 + layoutCheck.w2) / layoutCheck.innerWidth >= 0.96, `Two tabs should fill the tab bar (~100% total): ${JSON.stringify(layoutCheck)}`);

  // 1) 320 / 360 / 420 / 560 响应式 × Dark / Light 双主题零横向溢出（覆盖变更、图谱及图谱内分支抽屉）
  for (const theme of ['dark', 'light']) {
    await page.evaluate(`(() => {
      document.documentElement.setAttribute('data-theme-mode', ${JSON.stringify(theme)});
      document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});
    })()`);
    await page.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');

    await page.clickSelector('[data-testid="tab-changes"]');
    await assertNoOverflow(page, `changes-${theme}`);

    await page.clickSelector('[data-testid="tab-graph"]');
    await page.waitFor('document.querySelectorAll("[data-testid=commit-row]").length > 0', { description: 'graph rows rendered' });
    await assertNoOverflow(page, `graph-${theme}`);

    const drawerClosed = await page.evaluate(
      'document.getElementById("graph-branches-drawer")?.classList.contains("hidden")',
    );
    if (drawerClosed) {
      await page.clickSelector('[data-testid="graph-branches-toggle-btn"]');
    }
    await page.waitFor(
      '!document.getElementById("graph-branches-drawer").classList.contains("hidden") && document.querySelectorAll("[data-testid=branch-row-remote]").length > 0',
      { description: 'graph branches drawer opened with remote rows' },
    );
    await assertNoOverflow(page, `graph-branches-${theme}`);
    await page.clickSelector('[data-testid="graph-branches-toggle-btn"]');
    await page.waitFor(
      'document.getElementById("graph-branches-drawer").classList.contains("hidden")',
      { description: 'graph branches drawer collapsed again' },
    );
  }
  await page.clickSelector('[data-testid="tab-changes"]');
  await page.evaluate(`(() => {
    document.documentElement.setAttribute('data-theme-mode', 'dark');
    document.documentElement.setAttribute('data-theme', 'dark');
  })()`);

  // 1.5) V2.1 多仓库常驻折叠态势条：显示双仓、折叠持久化、免切仓行内分支选择器与批量操作入口
  await page.waitFor(
    '!document.getElementById("section-repos").classList.contains("hidden") && document.querySelectorAll("[data-testid=repos-dock-row]").length === 2',
    { description: 'multi-repo dock visible with 2 mock repositories' },
  );
  const initialRepoNames = await page.evaluate(
    '[...document.querySelectorAll("[data-testid=repos-dock-row] .gw-repo-dock-name")].map((el) => el.textContent)',
  );
  assert.deepEqual(initialRepoNames, ['antigravity-git-worktree', 'docs-portal']);

  await page.clickSelector('[data-testid="repos-toggle-btn"]');
  await page.waitFor(
    'document.getElementById("section-repos").classList.contains("is-collapsed") && document.getElementById("section-repos-body").classList.contains("hidden")',
    { description: 'repos dock collapsed' },
  );
  await sleep(260);
  await page.navigate(`${server.url}/?fixture=mock&theme=dark`);
  await page.waitFor(
    '!document.getElementById("workbench")?.classList.contains("hidden") && document.getElementById("section-repos").classList.contains("is-collapsed")',
    { description: 'repos collapsed preference persisted across reload' },
  );
  await page.clickSelector('[data-testid="repos-toggle-btn"]');
  await page.waitFor(
    'document.querySelectorAll("[data-testid=repos-dock-row]").length === 2',
    { description: 'repos dock expanded again' },
  );
  await sleep(260);

  // 非活跃仓库 docs-portal 行内切换至 origin/V1，不切换当前活跃仓库视图
  const docsRepoId = 'd:/mock-workspace/docs-portal/.git';
  await page.clickSelector(`[data-testid="repo-branch-select-btn"][data-repo-id="${docsRepoId}"]`);
  await page.waitFor(
    '!document.getElementById("branch-picker-menu").classList.contains("hidden") && document.querySelectorAll("[data-testid=branch-picker-remote-item]").length > 0',
    { description: 'docs-portal inline branch picker opened' },
  );
  await page.waitFor(
    'document.activeElement?.dataset?.testid === "branch-picker-search"',
    { description: 'branch picker search auto-focused for docs-portal' },
  );
  await page.insertText('V1');
  await page.waitFor(
    'Boolean(document.querySelector(\'[data-testid="branch-picker-remote-item"][data-branch-name="origin/V1"]\'))',
    { description: 'origin/V1 visible in docs-portal inline branch picker' },
  );
  await page.clickSelector('[data-testid="branch-picker-remote-item"][data-branch-name="origin/V1"]');
  await page.waitFor(
    `document.querySelector('[data-testid="repo-branch-select-btn"][data-repo-id="${docsRepoId}"] .gw-repo-branch-select-label')?.textContent?.trim() === "V1"`,
    { description: 'docs-portal switched to V1 inline' },
  );
  const activeRepoAfterInlineSwitch = await page.evaluate(
    'document.querySelector("[data-testid=header-repo-btn]")?.textContent?.trim() || ""',
  );
  assert.match(activeRepoAfterInlineSwitch, /antigravity-git-worktree/, 'Inline branch switch on non-active repo must not switch active view');

  // 批量「同步切分支」弹出汇总候选列表
  await page.clickSelector('[data-testid="repos-batch-checkout-btn"]');
  await page.waitFor(
    '!document.getElementById("branch-picker-menu").classList.contains("hidden") && document.querySelectorAll("[data-testid=branch-picker-batch-item]").length > 0',
    { description: 'batch checkout picker opened with aggregated branches' },
  );
  await page.evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))');
  await page.waitFor(
    'document.getElementById("branch-picker-menu").classList.contains("hidden")',
    { description: 'batch checkout picker closed via Escape' },
  );

  // 批量「全部更新」触发并展示结果提示
  await page.clickSelector('[data-testid="repos-batch-update-btn"]');
  await page.waitFor(
    '[...document.querySelectorAll("[data-testid=toast-success], [data-testid=toast-warning]")].some((el) => /(全部更新完成|已更新|Update all:)/i.test(el.textContent || ""))',
    { description: 'batch update toast displayed' },
  );

  // 2) Worktree 态势条：默认显示 3 项（main, feat/auth, fix/gap），折叠为 28px 单行摘要且偏好持久化
  const initialWtNames = await page.evaluate(
    '[...document.querySelectorAll("[data-testid=worktree-row] .gw-wt-name")].map((el) => el.textContent)',
  );
  assert.deepEqual(initialWtNames, ['main', 'feat/auth', 'fix/gap']);

  await page.clickSelector('[data-testid="worktrees-toggle-btn"]');
  await page.waitFor(
    'document.querySelector("[data-testid=section-worktrees]").classList.contains("is-collapsed") && document.querySelector("[data-testid=section-worktrees-body]").classList.contains("hidden")',
    { description: 'worktrees dock collapsed' },
  );
  const collapsedHeight = await page.evaluate(
    'Math.round(document.querySelector("[data-testid=section-worktrees]").getBoundingClientRect().height)',
  );
  assert.ok(collapsedHeight >= 26 && collapsedHeight <= 32, `Collapsed worktrees dock height should be ~28px, got ${collapsedHeight}`);

  // 等待防抖写入 prefs.json，刷新后确认折叠状态持久化
  await sleep(260);
  await page.navigate(`${server.url}/?fixture=mock&theme=dark`);
  await page.waitFor(
    '!document.getElementById("workbench")?.classList.contains("hidden") && document.querySelector("[data-testid=section-worktrees]").classList.contains("is-collapsed")',
    { description: 'worktrees collapsed preference persisted across reload' },
  );
  await page.clickSelector('[data-testid="worktrees-toggle-btn"]');
  await page.waitFor(
    'document.querySelectorAll("[data-testid=worktree-row]").length === 3',
    { description: 'worktrees dock expanded again' },
  );
  await sleep(260);

  // 3) Worktree 切换视角（feat/auth -> 显示「回对话」-> 返回 main）与安全清理 fix/gap
  await page.clickSelector('[data-testid="worktree-row"][data-worktree-path="D:/mock-workspace/antigravity-git-worktree-auth"]');
  await page.waitFor(
    'Boolean(document.querySelector("[data-testid=header-return-conversation-btn]")) && document.querySelector("[data-testid=header-branch-btn]")?.textContent?.includes("feat/auth")',
    { description: 'inspecting feat/auth shows back-to-chat button' },
  );
  await page.clickSelector('[data-testid="header-return-conversation-btn"]');
  await page.waitFor(
    '!document.querySelector("[data-testid=header-return-conversation-btn]") && document.querySelector("[data-testid=header-branch-btn]")?.textContent?.includes("main")',
    { description: 'returned to conversation worktree main' },
  );

  // 安全清理 fix/gap（验证删除本地分支复选框默认勾选）
  await page.clickSelector('[data-testid="worktree-row"][data-worktree-path="D:/mock-workspace/antigravity-git-worktree-gap"] [data-testid="worktree-clean-btn"]');
  await page.waitFor('!document.querySelector("[data-testid=modal-overlay]").classList.contains("hidden")', {
    description: 'clean worktree confirm modal opened',
  });
  const deleteBranchChecked = await page.evaluate(
    'Boolean(document.querySelector("[data-testid=modal-checkbox]")?.checked)',
  );
  assert.equal(deleteBranchChecked, true, 'delete-branch checkbox must be checked by default');
  await page.clickSelector('[data-testid="modal-confirm-btn"]');
  await page.waitFor(
    'document.querySelectorAll("[data-testid=worktree-row]").length === 2',
    { description: 'fix/gap removed from worktrees dock' },
  );

  // 4) 顶栏行内分支选择器 + 图谱内置分支抽屉：顶栏胶囊搜索检出 origin/V1 -> 图谱抽屉检出 origin/feature/v1-auth（Review Focus #1）-> 新建分支
  await page.clickSelector('[data-testid="header-branch-btn"]');
  await page.waitFor(
    '!document.getElementById("branch-picker-menu").classList.contains("hidden") && document.querySelectorAll("[data-testid=branch-picker-remote-item]").length >= 3',
    { description: 'inline branch picker opened via header branch pill' },
  );
  await page.waitFor(
    'document.activeElement?.dataset?.testid === "branch-picker-search"',
    { description: 'header branch picker search auto-focused' },
  );
  await page.insertText('V1');
  await page.waitFor(
    'document.querySelectorAll("[data-testid=branch-picker-remote-item]").length === 2',
    { description: 'filtered remote branches matching V1 in header picker' },
  );

  // 检出 origin/V1 -> 本地跟踪分支 V1 创建并激活
  await page.clickSelector('[data-testid="branch-picker-remote-item"][data-branch-name="origin/V1"]');
  await page.waitFor(
    'document.querySelector("[data-testid=header-branch-btn]")?.textContent?.trim() === "V1"',
    { description: 'origin/V1 checked out as local branch V1 via header picker' },
  );

  // 切到图谱标签页，打开内置分支抽屉测试含斜杠远端分支检出与新建分支
  await page.clickSelector('[data-testid="tab-graph"]');
  await page.waitFor('document.querySelectorAll("[data-testid=commit-row]").length >= 4', {
    description: 'graph tab loaded',
  });
  // 验证点击提交图引用徽标弹出快捷操作菜单（当前位于 mock V1，切至 all 范围以着色全部引用徽标）
  await page.clickSelector('[data-testid="graph-scope-btn"]');
  await page.waitFor(
    'document.querySelectorAll("[data-testid=graph-ref-badge]").length > 0',
    { description: 'clickable graph ref badges rendered in all scope' },
  );
  await page.clickSelector('[data-testid="graph-ref-badge"]', { index: 0 });
  await page.waitFor(
    '!document.getElementById("graph-ref-menu").classList.contains("hidden") && document.querySelectorAll("#graph-ref-menu [role=menuitem]").length > 0',
    { description: 'graph ref quick-action menu opened' },
  );
  await page.evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))');
  await page.waitFor(
    'document.getElementById("graph-ref-menu").classList.contains("hidden")',
    { description: 'graph ref menu closed via Escape' },
  );
  await page.clickSelector('[data-testid="graph-scope-btn"]');
  await page.waitFor(
    'document.querySelector("[data-testid=graph-scope-btn]")?.textContent?.trim() !== "" && /(Auto|自动)/.test(document.querySelector("[data-testid=graph-scope-btn]")?.textContent || "")',
    { description: 'restored graph scope to auto' },
  );

  await page.clickSelector('[data-testid="graph-branches-toggle-btn"]');
  await page.waitFor(
    '!document.getElementById("graph-branches-drawer").classList.contains("hidden") && document.querySelectorAll("[data-testid=branch-row-remote]").length >= 3',
    { description: 'graph branches drawer opened' },
  );
  const drawerListHeight = await page.evaluate(
    'document.querySelector("#graph-branches-drawer .gw-branches-list")?.clientHeight || 0',
  );
  assert.ok(drawerListHeight >= 40, `Expected graph branches drawer list clientHeight >= 40, got ${drawerListHeight}`);

  // Review Focus #1: 检出含斜杠的 origin/feature/v1-auth -> 本地分支必须为 feature/v1-auth 而非 feature
  await page.clickSelector('[data-testid="branches-search-input"]');
  await page.insertText('v1-auth');
  await page.waitFor(
    'Boolean(document.querySelector(\'[data-testid="branch-row-remote"][data-branch-name="origin/feature/v1-auth"]\'))',
    { description: 'origin/feature/v1-auth visible' },
  );
  await page.clickSelector('[data-testid="branch-row-remote"][data-branch-name="origin/feature/v1-auth"] [data-testid="branch-remote-checkout-btn"]');
  await page.waitFor(
    'document.querySelector("[data-testid=header-branch-btn]")?.textContent?.trim() === "feature/v1-auth"',
    { description: 'origin/feature/v1-auth checked out with full slashed name feature/v1-auth' },
  );
  const hasTruncatedFeatureBranch = await page.evaluate(
    'Boolean(document.querySelector(\'[data-testid="branch-row-local"][data-branch-name="feature"]\'))',
  );
  assert.equal(hasTruncatedFeatureBranch, false, 'Must NOT truncate origin/feature/v1-auth to "feature"');

  // + 新建分支弹窗创建并切换
  await page.clickSelector('[data-testid="branches-search-clear"]');
  await page.clickSelector('[data-testid="branches-new-btn"]');
  await page.waitFor('!document.querySelector("[data-testid=modal-overlay]").classList.contains("hidden")', {
    description: 'create branch modal opened',
  });
  await page.clickSelector('[data-testid="modal-input"]');
  await page.insertText('feat/e2e-branch');
  await page.clickSelector('[data-testid="modal-confirm-btn"]');
  await page.waitFor(
    'document.querySelector("[data-testid=header-branch-btn]")?.textContent?.trim() === "feat/e2e-branch"',
    { description: 'newly created branch active' },
  );

  // 收起分支抽屉以充分校验图谱行高与详情卡交互
  await page.clickSelector('[data-testid="graph-branches-toggle-btn"]');
  await page.waitFor(
    'document.getElementById("graph-branches-drawer").classList.contains("hidden")',
    { description: 'graph branches drawer collapsed before graph checks' },
  );

  // 5) 图谱标签页：26px 行高对齐、SVG 连续无断口、行悬停与详情卡暴露 Cherry-pick 按钮
  const graphMetrics = await page.evaluate(`(() => {
    const rows = [...document.querySelectorAll('[data-testid="commit-row"]')];
    const rowHeights = rows.map((r) => Math.round(r.getBoundingClientRect().height));
    const svgHeights = rows.map((r) => r.querySelector('svg.gw-graph')?.getAttribute('height'));
    return { rowHeights, svgHeights };
  })()`);
  assert.ok(graphMetrics.rowHeights.every((h) => h === 26), `Expected all commit rows to be 26px tall, got ${JSON.stringify(graphMetrics.rowHeights)}`);
  assert.ok(graphMetrics.svgHeights.every((h) => h === '26'), `Expected all graph SVGs height="26", got ${JSON.stringify(graphMetrics.svgHeights)}`);

  // 展开 merge 提交校验占位 SVG 竖线贯穿 0 -> 26
  await page.clickSelector('[data-testid="commit-row"]', { index: 0 });
  await page.waitFor('document.querySelectorAll("[data-testid=commit-file-row]").length >= 1', {
    description: 'expanded commit files in graph',
  });
  const expandedSvgCheck = await page.evaluate(`(() => {
    const paths = [...document.querySelectorAll('[data-testid="commit-file-row"] svg.gw-graph-placeholder path')];
    return {
      count: paths.length,
      allContinuous: paths.every((p) => /^M \\d+ 0 V 26$/.test(p.getAttribute('d') || '')),
    };
  })()`);
  assert.ok(expandedSvgCheck.count > 0, 'Expanded commit file row must render vertical SVG guide path');
  assert.equal(expandedSvgCheck.allContinuous, true, 'Placeholder vertical SVG path must span y=0 to y=26 continuously');

  // 悬停普通提交行暴露 Cherry-pick 按钮；打开详情卡暴露 Cherry-pick 按钮
  await page.hoverSelector('[data-testid="commit-row"]', { index: 1 });
  const rowCherryPickVisible = await page.waitFor(`(() => {
    const btn = document.querySelectorAll('[data-testid="commit-row"]')[1]?.querySelector('[data-testid="commit-cherry-pick-btn"]');
    if (!btn) return false;
    const rect = btn.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  })()`, { description: 'row hover exposes cherry-pick button' });
  assert.equal(rowCherryPickVisible, true);

  const detailBtnTarget = await page.evaluate(`(() => {
    const row = document.querySelectorAll('[data-testid="commit-row"]')[1];
    return row?.dataset?.commitSha || null;
  })()`);
  assert.ok(detailBtnTarget, 'Second commit row should exist');
  await page.clickSelector(`[data-testid="commit-row"][data-commit-sha="${detailBtnTarget}"] [data-testid="commit-detail-btn"]`);
  await page.waitFor(
    '!document.querySelector("[data-testid=commit-popover]").classList.contains("hidden") && Boolean(document.querySelector("[data-testid=popover-cherry-pick-btn]"))',
    { description: 'commit popover exposes cherry-pick button' },
  );
  await page.clickSelector('[data-testid="popover-close-btn"]');

  // 6) 冲突闭环：在图谱内置分支抽屉合并 origin/conflict-demo -> 冲突横幅 -> AI 解决（剪贴板降级提示）-> 逐文件标记为已解决 -> 继续解锁完成 -> 再次触发并中止恢复
  await page.clickSelector('[data-testid="graph-branches-toggle-btn"]');
  await page.waitFor(
    '!document.getElementById("graph-branches-drawer").classList.contains("hidden") && Boolean(document.querySelector(\'[data-testid="branch-row-remote"][data-branch-name="origin/conflict-demo"]\'))',
    { description: 'origin/conflict-demo visible in graph branches drawer' },
  );
  await page.clickSelector('[data-testid="branch-row-remote"][data-branch-name="origin/conflict-demo"] [data-testid="branch-remote-merge-btn"]');
  await page.waitFor('!document.querySelector("[data-testid=modal-overlay]").classList.contains("hidden")', {
    description: 'merge conflict-demo confirm modal opened',
  });
  await page.clickSelector('[data-testid="modal-confirm-btn"]');
  await page.waitFor(
    '!document.getElementById("conflict-banner").classList.contains("hidden") && Boolean(document.querySelector("[data-testid=conflict-ai-resolve-btn]"))',
    { description: 'conflict banner shown after merging origin/conflict-demo' },
  );
  // 冲突横幅显示时同样在 320px–560px 下零横向溢出
  await assertNoOverflow(page, 'conflict-banner-dark');

  // 点击 AI 解决 -> 剪贴板降级轻提示（精确匹配提示文案，避免竞态命中上一条警告 toast）
  await page.clickSelector('[data-testid="conflict-ai-resolve-btn"]');
  await page.waitFor(
    '[...document.querySelectorAll("[data-testid=toast-info], [data-testid=toast-warning]")].some((el) => /(已复制冲突解决提示词|复制提示词失败|Copied conflict prompt|Failed to copy prompt)/.test(el.textContent || ""))',
    { description: 'AI resolve clipboard fallback toast displayed' },
  );
  const aiToastText = await page.evaluate(
    '[...document.querySelectorAll("[data-testid=toast-info], [data-testid=toast-warning]")].map((el) => el.textContent || "").find((txt) => /(已复制冲突解决提示词|复制提示词失败|Copied conflict prompt|Failed to copy prompt)/.test(txt)) || ""',
  );
  assert.match(aiToastText, /(已复制冲突解决提示词|复制提示词失败|Copied conflict prompt|Failed to copy prompt)/);

  // 继续按钮在仍有冲突文件时禁用
  const continueDisabledBefore = await page.evaluate(
    'document.querySelector("[data-testid=conflict-continue-btn]")?.disabled',
  );
  assert.equal(continueDisabledBefore, true, 'Continue button must remain disabled while conflicts exist');

  // 切到变更标签页，逐文件点击「标记为已解决」
  await page.clickSelector('[data-testid="tab-changes"]');
  await page.waitFor(
    'document.querySelectorAll("[data-testid=file-mark-resolved-btn]").length >= 1',
    { description: 'conflicted file rows with mark-resolved button visible' },
  );
  while (await page.evaluate('document.querySelectorAll("[data-testid=file-mark-resolved-btn]").length') > 0) {
    await page.clickSelector('[data-testid="file-mark-resolved-btn"]', { index: 0 });
    await sleep(120);
  }
  await page.waitFor(
    'document.querySelector("[data-testid=conflict-continue-btn]") && !document.querySelector("[data-testid=conflict-continue-btn]").disabled',
    { description: 'Continue button unlocked after resolving all conflicted files' },
  );
  await page.clickSelector('[data-testid="conflict-continue-btn"]');
  await page.waitFor(
    'document.getElementById("conflict-banner").classList.contains("hidden")',
    { description: 'conflict banner hidden after Continue' },
  );

  // 再次触发冲突并演练中止确认弹窗
  await page.clickSelector('[data-testid="tab-graph"]');
  await page.waitFor(
    '!document.getElementById("graph-branches-drawer").classList.contains("hidden") && Boolean(document.querySelector(\'[data-testid="branch-row-remote"][data-branch-name="origin/conflict-demo"]\'))',
    { description: 'graph branches drawer still open for second merge' },
  );
  await page.clickSelector('[data-testid="branch-row-remote"][data-branch-name="origin/conflict-demo"] [data-testid="branch-remote-merge-btn"]');
  await page.waitFor('!document.querySelector("[data-testid=modal-overlay]").classList.contains("hidden")', {
    description: 'second merge confirm modal',
  });
  await page.clickSelector('[data-testid="modal-confirm-btn"]');
  await page.waitFor(
    '!document.getElementById("conflict-banner").classList.contains("hidden") && Boolean(document.querySelector("[data-testid=conflict-abort-btn]"))',
    { description: 'conflict banner shown again' },
  );
  await page.clickSelector('[data-testid="conflict-abort-btn"]');
  await page.waitFor('document.querySelector("[data-testid=modal-dialog]").classList.contains("is-danger")', {
    description: 'abort danger confirm modal opened',
  });
  await page.clickSelector('[data-testid="modal-confirm-btn"]');
  await page.waitFor(
    'document.getElementById("conflict-banner").classList.contains("hidden")',
    { description: 'conflict banner hidden after Abort' },
  );

  // 7) 顶栏「更新 ▾」分体菜单与「⚙」设置菜单偏好持久化
  await page.clickSelector('[data-testid="header-update-menu-btn"]');
  await page.waitFor('!document.getElementById("header-menu").classList.contains("hidden")', {
    description: 'update split menu opened',
  });
  await page.clickSelector('[data-testid="header-strategy-rebase"]');
  await sleep(160);
  await page.clickSelector('[data-testid="header-update-menu-btn"]');
  await page.waitFor('document.querySelector("[data-testid=header-strategy-rebase]")?.getAttribute("aria-checked") === "true"', {
    description: 'rebase strategy selected',
  });
  await page.clickSelector('[data-testid="header-autostash-toggle"]');
  await sleep(160);

  await page.clickSelector('[data-testid="header-settings-btn"]');
  await page.waitFor('Boolean(document.querySelector("[data-testid=header-autofetch-60]"))', {
    description: 'settings menu opened',
  });
  await page.clickSelector('[data-testid="header-autofetch-60"]');
  await sleep(300);

  // 校验 prefs.json 真实落盘，并通过 reload 验证 UI 恢复
  const persistedPrefs = JSON.parse(fs.readFileSync(path.join(prefsDir, 'prefs.json'), 'utf8'));
  assert.equal(persistedPrefs.defaultUpdateStrategy, 'rebase');
  assert.equal(persistedPrefs.autoStashOnUpdate, false);
  assert.equal(persistedPrefs.autoFetchIntervalSec, 60);

  await page.navigate(`${server.url}/?fixture=mock&theme=dark`);
  await page.waitFor(
    '!document.getElementById("workbench")?.classList.contains("hidden")',
    { description: 'reloaded mock workbench' },
  );
  await page.clickSelector('[data-testid="header-settings-btn"]');
  await page.waitFor('Boolean(document.querySelector("[data-testid=header-autofetch-60]"))', {
    description: 'settings menu reopened after reload',
  });
  const afterReloadPrefsUi = await page.evaluate(`({
    autoFetch60: document.querySelector('[data-testid="header-autofetch-60"]')?.getAttribute('aria-checked'),
    strategyRebase: document.querySelector('[data-testid="header-settings-strategy-rebase"]')?.getAttribute('aria-checked'),
    autoStash: document.querySelector('[data-testid="header-settings-autostash-toggle"]')?.getAttribute('aria-checked'),
  })`);
  assert.deepEqual(afterReloadPrefsUi, {
    autoFetch60: 'true',
    strategyRebase: 'true',
    autoStash: 'false',
  });

  const errors = page.getErrors();
  assert.deepEqual(errors.consoleErrors, [], `Console errors: ${errors.consoleErrors.join('; ')}`);
  assert.deepEqual(errors.pageErrors, [], `Page errors: ${errors.pageErrors.join('; ')}`);
  assert.deepEqual(errors.failedRequests, [], `Failed HTTP requests: ${JSON.stringify(errors.failedRequests)}`);
  await page.close();
});

test('V2 E2E (real temp repos): single-worktree auto-hide and stale selectedWorktreePath graceful fallback', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-e2e-real-'));
  const singleRepo = path.join(tempRoot, 'single-wt-repo');
  const multiRepo = path.join(tempRoot, 'multi-wt-repo');
  const linkedWt = path.join(tempRoot, 'multi-wt-linked');

  await initConfiguredRepo(singleRepo, 'main');
  writeRepoFile(singleRepo, 'README.md', '# single\n');
  await execGit(['add', '-A'], singleRepo);
  await execGit(['commit', '-m', 'chore: single init'], singleRepo);

  await initConfiguredRepo(multiRepo, 'main');
  writeRepoFile(multiRepo, 'README.md', '# multi\n');
  await execGit(['add', '-A'], multiRepo);
  await execGit(['commit', '-m', 'chore: multi init'], multiRepo);
  await execGit(['worktree', 'add', '-b', 'feat/linked', linkedWt, 'HEAD'], multiRepo);

  const singleServer = await spawnPanelServer({
    workspacePaths: [singleRepo],
    preferencesDir: path.join(tempRoot, 'prefs-single'),
  });

  // 借助带 ?sdk=1 的 srcdoc iframe 测单仓与多仓切换及外部删除 Worktree 回退
  let hostProxyUrl = '';
  const multiServer = await spawnPanelServer({
    workspacePaths: [multiRepo],
    preferencesDir: path.join(tempRoot, 'prefs-multi'),
  });
  const hostProxyServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', hostProxyUrl || 'http://127.0.0.1');
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }
    if (reqUrl.pathname === '/host.html') {
      const rawHtml = await (await fetch(`${multiServer.url}/`)).text();
      const srcdocHtml = rawHtml
        .replace('<head>', `<head>\n  <base href="${hostProxyUrl}/" />`)
        .replace('/preload.js', `/preload.js?sdk=1&workspaces=${encodeURIComponent(JSON.stringify([toFileUri(multiRepo)]))}`);
      const escapedSrcdoc = srcdocHtml.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"/></head><body style="margin:0;overflow:hidden"><iframe id="sidecar-frame" sandbox="allow-scripts" style="display:block;width:100%;height:100vh;border:0" srcdoc="${escapedSrcdoc}"></iframe></body></html>`);
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyBuffer = Buffer.concat(chunks);
    const upstreamAbort = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) upstreamAbort.abort();
    });
    try {
      const upstreamRes = await fetch(`${multiServer.url}${reqUrl.pathname}${reqUrl.search}`, {
        method: req.method,
        headers: {
          Origin: multiServer.url,
          ...(req.headers['content-type'] ? { 'Content-Type': String(req.headers['content-type']) } : {}),
        },
        body: req.method === 'POST' ? bodyBuffer : undefined,
        signal: upstreamAbort.signal,
      });
      const payloadBuf = Buffer.from(await upstreamRes.arrayBuffer());
      if (res.destroyed) return;
      const headers = {
        'Content-Type': upstreamRes.headers.get('content-type') || 'application/octet-stream',
        'Cache-Control': upstreamRes.headers.get('cache-control') || 'no-store',
      };
      if (reqUrl.pathname.startsWith('/api/')) {
        headers['Access-Control-Allow-Origin'] = '*';
        headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
        headers['Access-Control-Allow-Headers'] = 'Content-Type';
      }
      res.writeHead(upstreamRes.status, headers);
      res.end(payloadBuf);
    } catch {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502, { 'Access-Control-Allow-Origin': '*' });
        res.end();
      }
    }
  });
  await new Promise((resolve) => hostProxyServer.listen(0, '127.0.0.1', resolve));
  hostProxyUrl = `http://127.0.0.1:${hostProxyServer.address().port}`;

  const browser = await launchHeadlessBrowser({ width: 420, height: 720 });
  t.after(async () => {
    await browser.close();
    hostProxyServer.closeAllConnections?.();
    await new Promise((resolve) => hostProxyServer.close(() => resolve()));
    await multiServer.close();
    await singleServer.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  // A) 单 Worktree 仓库：Worktrees 态势条自动隐藏且高度为 0
  const singlePage = await browser.newPage({ width: 420, height: 720 });
  await singlePage.navigate(singleServer.url);
  await singlePage.waitFor(
    '!document.getElementById("workbench")?.classList.contains("hidden")',
    { description: 'single-worktree repo loaded' },
  );
  const singleDockState = await singlePage.evaluate(`(() => {
    const dock = document.getElementById('section-worktrees');
    return {
      hidden: dock.classList.contains('hidden'),
      height: dock.getBoundingClientRect().height,
    };
  })()`);
  assert.deepEqual(singleDockState, { hidden: true, height: 0 }, 'Single-worktree repo must auto-hide worktrees dock');
  const singleErrors = singlePage.getErrors();
  assert.deepEqual(singleErrors.consoleErrors, []);
  assert.deepEqual(singleErrors.pageErrors, []);
  assert.deepEqual(singleErrors.failedRequests, []);
  await singlePage.close();

  // B) Review Focus #5: 选中 linked worktree 后外部删除它，刷新必须优雅回退至主对话工作树且无错误
  const iframePage = await browser.newPage({ width: 420, height: 720 });
  await iframePage.navigate(`${hostProxyUrl}/host.html`);
  const iframeSessionId = await iframePage.waitForIframeSession('about:srcdoc');
  await iframePage.waitFor(
    '!document.getElementById("workbench")?.classList.contains("hidden") && document.querySelectorAll("[data-testid=worktree-row]").length === 2',
    { sessionId: iframeSessionId, description: 'multi-worktree real repo loaded inside opaque iframe' },
  );

  // 点击切换到 linked worktree（feat/linked）
  await iframePage.evaluate(
    `document.querySelectorAll('[data-testid="worktree-row"]')[1].click()`,
    { sessionId: iframeSessionId },
  );
  await iframePage.waitFor(
    'Boolean(document.querySelector("[data-testid=header-return-conversation-btn]")) && document.querySelector("[data-testid=header-branch-btn]")?.textContent?.trim() === "feat/linked"',
    { sessionId: iframeSessionId, description: 'switched to linked worktree feat/linked' },
  );

  // 模拟外部删除该 Worktree 后触发面板手动刷新
  await execGit(['worktree', 'remove', linkedWt], multiRepo);
  await iframePage.clickSelector('[data-testid="tab-graph"]', { sessionId: iframeSessionId });
  await iframePage.waitFor(
    'Boolean(document.querySelector("[data-testid=graph-refresh-btn]"))',
    { sessionId: iframeSessionId, description: 'graph tab refresh button visible' },
  );
  await iframePage.evaluate(
    'document.querySelector("[data-testid=graph-refresh-btn]").click()',
    { sessionId: iframeSessionId },
  );
  await iframePage.waitFor(
    '!document.querySelector("[data-testid=header-return-conversation-btn]") && document.querySelector("[data-testid=header-branch-btn]")?.textContent?.trim() === "main" && document.getElementById("section-worktrees").classList.contains("hidden") && document.getElementById("section-repos").classList.contains("hidden")',
    { sessionId: iframeSessionId, description: 'gracefully fell back to main conversation worktree after stale removal', timeoutMs: 12_000 },
  );
  const fallbackToast = await iframePage.evaluate(
    'document.querySelector("[data-testid=toast-info]")?.textContent || ""',
    { sessionId: iframeSessionId },
  );
  assert.match(fallbackToast, /(已自动切回当前对话工作树|Returned to the current conversation worktree)/);

  const iframeErrors = iframePage.getErrors();
  assert.deepEqual(iframeErrors.consoleErrors, [], `Iframe console errors: ${iframeErrors.consoleErrors.join('; ')}`);
  assert.deepEqual(iframeErrors.pageErrors, [], `Iframe page errors: ${iframeErrors.pageErrors.join('; ')}`);
  assert.deepEqual(iframeErrors.failedRequests, [], `Iframe failed HTTP requests: ${JSON.stringify(iframeErrors.failedRequests)}`);
  await iframePage.close();
});

test('V2 E2E (mock): Powertools detection card renders cleanly in Settings popover at 320px and 460px with re-check', async (t) => {
  const prefsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-e2e-pt-prefs-'));
  const server = await spawnPanelServer({
    preferencesDir: prefsDir,
    env: { AG_GIT_FIXTURE: 'mock' },
  });
  const browser = await launchHeadlessBrowser({ width: 460, height: 720 });
  t.after(async () => {
    await browser.close();
    await server.close();
    fs.rmSync(prefsDir, { recursive: true, force: true });
  });

  for (const width of [320, 460]) {
    const page = await browser.newPage({ width, height: 720 });
    await page.navigate(`${server.url}/?fixture=mock&theme=dark`);
    await page.waitFor(
      '!document.getElementById("workbench")?.classList.contains("hidden")',
      { description: `mock workbench loaded at ${width}px` },
    );

    await page.clickSelector('[data-testid="header-settings-btn"]');
    await page.waitFor(
      'Boolean(document.querySelector("[data-testid=header-powertools-card]"))',
      { description: `powertools card visible at ${width}px` },
    );

    const cardState = await page.evaluate(`(() => {
      const card = document.querySelector('[data-testid="header-powertools-card"]');
      const menu = document.getElementById('header-menu');
      const recheck = document.querySelector('[data-testid="header-powertools-recheck-btn"]');
      const settingsBtn = document.querySelector('[data-testid="header-settings-btn"]');
      return {
        status: card?.dataset?.status ?? null,
        hasRecheck: Boolean(recheck),
        settingsHasDot: settingsBtn?.classList.contains('is-companion-active') || settingsBtn?.classList.contains('is-companion-available'),
        menuOverflowX: menu ? menu.scrollWidth - menu.clientWidth : -1,
        docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        menuRight: menu ? menu.getBoundingClientRect().right : 0,
        viewportWidth: window.innerWidth,
      };
    })()`);

    assert.equal(cardState.status, 'not_installed');
    assert.equal(cardState.hasRecheck, true);
    assert.equal(cardState.settingsHasDot, false, 'not_installed must not show dot on settings icon');
    assert.ok(cardState.menuOverflowX <= 1, `Settings menu overflowX at ${width}px: ${cardState.menuOverflowX}`);
    assert.ok(cardState.docOverflowX <= 1, `Document overflowX at ${width}px: ${cardState.docOverflowX}`);
    assert.ok(cardState.menuRight <= cardState.viewportWidth + 1, `Settings menu clipped at ${width}px: ${cardState.menuRight} > ${cardState.viewportWidth}`);

    await page.clickSelector('[data-testid="header-powertools-recheck-btn"]');
    await page.waitFor(
      'document.querySelector("[data-testid=header-powertools-recheck-btn]")?.disabled === false && document.querySelector("[data-testid=header-powertools-card]")?.dataset?.status === "not_installed"',
      { description: `powertools re-check completed cleanly at ${width}px` },
    );

    const errors = page.getErrors();
    assert.deepEqual(errors.consoleErrors, [], `Console errors at ${width}px: ${errors.consoleErrors.join('; ')}`);
    assert.deepEqual(errors.pageErrors, [], `Page errors at ${width}px: ${errors.pageErrors.join('; ')}`);
    assert.deepEqual(errors.failedRequests, [], `Failed HTTP requests at ${width}px: ${JSON.stringify(errors.failedRequests)}`);
    await page.close();
  }
});

test('V2.2 E2E (mock): multi-repo overview badges, inline peek, composer context, ignore/undo in peek & graph at 340px', async (t) => {
  const prefsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v22-e2e-prefs-'));
  const server = await spawnPanelServer({
    preferencesDir: prefsDir,
    env: { AG_GIT_FIXTURE: 'mock' },
  });
  const browser = await launchHeadlessBrowser({ width: 340, height: 780 });
  t.after(async () => {
    await browser.close();
    await server.close();
    fs.rmSync(prefsDir, { recursive: true, force: true });
  });

  const page = await browser.newPage({ width: 340, height: 780 });
  await page.navigate(`${server.url}/?fixture=mock&theme=dark`);
  await page.waitFor(
    '!document.getElementById("workbench")?.classList.contains("hidden")',
    { description: 'V2.2 mock workbench loaded' },
  );

  // 1) Non-active docs-portal shows ●2 and ↓1 BEFORE switching active repo
  const docsRepoId = 'd:/mock-workspace/docs-portal/.git';
  await page.waitFor(
    `document.querySelector('[data-testid="repo-dock-peek-btn"][data-repo-id="${docsRepoId}"]')?.textContent?.trim() === "●2"`,
    { description: 'docs-portal dirty badge ●2 loaded via /api/repos/overview' },
  );
  const docsBadges = await page.evaluate(`(() => {
    const row = document.querySelector('[data-testid="repos-dock-row"][data-repo-id="${docsRepoId}"]');
    return {
      dirty: row?.querySelector('[data-testid="repo-dock-peek-btn"]')?.textContent?.trim() ?? '',
      behind: row?.querySelector('[data-testid="repo-dock-behind"]')?.textContent?.trim() ?? '',
      docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      reposOverflowX: document.getElementById('section-repos').scrollWidth - document.getElementById('section-repos').clientWidth,
    };
  })()`);
  assert.equal(docsBadges.dirty, '●2');
  assert.equal(docsBadges.behind, '↓1');
  assert.ok(docsBadges.docOverflowX <= 1, `Document overflow at 340px: ${docsBadges.docOverflowX}`);
  assert.ok(docsBadges.reposOverflowX <= 1, `Repos dock overflow at 340px: ${docsBadges.reposOverflowX}`);

  // 2) Collapsed repos dock aggregate summary shows ●2 repos / ↓1 / ↑2
  await page.clickSelector('[data-testid="repos-toggle-btn"]');
  await page.waitFor(
    '!document.getElementById("repos-collapsed-summary").classList.contains("hidden")',
    { description: 'collapsed summary visible' },
  );
  const collapsedSummaryText = await page.evaluate(
    'document.getElementById("repos-collapsed-summary").textContent || ""',
  );
  assert.match(collapsedSummaryText, /●2/);
  assert.match(collapsedSummaryText, /↓1/);
  assert.match(collapsedSummaryText, /↑2/);

  // 3) Header repo dropdown shows docs-portal badges while preserving exact label text
  await page.clickSelector('[data-testid="header-repo-btn"]');
  await page.waitFor(
    'document.querySelectorAll("#header-menu [data-testid^=header-repo-option-]").length === 2',
    { description: 'header repo menu opened with 2 entries' },
  );
  const menuMeta = await page.evaluate(`(() => {
    const docsBtn = document.querySelector('#header-menu [data-testid="header-repo-option-${docsRepoId}"]');
    return {
      label: docsBtn?.querySelector('.gw-menu-item-label')?.textContent?.trim() ?? '',
      meta: docsBtn?.querySelector('.gw-menu-item-meta')?.textContent?.trim() ?? '',
    };
  })()`);
  assert.equal(menuMeta.label, 'docs-portal');
  assert.match(menuMeta.meta, /●2/);
  assert.match(menuMeta.meta, /↓1/);
  await page.evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))');

  // 4) Commit composer context strip shows active repo/branch + clickable "other repos active" jump button
  await page.waitFor(
    'Boolean(document.querySelector("[data-testid=composer-other-repos-btn]"))',
    { description: 'composer other-repos jump button visible' },
  );
  const composerCtx = await page.evaluate(
    'document.querySelector("[data-testid=commit-composer-context]")?.textContent || ""',
  );
  assert.match(composerCtx, /antigravity-git-worktree/);
  assert.match(composerCtx, /main/);
  assert.match(composerCtx, /1/);
  await page.clickSelector('[data-testid="composer-other-repos-btn"]');
  await page.waitFor(
    '!document.getElementById("section-repos").classList.contains("is-collapsed")',
    { description: 'composer jump expanded repos dock' },
  );

  // 5) Toggle "only dirty" filter on and off
  await page.clickSelector('[data-testid="repos-only-dirty-btn"]');
  await page.waitFor(
    'document.querySelector("[data-testid=repos-only-dirty-btn]")?.getAttribute("aria-pressed") === "true" && document.querySelectorAll("[data-testid=repos-dock-row]").length === 2',
    { description: 'only-dirty filter active' },
  );
  await page.clickSelector('[data-testid="repos-only-dirty-btn"]');
  await page.waitFor(
    'document.querySelector("[data-testid=repos-only-dirty-btn]")?.getAttribute("aria-pressed") === "false"',
    { description: 'only-dirty filter cleared' },
  );

  // 6) Inline peek opens on non-active docs-portal without switching active repo; ignore + undo
  await page.clickSelector(`[data-testid="repo-dock-peek-btn"][data-repo-id="${docsRepoId}"]`);
  await page.waitFor(
    `Boolean(document.querySelector('[data-testid="repo-dock-peek"][data-repo-id="${docsRepoId}"]')) && document.querySelectorAll('[data-testid="repo-peek-file"]').length === 2`,
    { description: 'docs-portal inline peek opened with 2 files' },
  );
  const activeRepoStillMain = await page.evaluate(
    'document.querySelector("[data-testid=header-repo-btn]")?.textContent?.trim() || ""',
  );
  assert.match(activeRepoStillMain, /antigravity-git-worktree/);

  // Ignore untracked logs/preview.log from inline peek
  await page.hoverSelector('[data-testid="repo-peek-file"][data-file-path="logs/preview.log"]');
  await page.clickSelector('[data-testid="repo-peek-ignore-btn"][data-file-path="logs/preview.log"]');
  await page.waitFor(
    '!document.getElementById("ignore-popover").classList.contains("hidden")',
    { description: 'ignore popover opened from inline peek' },
  );
  await page.clickSelector('[data-testid="ignore-confirm-btn"]');
  await page.waitFor(
    `document.querySelector('[data-testid="repo-dock-peek-btn"][data-repo-id="${docsRepoId}"]')?.textContent?.trim() === "●1" && Boolean(document.querySelector('[data-testid="toast-undo-ignore-btn"]'))`,
    { description: 'docs-portal badge updated to ●1 and undo toast shown' },
  );
  await page.clickSelector('[data-testid="toast-undo-ignore-btn"]');
  await page.waitFor(
    `document.querySelector('[data-testid="repo-dock-peek-btn"][data-repo-id="${docsRepoId}"]')?.textContent?.trim() === "●2"`,
    { description: 'undo restored docs-portal badge to ●2' },
  );

  // 7) Graph tab expanded commit file right-click / ban button opens ignore popover with tracked checkbox default checked + info/exclude + undo
  await page.clickSelector('[data-testid="tab-graph"]');
  await page.waitFor(
    'document.querySelectorAll("[data-testid=commit-row]").length > 0',
    { description: 'graph tab loaded' },
  );
  await page.clickSelector('[data-testid="commit-row"]');
  await page.waitFor(
    'document.querySelectorAll("[data-testid=commit-file-row]").length >= 1',
    { description: 'top commit expanded' },
  );
  await page.evaluate(`(() => {
    const item = document.querySelector('.gw-commit-file-item');
    const rect = item.getBoundingClientRect();
    item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 40, clientY: rect.top + 10 }));
  })()`);
  await page.waitFor(
    '!document.getElementById("ignore-popover").classList.contains("hidden")',
    { description: 'ignore popover opened via right-click in graph commit files' },
  );
  const graphPopState = await page.evaluate(`(() => {
    const cb = document.querySelector('[data-testid="ignore-untrack-checkbox"]');
    const pop = document.getElementById('ignore-popover');
    const rect = pop.getBoundingClientRect();
    return {
      checkboxChecked: Boolean(cb && cb.checked),
      inViewport: rect.left >= 0 && rect.right <= window.innerWidth + 1 && rect.top >= 0 && rect.bottom <= window.innerHeight + 1,
    };
  })()`);
  assert.equal(graphPopState.checkboxChecked, true, 'Tracked graph file must default to checking git rm --cached');
  assert.equal(graphPopState.inViewport, true, 'Ignore popover must stay within 340px viewport');

  await page.clickSelector('[data-testid="ignore-target-exclude"]');
  await page.clickSelector('[data-testid="ignore-confirm-btn"]');
  await page.waitFor(
    'Boolean(document.querySelector("[data-testid=toast-undo-ignore-btn]"))',
    { description: 'graph ignore toast with undo shown' },
  );
  const toastText = await page.evaluate(
    'document.querySelector("[data-testid=toast-success]")?.textContent || ""',
  );
  assert.match(toastText, /info\/exclude/);
  await page.clickSelector('[data-testid="toast-undo-ignore-btn"]');
  await page.waitFor(
    'document.querySelectorAll("[data-testid=toast-info]").length >= 1',
    { description: 'undo toast confirmed' },
  );

  const finalOverflow = await page.evaluate(
    'document.documentElement.scrollWidth - document.documentElement.clientWidth',
  );
  assert.ok(finalOverflow <= 1, `Final document overflow at 340px: ${finalOverflow}`);

  const errors = page.getErrors();
  assert.deepEqual(errors.consoleErrors, [], `V2.2 console errors: ${errors.consoleErrors.join('; ')}`);
  assert.deepEqual(errors.pageErrors, [], `V2.2 page errors: ${errors.pageErrors.join('; ')}`);
  assert.deepEqual(errors.failedRequests, [], `V2.2 failed HTTP requests: ${JSON.stringify(errors.failedRequests)}`);
  await page.close();
});

test('浏览器端到端（V3 性能）：懒渲染隐藏 Tab、虚拟滚动与 goToCurrent、⋯ 菜单引擎标识与 fsmonitor 加速', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-v3-browser-e2e-'));
  const repoDir = path.join(tempRoot, 'perf-repo');
  await initConfiguredRepo(repoDir, 'main');
  for (let i = 1; i <= 80; i += 1) {
    writeRepoFile(repoDir, 'history.txt', `commit ${i}\n`);
    await execGit(['add', 'history.txt'], repoDir);
    await execGit(['commit', '-m', `perf commit ${i}`], repoDir);
  }

  const server = await spawnPanelServer({
    workspacePaths: [repoDir],
    preferencesDir: path.join(tempRoot, 'prefs'),
  });
  const browser = await launchHeadlessBrowser({ width: 380, height: 680 });
  t.after(async () => {
    await browser.close();
    await server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const page = await browser.newPage({ width: 380, height: 680 });
  await page.navigate(server.url);
  await page.waitFor(
    '!document.getElementById("workbench")?.classList.contains("hidden")',
    { description: 'perf repo workbench loaded' },
  );

  // 1) 在「更改」Tab 下隐藏的「图表」尚未建 DOM；后台新增文件只更新更改计数，不重建隐藏图表
  const hiddenGraphBefore = await page.evaluate(
    'document.querySelectorAll("[data-testid=commit-row]").length',
  );
  assert.equal(hiddenGraphBefore, 0, '停留在「更改」Tab 时隐藏的「图表」不应预渲染 commit 行');

  fs.writeFileSync(path.join(repoDir, 'lazy-probe.txt'), 'hello\n', 'utf8');
  await page.waitFor(
    'Number(document.querySelector("[data-testid=tab-changes-count]")?.textContent || 0) === 1',
    { description: 'background file edit updates changes tab' },
  );
  const hiddenGraphAfterEdit = await page.evaluate(
    'document.querySelectorAll("[data-testid=commit-row]").length',
  );
  assert.equal(hiddenGraphAfterEdit, 0, '后台变更刷新不得构建隐藏的「图表」DOM');

  // 2) 切换到「图表」Tab 立即渲染虚拟滚动列表（总 80 条，DOM 行数明显低于总数）
  await page.clickSelector('[data-testid="tab-graph"]');
  await page.waitFor(
    'Number(document.querySelector("[data-testid=graph-commit-list]")?.dataset.totalCount || 0) === 80',
    { description: 'graph rendered lazily on tab switch' },
  );
  const virtStats = await page.evaluate(`(() => {
    const list = document.querySelector('[data-testid="graph-commit-list"]');
    return {
      virtualized: list?.dataset.virtualized,
      totalCount: Number(list?.dataset.totalCount || 0),
      domRows: document.querySelectorAll('[data-testid="commit-row"]').length,
    };
  })()`);
  assert.equal(virtStats.virtualized, 'true');
  assert.equal(virtStats.totalCount, 80);
  assert.ok(virtStats.domRows > 0 && virtStats.domRows < 80, `DOM 行数应被虚拟化限制，实际 ${virtStats.domRows}`);

  // 滚动到底部后点击 goToCurrent 应精准滚回并聚焦 HEAD（而非弹出未加载提示）
  await page.evaluate(`(() => {
    const body = document.querySelector('[data-testid="section-graph-body"]');
    body.scrollTop = body.scrollHeight;
  })()`);
  await page.clickSelector('[data-testid="graph-go-to-current-btn"]');
  await page.waitFor(
    'document.querySelector("[data-testid=commit-row]")?.getBoundingClientRect().top >= 0 && document.querySelector("[data-testid=commit-row]")?.dataset.commitSha === document.activeElement?.dataset?.commitSha',
    { description: 'goToCurrent scrolled back and focused HEAD row in virtualized list' },
  );

  // 3) ⋯ 菜单展示引擎标识与 fsmonitor 加速按钮；点击开启后变成已开启并禁用
  await page.clickSelector('[data-testid="graph-more-btn"]');
  await page.waitFor(
    'Boolean(document.querySelector("[data-testid=graph-menu-engine-status]")) && Boolean(document.querySelector("[data-testid=graph-menu-optimize-git]"))',
    { description: 'overflow menu shows engine status and optimize-git button' },
  );
  const engineAttr = await page.evaluate(
    'document.querySelector("[data-testid=graph-menu-engine-status]")?.dataset.engine',
  );
  assert.ok(engineAttr === 'rust' || engineAttr === 'cli', `Unexpected engine attribute: ${engineAttr}`);
  const optDisabledBefore = await page.evaluate(
    'document.querySelector("[data-testid=graph-menu-optimize-git]")?.disabled',
  );
  assert.equal(optDisabledBefore, false);
  await page.clickSelector('[data-testid="graph-menu-optimize-git"]');
  await page.waitFor(
    'Boolean(document.querySelector("[data-testid=toast-success]"))',
    { description: 'optimize-git success toast displayed' },
  );
  await page.clickSelector('[data-testid="graph-more-btn"]');
  await page.waitFor(
    'document.querySelector("[data-testid=graph-menu-optimize-git]")?.disabled === true',
    { description: 'optimize-git button disabled once fsmonitor enabled' },
  );

  const errors = page.getErrors();
  assert.deepEqual(errors.consoleErrors, [], `V3 console errors: ${errors.consoleErrors.join('; ')}`);
  assert.deepEqual(errors.pageErrors, [], `V3 page errors: ${errors.pageErrors.join('; ')}`);
  assert.deepEqual(errors.failedRequests, [], `V3 failed requests: ${JSON.stringify(errors.failedRequests)}`);
  await page.close();
});

test('浏览器端到端（长分支名布局）：多仓列表自适应换行不遮挡、短分支保持单行且全量悬停提示完整', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-long-branch-e2e-'));
  const shortRepoDir = path.join(tempRoot, 'api-gateway');
  const longRepoDir = path.join(tempRoot, 'checkout-billing-service');
  const longBranch = 'feature/payment-order-settlement-2026-hotfix';

  await initConfiguredRepo(shortRepoDir, 'main');
  writeRepoFile(shortRepoDir, 'README.md', '# api-gateway\n');
  await execGit(['add', 'README.md'], shortRepoDir);
  await execGit(['commit', '-m', 'init short repo'], shortRepoDir);

  await initConfiguredRepo(longRepoDir, 'main');
  writeRepoFile(longRepoDir, 'README.md', '# checkout-billing-service\n');
  await execGit(['add', 'README.md'], longRepoDir);
  await execGit(['commit', '-m', 'init long repo'], longRepoDir);
  await execGit(['checkout', '-b', longBranch], longRepoDir);

  const server = await spawnPanelServer({
    workspacePaths: [shortRepoDir, longRepoDir],
    preferencesDir: path.join(tempRoot, 'prefs'),
  });
  const browser = await launchHeadlessBrowser({ width: 340, height: 680 });
  t.after(async () => {
    await browser.close();
    await server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const page = await browser.newPage({ width: 340, height: 680 });
  await page.navigate(server.url);
  await page.waitFor(
    'document.querySelectorAll("[data-testid=repos-dock-row]").length === 2',
    { description: 'two repo rows loaded in multi-repo dock' },
  );

  const inspectLayout = async (width) => {
    await page.setViewport(width, 680);
    await sleep(120);
    return page.evaluate(`(() => {
      const rows = [...document.querySelectorAll('[data-testid="repos-dock-row"]')].map((row) => {
        const main = row.querySelector('.gw-repo-dock-main');
        const branchBtn = row.querySelector('[data-testid="repo-branch-select-btn"]');
        const label = row.querySelector('.gw-repo-branch-select-label');
        const rowRect = row.getBoundingClientRect();
        const mainRect = main.getBoundingClientRect();
        const branchRect = branchBtn.getBoundingClientRect();
        return {
          name: row.querySelector('.gw-repo-dock-name')?.textContent?.trim() || '',
          repoId: row.dataset.repoId,
          rowHeight: rowRect.height,
          rowOverflow: row.scrollWidth - row.clientWidth,
          mainBottom: mainRect.bottom,
          branchTop: branchRect.top,
          branchWidth: branchRect.width,
          branchTitle: branchBtn.getAttribute('title') || '',
          branchLabelText: label?.textContent?.trim() || '',
        };
      });
      return {
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        rows,
      };
    })()`);
  };

  // 1) 340px 窄栏校验
  const layout340 = await inspectLayout(340);
  assert.ok(layout340.docOverflow <= 1, `340px doc overflow: ${layout340.docOverflow}`);
  const short340 = layout340.rows.find((r) => r.name === 'api-gateway');
  const long340 = layout340.rows.find((r) => r.name === 'checkout-billing-service');
  assert.ok(short340 && long340, 'Both repo rows must render');
  assert.ok(short340.rowOverflow <= 1, `Short row overflow at 340px: ${short340.rowOverflow}`);
  assert.ok(long340.rowOverflow <= 1, `Long row overflow at 340px: ${long340.rowOverflow}`);
  assert.ok(short340.rowHeight <= 32, `Short branch row should remain single line (<=32px), got ${short340.rowHeight}`);
  assert.ok(short340.branchTitle.includes('main'), `Short branch tooltip missing branch name: ${short340.branchTitle}`);
  assert.ok(
    long340.branchTop >= long340.mainBottom - 1,
    `Long branch pill should wrap onto line 2 (branchTop=${long340.branchTop}, mainBottom=${long340.mainBottom})`,
  );
  assert.ok(
    long340.branchWidth >= 200,
    `Wrapped long branch pill should expand past old 96px cap (>=200px at 340px), got ${long340.branchWidth}`,
  );
  assert.ok(
    long340.branchTitle.includes(longBranch),
    `Long branch tooltip missing full branch name: ${long340.branchTitle}`,
  );

  // 2) 320px 超窄栏校验
  const layout320 = await inspectLayout(320);
  assert.ok(layout320.docOverflow <= 1, `320px doc overflow: ${layout320.docOverflow}`);
  for (const row of layout320.rows) {
    assert.ok(row.rowOverflow <= 1, `Row ${row.name} overflow at 320px: ${row.rowOverflow}`);
  }

  // 3) 切换至长分支仓库，校验顶栏分支按钮悬停提示包含完整分支名
  await page.clickSelector(`[data-testid="repos-dock-row"][data-repo-id="${long340.repoId}"] .gw-repo-dock-name`);
  await page.waitFor(
    `document.querySelector('[data-testid="header-branch-btn"]')?.getAttribute('title')?.includes(${JSON.stringify(longBranch)})`,
    { description: 'header branch button tooltip includes full long branch name' },
  );

  const errors = page.getErrors();
  assert.deepEqual(errors.consoleErrors, [], `Long branch console errors: ${errors.consoleErrors.join('; ')}`);
  assert.deepEqual(errors.pageErrors, [], `Long branch page errors: ${errors.pageErrors.join('; ')}`);
  assert.deepEqual(errors.failedRequests, [], `Long branch failed requests: ${JSON.stringify(errors.failedRequests)}`);
  await page.close();
});

test('浏览器端到端（V3.1 提交自动化）：✨ 预览、空说明直接提交、多仓与多 Worktree 一键批量提交推送及窄栏零溢出', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-v31-browser-e2e-'));
  const originA = path.join(tempRoot, 'origin-a.git');
  const originB = path.join(tempRoot, 'origin-b.git');
  const repoA = path.join(tempRoot, 'repo-a');
  const repoB = path.join(tempRoot, 'repo-b');
  const repoC = path.join(tempRoot, 'repo-c');
  const wtFeat = path.join(tempRoot, 'wt-feat');
  const wtDetached = path.join(tempRoot, 'wt-detached');

  await execGit(['init', '--bare', '-b', 'main', originA], tempRoot);
  await initConfiguredRepo(repoA, 'main');
  await execGit(['remote', 'add', 'origin', originA], repoA);
  writeRepoFile(repoA, 'docs/readme.md', '# v1\n');
  writeRepoFile(repoA, 'src/app/init.js', 'export const init = true;\n');
  await execGit(['add', 'docs/readme.md', 'src/app/init.js'], repoA);
  await execGit(['commit', '-m', 'chore: init a'], repoA);
  await execGit(['push', '-u', 'origin', 'main'], repoA);

  await execGit(['init', '--bare', '-b', 'main', originB], tempRoot);
  await initConfiguredRepo(repoB, 'main');
  await execGit(['remote', 'add', 'origin', originB], repoB);
  writeRepoFile(repoB, 'b.txt', 'init\n');
  writeRepoFile(repoB, 'src/b/init.js', 'export const initB = true;\n');
  await execGit(['add', 'b.txt', 'src/b/init.js'], repoB);
  await execGit(['commit', '-m', 'chore: init b'], repoB);
  await execGit(['push', '-u', 'origin', 'main'], repoB);

  await initConfiguredRepo(repoC, 'main');
  writeRepoFile(repoC, 'c.txt', 'clean\n');
  await execGit(['add', 'c.txt'], repoC);
  await execGit(['commit', '-m', 'chore: init c'], repoC);

  // repoA: 1 staged doc change + 1 unstaged code file
  writeRepoFile(repoA, 'docs/readme.md', '# v2\n');
  await execGit(['add', 'docs/readme.md'], repoA);
  writeRepoFile(repoA, 'src/app/hello.js', 'export const hello = 1;\n');
  // repoB: 1 unstaged file
  writeRepoFile(repoB, 'src/b/index.js', 'export const b = 1;\n');

  const server = await spawnPanelServer({
    workspacePaths: [repoA, repoB, repoC],
    preferencesDir: path.join(tempRoot, 'prefs'),
  });
  const browser = await launchHeadlessBrowser({ width: 360, height: 780 });
  t.after(async () => {
    await browser.close();
    await server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const page = await browser.newPage({ width: 360, height: 780 });
  await page.navigate(`${server.url}/?theme=dark`);
  await page.waitFor(
    'document.querySelectorAll("[data-testid=repos-dock-row]").length === 3 && Boolean(document.querySelector("[data-testid=commit-generate-msg-btn]"))',
    { description: 'V3.1 multi-repo workbench loaded' },
  );

  // 1) ✨ preview fills staged-only conventional commit message into textarea
  await page.clickSelector('[data-testid="commit-generate-msg-btn"]');
  await page.waitFor(
    'document.querySelector("[data-testid=commit-message-input]")?.value === "docs: update readme.md"',
    { description: 'sparkles button generated staged commit message' },
  );

  // 2) Clear textarea and commit directly with blank message -> auto-generated toast + real git commit
  await page.evaluate(`(() => {
    const input = document.querySelector('[data-testid="commit-message-input"]');
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await page.clickSelector('[data-testid="commit-primary-btn"]');
  await page.waitFor(
    '(document.querySelector("[data-testid=toast-info]")?.textContent || "").includes("docs: update readme.md")',
    { description: 'blank commit auto-generated message toast shown' },
  );
  assert.equal(await execGit(['log', '-1', '--format=%s'], repoA), 'docs: update readme.md');

  // 3) Multi-repo batch commit button shows count 2 (repoA + repoB), opens modal, pushes both, skips repoC
  await page.waitFor(
    '(document.querySelector("[data-testid=repos-batch-commit-btn]")?.textContent || "").includes("2")',
    { description: 'repos batch commit button displays dirty count 2' },
  );
  await page.clickSelector('[data-testid="repos-batch-commit-btn"]');
  await page.waitFor(
    '!document.querySelector("[data-testid=modal-overlay]").classList.contains("hidden") && Boolean(document.querySelector("[data-testid=modal-target-list]"))',
    { description: 'repos batch commit modal opened' },
  );
  const repoModalList = await page.evaluate(
    'document.querySelector("[data-testid=modal-target-list]")?.textContent || ""',
  );
  assert.match(repoModalList, /repo-a/);
  assert.match(repoModalList, /repo-b/);
  assert.match(repoModalList, /repo-c/);
  await page.clickSelector('[data-testid="modal-checkbox"]');
  await page.clickSelector('[data-testid="modal-confirm-btn"]');
  await page.waitFor(
    '/(已提交 2|2 committed)/.test(document.querySelector("[data-testid=toast-success]")?.textContent || "")',
    { description: 'repos batch commit finished with 2 committed' },
  );
  assert.equal(await execGit(['log', '-1', '--format=%s'], repoA), 'feat(app): add hello.js');
  assert.equal(await execGit(['log', '-1', '--format=%s'], repoB), 'feat(b): add index.js');
  assert.equal(await execGit(['rev-parse', 'HEAD'], repoA), await execGit(['rev-parse', 'main'], originA));
  assert.equal(await execGit(['rev-parse', 'HEAD'], repoB), await execGit(['rev-parse', 'main'], originB));

  // 4) Multi-worktree batch commit: main + new-branch wtFeat auto-published + wtDetached skipped
  await execGit(['worktree', 'add', '-b', 'wt/feature-x', wtFeat, 'main'], repoA);
  await execGit(['worktree', 'add', '--detach', wtDetached, 'main'], repoA);
  writeRepoFile(repoA, 'main-fix.js', 'export const mainFix = true;\n');
  writeRepoFile(wtFeat, 'src/app/wt-note.md', '# wt note\n');
  writeRepoFile(wtDetached, 'detached.txt', 'skip\n');

  await page.clickSelector('[data-testid="tab-graph"]');
  await page.waitFor('Boolean(document.querySelector("[data-testid=graph-refresh-btn]"))', { description: 'graph tab ready' });
  await page.clickSelector('[data-testid="graph-refresh-btn"]');
  await page.waitFor(
    '!document.getElementById("section-worktrees").classList.contains("hidden") && (document.querySelector("[data-testid=worktrees-batch-commit-btn]")?.textContent || "").includes("2")',
    { description: 'worktrees batch commit button displays count 2', timeoutMs: 12_000 },
  );

  // Verify zero horizontal overflow at 360px and 320px with wrapped headers
  for (const width of [360, 320]) {
    await page.setViewport(width, 780);
    await sleep(120);
    const overflow = await page.evaluate(`(() => ({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      repos: document.getElementById('section-repos').scrollWidth - document.getElementById('section-repos').clientWidth,
      worktrees: document.getElementById('section-worktrees').scrollWidth - document.getElementById('section-worktrees').clientWidth,
    }))()`);
    assert.ok(overflow.doc <= 1, `V3.1 doc overflow at ${width}px: ${overflow.doc}`);
    assert.ok(overflow.repos <= 1, `V3.1 repos overflow at ${width}px: ${overflow.repos}`);
    assert.ok(overflow.worktrees <= 1, `V3.1 worktrees overflow at ${width}px: ${overflow.worktrees}`);
  }

  await page.clickSelector('[data-testid="worktrees-batch-commit-btn"]');
  await page.waitFor(
    '!document.querySelector("[data-testid=modal-overlay]").classList.contains("hidden") && Boolean(document.querySelector("[data-testid=modal-target-list]"))',
    { description: 'worktrees batch commit modal opened' },
  );
  const wtModalCheck = await page.evaluate(`(() => ({
    checked: Boolean(document.querySelector('[data-testid="modal-checkbox"]')?.checked),
    listText: document.querySelector('[data-testid="modal-target-list"]')?.textContent || '',
  }))()`);
  assert.equal(wtModalCheck.checked, true, 'batchCommitPush checkbox preference should persist across modals');
  assert.match(wtModalCheck.listText, /main/);
  assert.match(wtModalCheck.listText, /wt\/feature-x/);
  await page.clickSelector('[data-testid="modal-confirm-btn"]');
  await page.waitFor(
    'document.querySelector("[data-testid=modal-overlay]").classList.contains("hidden") && Boolean(document.querySelector("[data-testid=worktrees-batch-commit-btn]")?.disabled) && !(document.querySelector("[data-testid=worktrees-batch-commit-btn]")?.textContent || "").includes("2")',
    { description: 'worktrees batch commit finished and refreshed worktrees summary' },
  );
  assert.equal(await execGit(['log', '-1', '--format=%s'], repoA), 'feat: add main-fix.js');
  assert.equal(await execGit(['log', '-1', '--format=%s'], wtFeat), 'docs(app): add wt-note.md');
  assert.equal(
    await execGit(['rev-parse', 'HEAD'], wtFeat),
    await execGit(['rev-parse', 'refs/heads/wt/feature-x'], originA),
  );
  assert.equal(await execGit(['status', '--porcelain'], wtDetached), '?? detached.txt');

  const errors = page.getErrors();
  assert.deepEqual(errors.consoleErrors, [], `V3.1 console errors: ${errors.consoleErrors.join('; ')}`);
  assert.deepEqual(errors.pageErrors, [], `V3.1 page errors: ${errors.pageErrors.join('; ')}`);
  assert.deepEqual(errors.failedRequests, [], `V3.1 failed requests: ${JSON.stringify(errors.failedRequests)}`);
  await page.close();
});


