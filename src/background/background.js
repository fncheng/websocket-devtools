// Background script - Service Worker for Chrome Extension V3

// Store WebSocket connection data
let websocketData = {
  connections: [],
  isMonitoring: true, // Monitoring enabled by default
};

// SSE history is bounded independently of existing WebSocket storage.
const SSE_HISTORY_LIMIT = 20000;
const SSE_HISTORY_BYTES = 16 * 1024 * 1024;
let sseHistoryCount = 0;
let sseHistoryBytes = 0;
// Approximate retained serialized metadata and payload; this is not a JS heap measurement.
function sseSize(event) { return JSON.stringify(event).length * 2; }
function sseConnectionKey(event) { return `${event.tabId}:${event.id}`; }
// Track the newest retained event so evicting an older one never needs another scan.
const latestSseEvents = new Map();

// Append a single delivery and apply the shared SSE quotas before notifying panels.
function storeEvents(events) {
  for (const event of events) {
    websocketData.connections.push(event);
    if (event.protocol !== "sse") continue;
    latestSseEvents.set(sseConnectionKey(event), event);
    sseHistoryCount++;
    sseHistoryBytes += sseSize(event);
  }

  const affected = new Map();
  const overBudget = () => sseHistoryCount > SSE_HISTORY_LIMIT || sseHistoryBytes > SSE_HISTORY_BYTES;
  if (!overBudget()) return affected;

  // Compact once per batch. Include any new truncation marker in the same byte budget.
  const discarded = new Map();
  websocketData.connections = websocketData.connections.filter(event => {
    if (event.protocol !== "sse" || !overBudget()) return true;
    const key = sseConnectionKey(event);
    affected.set(key, { id: event.id, tabId: event.tabId });
    sseHistoryCount--;
    sseHistoryBytes -= sseSize(event);
    const latest = latestSseEvents.get(key);
    if (latest === event) {
      latestSseEvents.delete(key);
      if (event.type !== "history-summary") discarded.set(key, event);
    } else if (!latest.historyTruncated) {
      const originalSize = sseSize(latest);
      latest.historyTruncated = true;
      sseHistoryBytes += sseSize(latest) - originalSize;
    }
    return false;
  });

  // Summaries may use spare capacity only. Never evict newer records to make room.
  for (const [key, removed] of discarded) {
    if (sseHistoryCount >= SSE_HISTORY_LIMIT) break;
    // Only a real terminal status should survive a later message for this connection.
    const terminal = ["close", "error", "paused", "truncated"].includes(removed.status);
    const summary = {
      id: removed.id, tabId: removed.tabId, protocol: "sse", sseSource: removed.sseSource,
      method: removed.method, httpStatus: removed.httpStatus,
      status: terminal ? removed.status : "truncated", statusInferred: !terminal,
      url: typeof removed.url === "string" ? removed.url.slice(0, 512) : "", type: "history-summary",
      timestamp: removed.timestamp, direction: "system", messageId: `sse-history:${removed.id}`, historyTruncated: true,
    };
    const size = sseSize(summary);
    if (sseHistoryBytes + size > SSE_HISTORY_BYTES) continue;
    websocketData.connections.push(summary);
    latestSseEvents.set(key, summary);
    sseHistoryCount++;
    sseHistoryBytes += size;
  }
  return affected;
}
// Notify live panels after forwarding the triggering event, so its connection exists first.
function notifySseTruncation(affected) {
  for (const connection of affected.values()) {
    forwardToDevTools({ type: "sse-history-truncated", data: connection });
  }
}
function isSseConnection(tabId, id) {
  return typeof id === "string" && id.startsWith("sse_") || websocketData.connections.some(event => event.tabId === tabId && event.id === id && event.protocol === "sse");
}

// New: Maintain DevTools port <-> tabId mapping
const devtoolsPorts = new Map(); // port -> tabId

// Optimized keep-alive mechanism with lifecycle management
let keepAliveTimer = null;

const startKeepAlive = () => {
  if (keepAliveTimer) return; // Prevent multiple timers
  
  keepAliveTimer = setInterval(() => {
    // Skip execution if no active DevTools connections
    if (devtoolsPorts.size === 0) return;
    
    console.log(`[WebSocket Proxy] Keep-alive tick: ${new Date().toISOString()}, Active DevTools connections: ${devtoolsPorts.size}`);
    
    // Send keep-alive to connected DevTools panels
    for (const [port, tabId] of devtoolsPorts.entries()) {
      try {
        port.postMessage({ type: "keep-alive", timestamp: Date.now() });
      } catch (error) {
        devtoolsPorts.delete(port);
      }
    }
    
    // Only query tabs that have DevTools connections
    const connectedTabIds = [...devtoolsPorts.values()];
    if (connectedTabIds.length > 0) {
      chrome.tabs.query({}, (tabs) => {
        tabs.filter(tab => connectedTabIds.includes(tab.id))
             .forEach(tab => {
               chrome.tabs.sendMessage(tab.id, { type: "keep-alive", timestamp: Date.now() }).catch(() => {});
             });
      });
    }
  }, 20000);
};

const stopKeepAlive = () => {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
};

// Clean up timer when extension is unloaded
chrome.runtime.onSuspend.addListener(() => {
  stopKeepAlive();
  
  // Clean up all DevTools ports
  for (const [port, tabId] of devtoolsPorts.entries()) {
    try {
      port.disconnect();
    } catch (error) {
      // Ignore errors
    }
  }
  devtoolsPorts.clear();
});

// Also clean up when extension is updated
chrome.runtime.onUpdateAvailable.addListener(() => {
  stopKeepAlive();
});

// Check if extension is enabled
async function isExtensionEnabled() {
  return new Promise((resolve) => {
    chrome.storage.local.get(["websocket-proxy-enabled"], (result) => {
      resolve(result["websocket-proxy-enabled"] !== false); // Enabled by default
    });
  });
}

// Listen for messages from DevTools Panel
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const tabId = message.tabId || sender.tab?.id;

  switch (message.type) {
    case "start-monitoring": {
      if (tabId) {
        notifyAllTabs("start-monitoring", {}, tabId);
      }
      websocketData.isMonitoring = true;
      sendResponse({ success: true, monitoring: true });
      break;
    }

    case "stop-monitoring": {
      if (tabId) {
        notifyAllTabs("stop-monitoring", {}, tabId);
      }
      websocketData.isMonitoring = false;
      sendResponse({ success: true, monitoring: false });
      break;
    }

    case "get-existing-data": {
      // Send existing data to DevTools Panel
      sendResponse({
        success: true,
        data: websocketData.connections,
        isMonitoring: websocketData.isMonitoring,
      });
      break;
    }

    case "block-outgoing": {
      if (tabId) {
        notifyAllTabs("block-outgoing", { enabled: message.enabled }, tabId);
      }
      sendResponse({ success: true, blockOutgoing: message.enabled });
      break;
    }

    case "block-incoming": {
      if (tabId) {
        notifyAllTabs("block-incoming", { enabled: message.enabled }, tabId);
      }
      sendResponse({ success: true, blockIncoming: message.enabled });
      break;
    }

    case "websocket-event": {
      // Ensure tabId is present
      if (!sender.tab?.id) {
        sendResponse({ received: false, reason: "missing-tabId" });
        break;
      }

      // Add tabId to event data
      message.data.tabId = sender.tab.id;
      message.tabId = sender.tab.id;

      // Handle circuit breaker - update monitoring state
      if (message.data.type === "circuit-breaker-triggered") {
        console.warn(`[WebSocket Proxy Background] Circuit breaker triggered: ${message.data.messagesPerSecond} msg/s`);
        websocketData.isMonitoring = false;
      }

      // Store connection data
      const affected = storeEvents([message.data]);

      // Forward to DevTools Panel
      forwardToDevTools(message);
      notifySseTruncation(affected);
      sendResponse({ received: true });
      break;
    }

    case "websocket-event-batch": {
      // Handle batched WebSocket events
      if (!sender.tab?.id) {
        sendResponse({ received: false, reason: "missing-tabId" });
        break;
      }

      const batchData = message.data;
      if (!batchData || !Array.isArray(batchData)) {
        sendResponse({ received: false, reason: "invalid-batch-data" });
        break;
      }

      for (const event of batchData) event.tabId = sender.tab.id;
      const affected = storeEvents(batchData);

      // Forward batch to DevTools Panel
      const batchMessage = {
        type: "websocket-event-batch",
        data: batchData,
        tabId: sender.tab.id,
        timestamp: message.timestamp || Date.now(),
        source: message.source
      };
      
      forwardToDevTools(batchMessage);
      notifySseTruncation(affected);
      sendResponse({ received: true, batchSize: batchData.length });
      break;
    }

    case "proxy-state-change": {
      // Forward state change to DevTools Panel
      forwardToDevTools(message);
      sendResponse({ received: true });
      break;
    }

    case "simulate-message": {
      // If a tabId is specified, notify only that tab; otherwise, notify all tabs
      const targetTabId = message.data.tabId || null;
      if (isSseConnection(targetTabId, message.data.connectionId)) { sendResponse({ success: false, error: "SSE is read-only" }); break; }
      notifyAllTabs("simulate-message", message.data, targetTabId);
      sendResponse({ success: true, simulated: true });
      break;
    }

    case "simulate-system-event": {
      // Get current active tab ID (from devtools panel context)
      const systemEventTabId = message.data.tabId || null;
      if (isSseConnection(systemEventTabId, message.data.connectionId)) { sendResponse({ success: false, error: "SSE is read-only" }); break; }
      notifyAllTabs("simulate-system-event", message.data, systemEventTabId);
      sendResponse({ success: true, simulated: true, eventType: message.data.eventType });
      break;
    }

    case "create-manual-websocket": {
      // Notify content script of specific tab to create WebSocket connection
      const tabId = message.data.tabId;
      if (tabId) {
        chrome.tabs.sendMessage(tabId, {
          type: "create-manual-websocket",
          url: message.data.url,
        }).then(() => {
          sendResponse({ success: true });
        }).catch((error) => {
          sendResponse({ success: false, error: error.message });
        });
      } else {
        sendResponse({ success: false, error: "No tabId specified" });
      }
      break;
    }

    case "resume-traffic-monitoring": {
      // Resume traffic monitoring after pause
      const resumeTabId = message.tabId;
      console.log("[WebSocket Proxy BG] Resume request received, tabId:", resumeTabId);
      if (resumeTabId) {
        chrome.tabs.sendMessage(resumeTabId, {
          type: "resume-traffic-monitoring",
        }).then((response) => {
          console.log("[WebSocket Proxy BG] Resume forwarded to content, response:", response);
          sendResponse({ success: true });
        }).catch((error) => {
          console.error("[WebSocket Proxy BG] Resume forward failed:", error);
          sendResponse({ success: false, error: error.message });
        });
      } else {
        console.error("[WebSocket Proxy BG] No tabId specified");
        sendResponse({ success: false, error: "No tabId specified" });
      }
      break;
    }

    case "toggle-extension": {
      // Save state
      chrome.storage.local.set({
        "websocket-proxy-enabled": message.enabled,
      });

      sendResponse({ success: true, enabled: message.enabled });
      break;
    }

    case "show-devtools-hint": {
      // This message is sent by the popup, no special handling needed
      sendResponse({ success: true });
      break;
    }

    case "connection-check": {
      // Respond to connection check from DevTools panel
      sendResponse({ status: "ok", timestamp: Date.now() });
      break;
    }

    case "keep-alive-active": {
      // Forward active keep-alive to DevTools panels
      forwardToDevTools({
        type: "keep-alive-active",
        data: {
          source: message.source || "unknown",
          timestamp: message.timestamp || Date.now()
        }
      });
      sendResponse({ received: true });
      break;
    }

    case "page-loaded": {
      // A real document load happened in this tab. The content script is
      // re-injected on every full page load/reload but NOT on SPA route
      // changes (history.pushState/replaceState), so this is the
      // reliable signal that justifies dropping a tab's connections.
      const loadedTabId = sender.tab?.id;
      if (loadedTabId) {
        clearTabConnections(loadedTabId, sender.tab?.url || sender.url || null);
      }
      sendResponse({ received: true });
      break;
    }

    default: {
      sendResponse({ error: "Unknown message type" });
      break;
    }
  }

  return true; // Keep message channel open to support asynchronous response
});

// Notify all tabs or specific tab's content scripts
async function notifyAllTabs(type, data = {}, targetTabId = null) {
  try {
    if (targetTabId) {
      // A known tab may belong to another window; do not filter it by focus.
      await chrome.tabs.sendMessage(targetTabId, { type, ...data });
      return;
    }

    // Untargeted commands retain their current-window broadcast behavior.
    const tabs = await chrome.tabs.query({ currentWindow: true });
    const promises = tabs.map((tab) => {
      if (tab.id) {
        return chrome.tabs
          .sendMessage(tab.id, {
            type: type,
            ...data,
          })
          .catch(() => {
          });
      }
    });

    await Promise.all(promises);
  } catch (error) {
  }
}

// Forward message to DevTools Panel
function forwardToDevTools(message) {
  try {
    // Send to all connected DevTools panels through their ports
    for (const [port, tabId] of devtoolsPorts.entries()) {
      try {
        port.postMessage(message);
      } catch (error) {
        // Port may be disconnected, remove it
        devtoolsPorts.delete(port);
      }
    }
    
    // Note: Removed runtime message fallback to avoid sendResponse issues
    // Port communication is more reliable for DevTools messages
  } catch (error) {
  }
}

// Drop all stored connections for a tab and tell the DevTools panel to reset.
function clearTabConnections(tabId, navigationUrl = null) {
  const originalCount = websocketData.connections.length;
  websocketData.connections = websocketData.connections.filter(
    (conn) => conn.tabId !== tabId
  );

  const remainingSse = websocketData.connections.filter(event => event.protocol === "sse");
  latestSseEvents.clear();
  for (const event of remainingSse) latestSseEvents.set(sseConnectionKey(event), event);
  sseHistoryCount = remainingSse.length;
  sseHistoryBytes = remainingSse.reduce((total, event) => total + sseSize(event), 0);

  forwardToDevTools({
    type: "page-refresh",
    data: {
      tabId: tabId,
      timestamp: Date.now(),
      removedConnections: originalCount - websocketData.connections.length,
      navigationUrl: navigationUrl,
    },
  });
}

// Page-navigation detection used to compare URL pathnames in a
// chrome.tabs.onUpdated listener. That heuristic was wrong for SPAs: a
// client-side route change (history.pushState) changes the pathname WITHOUT
// reloading the document, so the listener wiped still-alive connections from
// the panel (GitHub issue #25).
//
// Real document loads are now detected by the content script, which is
// re-injected on every full page load/reload but never on an SPA route change,
// and sends a "page-loaded" message (handled in the onMessage switch above).
//
// The listener below only covers the gap the content script cannot: a tab
// navigating to a URL where the content script never runs (chrome://, file://,
// extension pages, etc.). It is scoped strictly to non-http(s) destinations,
// so it can never fire for an SPA route change (those always stay on http/s).
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (!changeInfo.url) return;

  const isContentScriptUrl = /^https?:\/\//i.test(changeInfo.url);
  if (isContentScriptUrl) return; // handled by the content script's "page-loaded"

  // Navigated somewhere the content script can't reach — clear stale connections.
  clearTabConnections(tabId, changeInfo.url);
});

// When extension starts up
chrome.runtime.onStartup.addListener(() => {
  latestSseEvents.clear();
  sseHistoryCount = 0;
  sseHistoryBytes = 0;
  websocketData = {
    connections: [],
    isMonitoring: true, // Monitoring enabled by default
  };

  // Auto-start monitoring on startup (if enabled)
  chrome.storage.local.get(["websocket-proxy-enabled"], (result) => {
    if (result["websocket-proxy-enabled"] !== false) {
      notifyAllTabs("start-monitoring", {}, null); // Notify all tabs
    }
  });
});

// When extension is installed or updated
chrome.runtime.onInstalled.addListener((details) => {
  // Initialize extension state on first install
  if (details.reason === "install") {
    chrome.storage.local.set({
      "websocket-proxy-enabled": true, // Enable by default on install
    });
    notifyAllTabs("start-monitoring", {}, null); // Notify all tabs
  }
});

// Listen for DevTools connections
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "devtools") {
    
    let tabId = null;

    port.onMessage.addListener((msg) => {
      if (msg.type === "init" && msg.tabId) {
        tabId = msg.tabId;
        const wasEmpty = devtoolsPorts.size === 0;
        devtoolsPorts.set(port, tabId);
        
        // Start keep-alive when first DevTools connects
        if (wasEmpty) startKeepAlive();
        
        console.log(`[WebSocket Proxy] DevTools initialized for tab ${tabId}, total connections: ${devtoolsPorts.size}`);
        
        port.postMessage({
          type: "existing-data",
          data: websocketData.connections.filter(conn => conn.tabId === tabId),
          isMonitoring: websocketData.isMonitoring,
        });
      } else if (msg.type === "keep-alive-ack") {
        console.log(`[WebSocket Proxy] Keep-alive acknowledged from tab ${tabId}`);
      }
    });

    port.onDisconnect.addListener(() => {
      if (tabId) {
        chrome.tabs.sendMessage(tabId, {
          type: "reset-proxy-state",
        }).catch(() => {});
      }
      
      devtoolsPorts.delete(port);
      
      // Stop keep-alive when no DevTools connections remain
      if (devtoolsPorts.size === 0) stopKeepAlive();
    });
  }
});
