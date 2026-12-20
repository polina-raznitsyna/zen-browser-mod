const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

const script = new vm.Script(readFileSync(require.resolve("../zbm-memory.uc.js"), "utf8"));
const now = 1_800_000_000_000;
const context = pid => ({ currentWindowGlobal: { osPid: pid, hasActivePeerConnections: () => false }, children: [] });

function setup(memory, level = 1) {
  const tabs = [];
  const unloaded = [];
  const win = {
    gBrowserInit: { delayedStartupFinished: true },
    gZenStartup: { isReady: true },
    gZenWorkspaces: { allStoredTabs: tabs },
    gBrowser: {
      splitViewBrowsers: [],
      async prepareDiscardBrowser() {},
      discardBrowser(tab, options) {
        assert.ok(!options?.forceDiscard);
        unloaded.push(tab);
        return true;
      },
    },
    setInterval(scan) { this.scan = scan; },
    clearInterval() {},
    addEventListener() {},
    addUnloadListener(stop) { this.stop = stop; },
  };
  const windows = [win];
  const children = memory.map((gib, pid) => ({ type: "webIsolated", pid: pid + 1, memory: gib * 1024 ** 3 }));
  const api = {
    PrivateBrowsingUtils: { isBrowserPrivate: b => b.private },
    webrtcUI: { browserHasStreams: b => b.sharing },
    Subprocess: { call: async () => ({
      stdout: { readString: async () => String(level) },
      wait: async () => ({ exitCode: 0 }),
    }) },
  };
  script.runInNewContext({
    window: win, Date: { now: () => now },
    Services: {
      wm: { getEnumerator: () => windows },
      prefs: { getBoolPref: () => !win.disabled },
      appinfo: { OS: "Darwin" },
    },
    ChromeUtils: { requestProcInfo: async () => ({ children }), importESModule: () => api },
    console: { error: (_, error) => { throw error; } },
  });
  function tab(pid, minutes) {
    const t = {
      documentGlobal: win, isConnected: true, hasAttribute: () => false,
      lastAccessed: now - minutes * 60_000, lastSeenActive: 0,
      linkedBrowser: { isConnected: true, isRemoteBrowser: true, browsingContext: context(pid) },
    };
    tabs.push(t);
    return t;
  }
  return { win, tab, unloaded, windows, children };
}

test("normal thresholds are strict on bytes and inclusive on inactivity", async () => {
  for (const [gib, minutes, expected] of [
    [2.1, 14, 0], [2.1, 15, 1],
    [2, 29, 0], [2, 30, 1], [1.1, 30, 1],
    [1, 119, 0], [1, 120, 1], [0.2, 120, 1],
  ]) {
    const { win, tab, unloaded } = setup([gib]);
    tab(1, minutes);
    await win.scan();
    assert.equal(unloaded.length, expected, `${gib} GiB after ${minutes} minutes`);
  }
});

test("memory pressure shortens the wait for small tabs to 15 minutes", async () => {
  const { win, tab, unloaded } = setup([0.5, 0.2], 2);
  tab(1, 14);
  const idle = tab(2, 15);
  await win.scan();
  assert.deepEqual(unloaded, [idle]);
});

test("a tab without a browser window does not block the next candidate", async () => {
  const { win, tab, unloaded } = setup([8, 5]);
  tab(1, 90).documentGlobal = null;
  const next = tab(2, 90);
  await win.scan();
  assert.deepEqual(unloaded, [next]);
});

test("a recent tab protects the group, then the entire idle group is discarded", async () => {
  const { win, tab, unloaded } = setup([8]);
  const board = tab(1, 80);
  const profile = tab(1, 80);
  profile.linkedBrowser.browsingContext.children.push(context(1), context(1));
  profile.lastSeenActive = now - 1000;
  await win.scan();
  assert.equal(unloaded.length, 0);
  profile.lastSeenActive = 0;
  await win.scan();
  assert.deepEqual(unloaded, [board, profile]);
});

test("memory pressure selects one heaviest eligible group, including a dedicated subframe", async () => {
  const { win, tab, unloaded } = setup([3, 1, 0.6, 1.5, 8], 2);
  tab(1, 120).selected = true;
  const board = tab(2, 16);
  const other = tab(3, 100);
  board.linkedBrowser.browsingContext.children.push(context(4), context(5));
  other.linkedBrowser.browsingContext.children.push(context(5));
  await win.scan();
  assert.deepEqual(unloaded, [board]);
});

test("critical pressure preserves recent tabs, media, calls, split views and private tabs", async () => {
  const { win, tab, unloaded } = setup([5, 5, 5, 5, 5, 5, 5], 4);
  tab(1, 14);
  tab(2, 60).soundPlaying = true;
  tab(3, 60).pictureinpicture = true;
  tab(4, 60).linkedBrowser.sharing = true;
  tab(5, 60).linkedBrowser.browsingContext.currentWindowGlobal.hasActivePeerConnections = () => true;
  tab(6, 60).linkedBrowser.private = true;
  win.gBrowser.splitViewBrowsers.push(tab(7, 60).linkedBrowser);
  await win.scan();
  assert.equal(unloaded.length, 0);
});

test("revalidate the whole group after asynchronous session save", async () => {
  for (const change of ["select", "navigate", "join", "disable", "stop"]) {
    const { win, tab, unloaded } = setup([8]);
    tab(1, 90);
    const last = tab(1, 80);
    win.gBrowser.prepareDiscardBrowser = async t => {
      if (t !== last) return;
      if (change === "select") last.selected = true;
      if (change === "navigate") last.linkedBrowser.browsingContext = context(1);
      if (change === "join") tab(1, 1);
      if (change === "disable") win.disabled = true;
      if (change === "stop") win.stop();
    };
    await win.scan();
    assert.equal(unloaded.length, 0, change);
  }
});

test("a second window can protect a shared process without launching another pass", async () => {
  const { win, windows, tab, unloaded } = setup([6]);
  const board = tab(1, 90);
  const second = setup([6]);
  const other = second.tab(1, 1);
  windows.push(second.win);
  second.windows.unshift(win);
  await win.scan();
  assert.equal(unloaded.length, 0);
  other.lastAccessed = now - 80 * 60_000;
  await second.win.scan();
  assert.equal(second.unloaded.length, 0);
  await win.scan();
  assert.deepEqual(unloaded, [board]);
  assert.deepEqual(second.unloaded, [other]);
});

test("overlapping timer ticks do not start a second discard", async () => {
  const { win, tab, unloaded } = setup([6]);
  const board = tab(1, 90);
  await Promise.all([win.scan(), win.scan()]);
  assert.deepEqual(unloaded, [board]);
});

test("a native refusal leaves the rest of the group and allows a different candidate immediately", async () => {
  const { win, tab, unloaded } = setup([8, 5]);
  const veto = tab(1, 90);
  tab(1, 90);
  const other = tab(2, 90);
  const discard = win.gBrowser.discardBrowser;
  win.gBrowser.discardBrowser = (t, opts) => t !== veto && discard(t, opts);
  await win.scan();
  assert.deepEqual(unloaded, [other]);
});

test("a veto or dialog on the last tab protects the whole process", async () => {
  for (const type of ["veto", "dialog"]) {
    const { win, tab, unloaded } = setup([8, 3]);
    tab(1, 90);
    const { linkedBrowser: browser } = tab(1, 90);
    const next = tab(2, 90);
    if (type === "dialog") {
      browser.tabDialogBox = { _tabDialogManager: { _dialogs: [{}] } };
    } else {
      browser.hasBeforeUnload = true;
      browser.asyncPermitUnload = async action => {
        assert.equal(action, "dontUnload");
        return { permitUnload: false };
      };
    }
    await win.scan();
    assert.deepEqual(unloaded, [next]);
  }
});

test("background splits and both sides of Glance stay loaded", async () => {
  const { win, tab, unloaded } = setup([8, 7, 6, 5]);
  tab(1, 90).group = { hasAttribute: name => name === "split-view-group" };
  tab(2, 90).hasAttribute = name => name === "glance-id";
  tab(3, 90).hasAttribute = name => name === "zen-glance-tab";
  const next = tab(4, 90);
  await win.scan();
  assert.deepEqual(unloaded, [next]);
});

test("do not read tabs of a window that is still starting", async () => {
  const { win, tab, windows, unloaded } = setup([8]);
  tab(1, 90);
  windows.push({
    gBrowserInit: { delayedStartupFinished: true },
    gZenStartup: { isReady: false },
    get gZenWorkspaces() { throw new Error("read before startup"); },
  });
  await win.scan();
  assert.equal(unloaded.length, 0);
});

test("under pressure skip browser and extension processes", async () => {
  const { win, tab, children, unloaded } = setup([9, 8, 7, 1], 2);
  for (const [i, type] of ["extension", "privilegedabout", "privilegedmozilla"].entries()) {
    children[i].type = type;
    tab(i + 1, 70);
  }
  const next = tab(4, 70);
  await win.scan();
  assert.deepEqual(unloaded, [next]);
});
