// Загружает Sine в каждом окне. Один проход на весь профиль, без истории замеров.
(() => {
  "use strict";

  const PREF = "mod.zbm.memory.unload";
  const WEB_TYPES = new Set(["web", "webIsolated", "withCoopCoep", "file"]);
  const MINUTE = 60_000;
  const GIB = 1024 ** 3;
  const { PrivateBrowsingUtils } = ChromeUtils.importESModule(
    "resource://gre/modules/PrivateBrowsingUtils.sys.mjs"
  );
  const { webrtcUI } = ChromeUtils.importESModule("resource:///modules/webrtcUI.sys.mjs");

  // Если страница отклонила выгрузку, в следующий проход дадим шанс другим процессам.
  const retryAfter = new WeakMap();
  let disposed = false;
  let running = false;

  function windows() {
    return Array.from(Services.wm.getEnumerator("navigator:browser")).filter(win => !win.closed);
  }

  function enabled() {
    return !disposed && Services.prefs.getBoolPref(PREF, true) && windows()[0] === window;
  }

  // В Zen на Mac системное предупреждение не всегда доходит до memory-pressure.
  // Запрашиваем только текущий уровень, без смены глобальных настроек браузера.
  async function underPressure() {
    if (Services.appinfo.OS !== "Darwin") return false;
    try {
      const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
      const proc = await Subprocess.call({
        command: "/usr/sbin/sysctl",
        arguments: ["-n", "kern.memorystatus_vm_pressure_level"],
        environment: {},
      });
      const level = (await proc.stdout.readString()).trim();
      const { exitCode } = await proc.wait();
      return exitCode === 0 && (level === "2" || level === "4");
    } catch {
      return false;
    }
  }

  function collectOwners() {
    const owners = new Map();
    function visit(context, tab) {
      const pid = context.currentWindowGlobal?.osPid;
      if (pid > 0) {
        if (!owners.has(pid)) owners.set(pid, new Set());
        owners.get(pid).add(tab);
      }
      for (const child of context.children) visit(child, tab);
    }

    for (const win of windows()) {
      // В открывающемся окне ещё нет полного списка вкладок. Не решаем по неполной группе.
      if (!win.gBrowserInit?.delayedStartupFinished || !win.gZenStartup?.isReady) return new Map();
      for (const tab of win.gZenWorkspaces.allStoredTabs) {
        const context = tab.linkedBrowser?.browsingContext;
        if (context) visit(context, tab);
      }
    }
    return owners;
  }

  function canUnload(tab, idleMs) {
    const browser = tab.linkedBrowser;
    const win = tab.documentGlobal;
    if (!win?.gBrowser) return false;
    const last = Math.max(tab.lastAccessed, tab.lastSeenActive);
    const now = Date.now();
    return (
      tab.isConnected && !tab.closing && !tab.selected && !tab.undiscardable &&
      last > 0 && now - last >= idleMs && now >= (retryAfter.get(tab) ?? 0) &&
      browser?.isConnected && browser.isRemoteBrowser && !browser.zenModeActive &&
      // При выгрузке одной панели Zen принудительно выгружает и соседние.
      !tab.group?.hasAttribute("split-view-group") && !win.gBrowser.splitViewBrowsers.includes(browser) &&
      !tab.hasAttribute("glance-id") && !tab.hasAttribute("zen-glance-tab") &&
      !tab.hasAttribute("busy") && !browser.tabDialogBox?._tabDialogManager?._dialogs?.length &&
      !tab.soundPlaying && !tab.pictureinpicture && !tab.hasAttribute("sharing") &&
      !PrivateBrowsingUtils.isBrowserPrivate(browser) &&
      !webrtcUI.browserHasStreams(browser) &&
      browser.browsingContext?.currentWindowGlobal?.hasActivePeerConnections() === false
    );
  }

  // Для общей группы узнаём об отказе до выгрузки первой вкладки. Сам Zen
  // повторно проверит разрешение при discardBrowser, без принудительного закрытия.
  async function permitsGroupUnload(tab) {
    const browser = tab.linkedBrowser;
    if (!browser.hasBeforeUnload) return true;
    const { permitUnload } = await browser.asyncPermitUnload("dontUnload");
    if (!permitUnload) retryAfter.set(tab, Date.now() + 15 * MINUTE);
    return permitUnload;
  }

  function idleThreshold(memory, pressure) {
    if (pressure || memory > 2 * GIB) return 15 * MINUTE;
    if (memory > GIB) return 30 * MINUTE;
    return 120 * MINUTE;
  }

  async function scan() {
    if (running || !enabled()) return;
    running = true;
    try {
      const [pressure, info] = await Promise.all([underPressure(), ChromeUtils.requestProcInfo()]);
      if (!enabled()) return;
      const owners = collectOwners();
      const candidates = info.children
        .filter(p => WEB_TYPES.has(p.type) && owners.has(p.pid))
        .sort((a, b) => b.memory - a.memory);

      for (const { pid, memory } of candidates) {
        if (!enabled()) return;
        const tabs = [...owners.get(pid)];
        // Один общий сторонний фрейм не должен утащить за собой полбраузера.
        if (tabs.length > 1 && tabs.some(t =>
          t.linkedBrowser?.browsingContext?.currentWindowGlobal?.osPid !== pid
        )) continue;
        const idleMs = idleThreshold(memory, pressure);
        if (!tabs.every(tab => canUnload(tab, idleMs))) continue;

        const pages = tabs.map(tab => tab.linkedBrowser.browsingContext.currentWindowGlobal);
        const ready = (tab, i) => canUnload(tab, idleMs) &&
          tab.linkedBrowser.browsingContext.currentWindowGlobal === pages[i];
        if (tabs.length > 1) {
          const permissions = await Promise.all(tabs.map(permitsGroupUnload));
          if (!permissions.every(Boolean) || !enabled() || !tabs.every(ready)) continue;
        }
        await Promise.all(tabs.map(tab => tab.documentGlobal.gBrowser.prepareDiscardBrowser(tab)));

        // Пока Zen сохранял состояние, пользователь мог вернуться во вкладку,
        // перейти по ссылке или открыть ещё одну страницу в том же процессе.
        if (!enabled()) return;
        const current = collectOwners().get(pid);
        if (current?.size !== tabs.length || !tabs.every(tab => current.has(tab)) ||
            !tabs.every(ready)) continue;

        let discarded = false;
        for (const [i, tab] of tabs.entries()) {
          if (!enabled() || !ready(tab, i)) break;
          if (!tab.documentGlobal.gBrowser.discardBrowser(tab)) {
            retryAfter.set(tab, Date.now() + 15 * MINUTE);
            break;
          }
          discarded = true;
        }
        if (discarded) return;
      }
    } catch (error) {
      console.error("[zen-browser-mod] Не удалось проверить память вкладок", error);
    } finally {
      running = false;
    }
  }

  const timer = window.setInterval(scan, MINUTE);
  function stop() {
    disposed = true;
    window.clearInterval(timer);
  }
  window.addUnloadListener?.(stop);
  window.addEventListener("unload", stop, { once: true });
})();
